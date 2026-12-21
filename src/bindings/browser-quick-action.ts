/**
 * Local Browser Run quick actions (`env.BROWSER.quickAction()`). They run in main, each in a fresh browser context of
 * its own browser, over puppeteer. Only `pdf` is implemented.
 *
 * The contract follows `@cloudflare/workers-types` and Cloudflare's local emulation in miniflare: invalid options answer
 * 400, page failures 422 with Cloudflare's error codes, anything else 500 with code 2000, all as
 * `{ success: false, errors: [...] }`. `X-Browser-Ms-Used` is set on every answer below 500.
 */

import { setTimeout as sleep } from 'node:timers/promises'
import type { Browser, BrowserContext, GoToOptions, Page, PDFOptions, PuppeteerLifeCycleEvent, Viewport } from 'puppeteer-core'
import type { BrowserConfig } from './browser'

const QUICK_ACTION_NAMES = ['screenshot', 'pdf', 'content', 'scrape', 'links', 'snapshot', 'json', 'markdown', 'accessibilityTree'] as const

const LIFECYCLE_EVENTS = ['load', 'domcontentloaded', 'networkidle0', 'networkidle2'] as const satisfies readonly PuppeteerLifeCycleEvent[]
const PAPER_FORMATS = ['letter', 'legal', 'tabloid', 'ledger', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'] as const

/** The default user agent of Browser Run quick actions (`@cloudflare/workers-types`). */
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36'
const DEFAULT_VIEWPORT: Viewport = { width: 1920, height: 1080 }
const DEFAULT_GOTO_TIMEOUT_MS = 30_000
const MAX_GOTO_TIMEOUT_MS = 60_000
const MAX_STEP_TIMEOUT_MS = 120_000
/** Without `actionTimeout`, the steps after page load get 60 s, Browser Run's budget for a whole action. */
const DEFAULT_ACTION_TIMEOUT_MS = 60_000

/** Options lopata cannot honour locally; they fail loudly instead of being ignored. */
const UNSUPPORTED_OPTIONS = ['cookies', 'rejectRequestPattern', 'allowRequestPattern', 'rejectResourceTypes', 'allowResourceTypes'] as const

const PAGE_OPTION_KEYS = [
	'url',
	'html',
	'addStyleTag',
	'addScriptTag',
	'authenticate',
	'emulateMediaType',
	'gotoOptions',
	'setExtraHTTPHeaders',
	'setJavaScriptEnabled',
	'userAgent',
	'viewport',
	'waitForSelector',
	'waitForTimeout',
	'bestAttempt',
	'actionTimeout',
	'cacheTTL',
	'browser',
	...UNSUPPORTED_OPTIONS,
] as const

interface QuickActionIssue {
	message: string
	path: string
}

interface StyleTag {
	content?: string
	url?: string
}

interface ScriptTag extends StyleTag {
	type?: string
	id?: string
}

interface PageOptions {
	source: { url: string } | { html: string }
	addStyleTag: StyleTag[]
	addScriptTag: ScriptTag[]
	authenticate?: { username: string; password: string }
	emulateMediaType?: string
	/** Undefined when the caller set no `gotoOptions`; `html` then loads with puppeteer's `setContent` defaults. */
	gotoOptions?: GoToOptions
	setExtraHTTPHeaders?: Record<string, string>
	setJavaScriptEnabled?: boolean
	userAgent: string
	viewport: Viewport
	waitForSelector?: { selector: string; hidden?: boolean; visible?: boolean; timeout?: number }
	waitForTimeout?: number
	bestAttempt: boolean
	actionTimeout?: number
}

interface PdfActionOptions extends PageOptions {
	pdfOptions: PDFOptions
}

function notSupportedLocally(feature: string): Error {
	return new Error(`Browser Run ${feature} is not supported locally by lopata`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describeType(value: unknown): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	return typeof value
}

function joinPath(path: string, key: string | number): string {
	return path === '' ? String(key) : `${path}.${key}`
}

/** Reads untrusted options field by field and collects every problem, like Cloudflare's 400 answer lists them all. */
class OptionReader {
	readonly issues: QuickActionIssue[] = []

	issue(path: string, message: string): undefined {
		this.issues.push({ path, message })
		return undefined
	}

	private expected(path: string, type: string, value: unknown): undefined {
		return this.issue(path, `Invalid input: expected ${type}, received ${describeType(value)}`)
	}

	/**
	 * An object; with `strictKeys`, other keys are an issue (Cloudflare is strict only for the top level, `pdfOptions` and
	 * `addScriptTag`, and ignores unknown keys elsewhere). Returns undefined for an absent or invalid value.
	 */
	object(value: unknown, path: string, strictKeys?: readonly string[]): Record<string, unknown> | undefined {
		if (value === undefined) return undefined
		if (!isRecord(value)) return this.expected(path, 'object', value)
		const unknownKeys = strictKeys === undefined ? [] : Object.keys(value).filter(key => !strictKeys.includes(key))
		if (unknownKeys.length > 0) {
			this.issue(path, `Unrecognized key${unknownKeys.length > 1 ? 's' : ''}: ${unknownKeys.map(key => `"${key}"`).join(', ')}`)
		}
		return value
	}

	string(value: unknown, path: string): string | undefined {
		if (value === undefined || typeof value === 'string') return value
		return this.expected(path, 'string', value)
	}

	nonEmptyString(value: unknown, path: string): string | undefined {
		const text = this.string(value, path)
		if (text === '') this.issue(path, 'Too small: expected string to have >=1 characters')
		return text === '' ? undefined : text
	}

	boolean(value: unknown, path: string): boolean | undefined {
		if (value === undefined || typeof value === 'boolean') return value
		return this.expected(path, 'boolean', value)
	}

	number(
		value: unknown,
		path: string,
		range: { min?: number; max?: number; minMessage?: string; maxMessage?: string } = {},
	): number | undefined {
		if (value === undefined) return undefined
		if (typeof value !== 'number' || !Number.isFinite(value)) return this.expected(path, 'number', value)
		if (range.min !== undefined && value < range.min) {
			return this.issue(path, range.minMessage ?? `Too small: expected number to be >=${range.min}`)
		}
		if (range.max !== undefined && value > range.max) {
			return this.issue(path, range.maxMessage ?? `Too big: expected number to be <=${range.max}`)
		}
		return value
	}

	stepTimeout(value: unknown, path: string): number | undefined {
		return this.number(value, path, { max: MAX_STEP_TIMEOUT_MS, maxMessage: `Timeout cannot exceed ${MAX_STEP_TIMEOUT_MS}ms.` })
	}

	/** `true` or absent; Cloudflare rejects `false` for `waitForSelector.hidden` / `visible`. */
	trueFlag(value: unknown, path: string): true | undefined {
		if (value === undefined || value === true) return value
		return this.issue(path, 'Invalid input: expected true')
	}

	oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T | undefined {
		if (value === undefined) return undefined
		const match = allowed.find(candidate => candidate === value)
		if (match !== undefined) return match
		return this.issue(path, `Invalid option: expected one of ${allowed.map(option => `"${option}"`).join('|')}`)
	}

	length(value: unknown, path: string): string | number | undefined {
		if (value === undefined || typeof value === 'string' || typeof value === 'number') return value
		return this.expected(path, 'string or number', value)
	}

	array<T>(value: unknown, path: string, item: (value: unknown, path: string) => T | undefined): T[] | undefined {
		if (value === undefined) return undefined
		if (!Array.isArray(value)) return this.expected(path, 'array', value)
		return value.flatMap((entry, index) => {
			const parsed = item(entry, joinPath(path, index))
			return parsed === undefined ? [] : [parsed]
		})
	}

	stringRecord(value: unknown, path: string): Record<string, string> | undefined {
		if (value === undefined) return undefined
		if (!isRecord(value)) return this.expected(path, 'record', value)
		const record: Record<string, string> = {}
		for (const [key, entry] of Object.entries(value)) {
			const text = this.string(entry, joinPath(path, key))
			if (text !== undefined) record[key] = text
		}
		return record
	}

	/** The URL as the browser will see it: parsing drops leading spaces, control characters and tabs a raw check would miss. */
	url(value: unknown, path: string): URL | undefined {
		const text = this.string(value, path)
		if (text === undefined) return undefined
		return URL.parse(text) ?? this.issue(path, 'Invalid URL')
	}
}

function readStyleTag(reader: OptionReader, value: unknown, path: string): StyleTag | undefined {
	const tag = reader.object(value, path)
	if (tag === undefined) {
		if (value === undefined) reader.issue(path, 'Invalid input: expected object, received undefined')
		return undefined
	}
	const content = reader.string(tag.content, joinPath(path, 'content'))
	const url = reader.url(tag.url, joinPath(path, 'url'))?.href
	if (tag.content === undefined && tag.url === undefined) reader.issue(path, "Each style tag must have either 'content' or 'url' defined.")
	return { content, url }
}

function readScriptTag(reader: OptionReader, value: unknown, path: string): ScriptTag | undefined {
	const tag = reader.object(value, path, ['content', 'url', 'type', 'id'])
	if (tag === undefined) {
		if (value === undefined) reader.issue(path, 'Invalid input: expected object, received undefined')
		return undefined
	}
	return {
		content: reader.string(tag.content, joinPath(path, 'content')),
		url: reader.url(tag.url, joinPath(path, 'url'))?.href,
		type: reader.string(tag.type, joinPath(path, 'type')),
		id: reader.string(tag.id, joinPath(path, 'id')),
	}
}

function readSource(reader: OptionReader, options: Record<string, unknown>): PageOptions['source'] | undefined {
	if (options.url !== undefined && options.html !== undefined) {
		reader.issue('url', 'url and html cannot be set at the same time, please remove one of them')
		return undefined
	}
	if (options.html !== undefined) {
		const html = reader.nonEmptyString(options.html, 'html')
		return html === undefined ? undefined : { html }
	}
	if (options.url === undefined) {
		reader.issue('url', "Either 'url' or 'html' is required.")
		return undefined
	}
	const url = reader.url(options.url, 'url')
	if (url === undefined) return undefined
	if (['chrome:', 'javascript:', 'file:'].includes(url.protocol)) {
		return reader.issue('url', 'chrome://, javascript:, and file:// URLs are not allowed')
	}
	// The Chrome runs on the developer's machine, so anything that could reach its files (view-source:file:, …) stays out.
	if (!['http:', 'https:', 'data:'].includes(url.protocol)) {
		return reader.issue('url', `${url.protocol} URLs are not supported locally by lopata; use http:, https: or data:`)
	}
	return { url: url.href }
}

function readGotoOptions(reader: OptionReader, value: unknown): GoToOptions | undefined {
	const goto = reader.object(value, 'gotoOptions')
	if (goto === undefined) return undefined
	const waitUntil = Array.isArray(goto.waitUntil)
		? reader.array(goto.waitUntil, 'gotoOptions.waitUntil', (event, path) => reader.oneOf(event, path, LIFECYCLE_EVENTS))
		: reader.oneOf(goto.waitUntil, 'gotoOptions.waitUntil', LIFECYCLE_EVENTS)
	return {
		// Puppeteer reads a timeout of 0 or below as none, and navigation is not bounded by `actionTimeout`.
		timeout: reader.number(goto.timeout, 'gotoOptions.timeout', {
			min: 1,
			max: MAX_GOTO_TIMEOUT_MS,
			maxMessage: `Timeout cannot exceed ${MAX_GOTO_TIMEOUT_MS}ms.`,
		}) ?? DEFAULT_GOTO_TIMEOUT_MS,
		waitUntil: waitUntil ?? 'domcontentloaded',
		referer: reader.string(goto.referer, 'gotoOptions.referer'),
		referrerPolicy: reader.string(goto.referrerPolicy, 'gotoOptions.referrerPolicy'),
	}
}

function readViewport(reader: OptionReader, value: unknown): Viewport {
	const viewport = reader.object(value, 'viewport')
	if (viewport === undefined) return DEFAULT_VIEWPORT
	const width = reader.number(viewport.width, 'viewport.width')
	const height = reader.number(viewport.height, 'viewport.height')
	if (viewport.width === undefined) reader.issue('viewport.width', 'Invalid input: expected number, received undefined')
	if (viewport.height === undefined) reader.issue('viewport.height', 'Invalid input: expected number, received undefined')
	return {
		width: width ?? DEFAULT_VIEWPORT.width,
		height: height ?? DEFAULT_VIEWPORT.height,
		deviceScaleFactor: reader.number(viewport.deviceScaleFactor, 'viewport.deviceScaleFactor'),
		isMobile: reader.boolean(viewport.isMobile, 'viewport.isMobile'),
		isLandscape: reader.boolean(viewport.isLandscape, 'viewport.isLandscape'),
		hasTouch: reader.boolean(viewport.hasTouch, 'viewport.hasTouch'),
	}
}

function readWaitForSelector(reader: OptionReader, value: unknown): PageOptions['waitForSelector'] {
	const wait = reader.object(value, 'waitForSelector')
	if (wait === undefined) return undefined
	const selector = reader.string(wait.selector, 'waitForSelector.selector')
	if (wait.selector === undefined) reader.issue('waitForSelector.selector', 'Invalid input: expected string, received undefined')
	const parsed = {
		hidden: reader.trueFlag(wait.hidden, 'waitForSelector.hidden'),
		visible: reader.trueFlag(wait.visible, 'waitForSelector.visible'),
		timeout: reader.stepTimeout(wait.timeout, 'waitForSelector.timeout'),
	}
	return selector === undefined ? undefined : { selector, ...parsed }
}

function readAuthenticate(reader: OptionReader, value: unknown): PageOptions['authenticate'] {
	const auth = reader.object(value, 'authenticate')
	if (auth === undefined) return undefined
	const username = reader.nonEmptyString(auth.username, 'authenticate.username')
	const password = reader.nonEmptyString(auth.password, 'authenticate.password')
	if (auth.username === undefined) reader.issue('authenticate.username', 'Invalid input: expected string, received undefined')
	if (auth.password === undefined) reader.issue('authenticate.password', 'Invalid input: expected string, received undefined')
	return username === undefined || password === undefined ? undefined : { username, password }
}

function readPdfOptions(reader: OptionReader, value: unknown): PDFOptions {
	const pdf = reader.object(value, 'pdfOptions', [
		'scale',
		'displayHeaderFooter',
		'headerTemplate',
		'footerTemplate',
		'printBackground',
		'landscape',
		'pageRanges',
		'format',
		'width',
		'height',
		'preferCSSPageSize',
		'margin',
		'omitBackground',
		'tagged',
		'outline',
		'timeout',
	])
	if (pdf === undefined) return { format: 'letter' }
	const margin = reader.object(pdf.margin, 'pdfOptions.margin')
	return {
		scale: reader.number(pdf.scale, 'pdfOptions.scale', { min: 0.1, max: 2 }),
		displayHeaderFooter: reader.boolean(pdf.displayHeaderFooter, 'pdfOptions.displayHeaderFooter'),
		headerTemplate: reader.string(pdf.headerTemplate, 'pdfOptions.headerTemplate'),
		footerTemplate: reader.string(pdf.footerTemplate, 'pdfOptions.footerTemplate'),
		printBackground: reader.boolean(pdf.printBackground, 'pdfOptions.printBackground'),
		landscape: reader.boolean(pdf.landscape, 'pdfOptions.landscape'),
		pageRanges: reader.string(pdf.pageRanges, 'pdfOptions.pageRanges'),
		format: reader.oneOf(pdf.format, 'pdfOptions.format', PAPER_FORMATS) ?? 'letter',
		width: reader.length(pdf.width, 'pdfOptions.width'),
		height: reader.length(pdf.height, 'pdfOptions.height'),
		preferCSSPageSize: reader.boolean(pdf.preferCSSPageSize, 'pdfOptions.preferCSSPageSize'),
		margin: margin && {
			top: reader.length(margin.top, 'pdfOptions.margin.top'),
			right: reader.length(margin.right, 'pdfOptions.margin.right'),
			bottom: reader.length(margin.bottom, 'pdfOptions.margin.bottom'),
			left: reader.length(margin.left, 'pdfOptions.margin.left'),
		},
		omitBackground: reader.boolean(pdf.omitBackground, 'pdfOptions.omitBackground'),
		tagged: reader.boolean(pdf.tagged, 'pdfOptions.tagged'),
		outline: reader.boolean(pdf.outline, 'pdfOptions.outline'),
		timeout: reader.number(pdf.timeout, 'pdfOptions.timeout'),
	}
}

/** Parse the options of a `pdf` quick action. Throws for what lopata does not support; returns Cloudflare's 400 issues otherwise. */
export function parsePdfActionOptions(value: unknown): { options: PdfActionOptions } | { issues: QuickActionIssue[] } {
	if (!isRecord(value)) {
		// The binding reads `options.url` first; workerd fails the same way for a missing options object.
		throw new TypeError(`Cannot read properties of ${describeType(value)} (reading 'url')`)
	}
	for (const option of UNSUPPORTED_OPTIONS) {
		const set = value[option]
		// An empty list asks for nothing, so it needs no support
		if (set !== undefined && !(Array.isArray(set) && set.length === 0)) throw notSupportedLocally(`quickAction() option "${option}"`)
	}
	if (value.browser === 'kitesurf') throw notSupportedLocally('quickAction() option "browser: kitesurf"')

	const reader = new OptionReader()
	reader.object(value, '', [...PAGE_OPTION_KEYS, 'pdfOptions'])
	if (value.browser !== undefined) reader.oneOf(value.browser, 'browser', ['kitesurf'])
	// Lopata has no quick-action cache; the TTL is validated and then has nothing to apply to.
	reader.number(value.cacheTTL, 'cacheTTL', { min: 0, max: 86_400, minMessage: 'Cache ttl minimum is 0s', maxMessage: 'Cache ttl maximum is 24h' })
	const source = readSource(reader, value)
	const options = {
		addStyleTag: reader.array(value.addStyleTag, 'addStyleTag', (tag, path) => readStyleTag(reader, tag, path)) ?? [],
		addScriptTag: reader.array(value.addScriptTag, 'addScriptTag', (tag, path) => readScriptTag(reader, tag, path)) ?? [],
		authenticate: readAuthenticate(reader, value.authenticate),
		emulateMediaType: reader.string(value.emulateMediaType, 'emulateMediaType'),
		gotoOptions: readGotoOptions(reader, value.gotoOptions),
		setExtraHTTPHeaders: reader.stringRecord(value.setExtraHTTPHeaders, 'setExtraHTTPHeaders'),
		setJavaScriptEnabled: reader.boolean(value.setJavaScriptEnabled, 'setJavaScriptEnabled'),
		userAgent: reader.string(value.userAgent, 'userAgent') ?? DEFAULT_USER_AGENT,
		viewport: readViewport(reader, value.viewport),
		waitForSelector: readWaitForSelector(reader, value.waitForSelector),
		waitForTimeout: reader.stepTimeout(value.waitForTimeout, 'waitForTimeout'),
		bestAttempt: reader.boolean(value.bestAttempt, 'bestAttempt') ?? false,
		actionTimeout: reader.stepTimeout(value.actionTimeout, 'actionTimeout'),
		pdfOptions: readPdfOptions(reader, value.pdfOptions),
	}
	// An absent source always comes with an issue; the check only narrows the type.
	if (reader.issues.length > 0 || source === undefined) return { issues: reader.issues }
	return { options: { ...options, source } }
}

const CONTEXT_DESTROYED =
	'The execution context was destroyed, most likely because of a navigation or page reload. Check gotoOptions/waitForSelector/waitForTimeout options.'
const TARGET_CLOSED = 'The target closed. Check gotoOptions/waitForSelector/waitForTimeout options.'

/**
 * Cloudflare's user errors (HTTP 422): substrings of the browser's error (an inner array needs all its parts), the
 * code, the message and the detail (the browser's message when omitted, none when null). Copied from miniflare.
 */
const USER_ERRORS: [(string | string[])[], number, string, (string | null)?][] = [
	[['_SSL_', '_CERT_'], 5000, 'Certificate and/or SSL error when attempting to load page'],
	[['net::ERR_ADDRESS_'], 5001, 'Address unreachable error when attempting to load page'],
	[['net::ERR_ABORTED'], 5002, 'Network connection aborted.'],
	[['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_DNS_TIMED_OUT'], 5005, 'DNS resolution failed'],
	[['ERR_TIMED_OUT', 'net::ERR_CONNECTION_TIMED_OUT'], 5002, 'Timeout when browsing to url'],
	[['net::ERR_TOO_MANY_REDIRECTS'], 5003, 'Network error: Too many redirects'],
	[['net::ERR_HTTP2_PROTOCOL_ERROR'], 5004, 'Network error: HTTP2 error'],
	[
		['net::ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_RESET', 'net::ERR_TUNNEL_CONNECTION_FAILED'],
		5006,
		'Network connection closed.',
		'Can also happen due to failure to resolve DNS.',
	],
	[['net::ERR_CONNECTION_REFUSED'], 5008, 'Server refused connection.', ''],
	[['net::ERR_INVALID_URL', 'net::ERR_FILE_NOT_FOUND'], 5010, 'Invalid Url when attempting to load page'],
	[['net::ERR_EMPTY_RESPONSE'], 5011, 'Empty response from server'],
	[['net::'], 5009, 'Network error when attempting to load page'],
	[['Session with given id not found'], 6001, TARGET_CLOSED],
	[['Execution context was destroyed, most likely because of a navigation'], 6000, CONTEXT_DESTROYED],
	[
		['Navigation timeout', 'timed out', 'Timed out after waiting ', ['Waiting failed: ', ' exceeded']],
		6002,
		'A timeout was reached. Check gotoOptions/waitForSelector/waitForTimeout/actionTimeout options.',
	],
	[
		[
			'Navigating frame was detached',
			'Cannot find context with specified id',
			['Protocol error', 'No node with given id found'],
			['Protocol error', 'Node with given id does not belong to the document'],
		],
		6000,
		CONTEXT_DESTROYED,
	],
	[['Page.printToPDF'], 6003, 'Failed to capture screenshot or generate PDF. The page may be too large or in an invalid state.'],
	[["This document requires 'TrustedScript' assignment"], 6004, 'Content Security Policy blocked script execution'],
	[
		['is not a valid selector', "Failed to execute 'querySelectorAll'"],
		6005,
		'An invalid CSS selector was provided. Check your selector/waitForSelector/root syntax.',
		null,
	],
	[
		['Could not load script', "Cannot read properties of null (reading 'appendChild')"],
		6006,
		'Could not inject the requested script into the page. The target page may not support script injection (no <head>/<body>) or the script could not be loaded.',
	],
	[[['Protocol error', 'Target closed'], 'waitForFunction failed: frame got detached'], 6001, TARGET_CLOSED],
]

function errorResponse(error: unknown): Response {
	const raw = error instanceof Error ? error.message : String(error)
	const userError = USER_ERRORS.find(([entries]) =>
		entries.some(entry => typeof entry === 'string' ? raw.includes(entry) : entry.every(part => raw.includes(part)))
	)
	if (userError === undefined) {
		return Response.json({ success: false, errors: [{ message: raw || 'Internal Error', code: 2000 }] }, { status: 500 })
	}
	const [, code, message, detail = raw.trim()] = userError
	return Response.json({ success: false, errors: [{ code, message, detail: detail ?? undefined }] }, { status: 422 })
}

function withBrowserMs(response: Response, ms: number): Response {
	if (response.status < 500) response.headers.set('X-Browser-Ms-Used', String(ms))
	return response
}

async function withTimeout<T>(promise: Promise<T>, ms: number, error: Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(error), ms)))])
	} finally {
		clearTimeout(timer)
	}
}

/** With `bestAttempt`, a failed navigation or wait lets the action go on with the page as it is. */
function swallowIf(bestAttempt: boolean) {
	return (error: unknown): void => {
		if (!bestAttempt) throw error
	}
}

function causeChainMessage(error: Error): string {
	const messages = [error.message]
	for (let cause = error.cause; cause instanceof Error; cause = cause.cause) {
		if (cause.message) messages.push(cause.message)
	}
	return messages.join(': ')
}

/** Open the page and load `url` or `html`; navigation is bounded by `gotoOptions.timeout`, not by `actionTimeout`. */
async function openPage(context: BrowserContext, options: PageOptions): Promise<Page> {
	const page = await context.newPage()
	page.on('dialog', dialog => void dialog.dismiss().catch(() => {}))
	if (options.emulateMediaType !== undefined) await page.emulateMediaType(options.emulateMediaType)
	await page.setViewport(options.viewport)
	await page.setUserAgent(options.userAgent)
	if (options.authenticate) await page.authenticate(options.authenticate)
	if (options.setExtraHTTPHeaders) await page.setExtraHTTPHeaders(options.setExtraHTTPHeaders)
	if (options.setJavaScriptEnabled !== undefined) await page.setJavaScriptEnabled(options.setJavaScriptEnabled)

	if ('url' in options.source) {
		await page
			.goto(options.source.url, options.gotoOptions ?? { timeout: DEFAULT_GOTO_TIMEOUT_MS, waitUntil: 'domcontentloaded' })
			.catch(swallowIf(options.bestAttempt))
	} else {
		const { timeout, waitUntil } = options.gotoOptions ?? {}
		await page.setContent(options.source.html, { timeout, waitUntil }).catch(swallowIf(options.bestAttempt))
	}
	return page
}

/** The steps after page load, which `actionTimeout` bounds; `signal` stops them once the action has ended. */
async function printPdf(page: Page, options: PdfActionOptions, signal: AbortSignal): Promise<Response> {
	// Browser Run ignores a style tag that fails to load (miniflare does the same); a failed script tag fails the action.
	for (const tag of options.addStyleTag) await page.addStyleTag(tag).catch(() => {})
	for (const tag of options.addScriptTag) await page.addScriptTag(tag)
	if (options.waitForSelector) {
		const { selector, ...waitOptions } = options.waitForSelector
		await page
			.waitForSelector(selector, { ...waitOptions, signal })
			.catch((error: unknown) => {
				// Puppeteer puts the reason (`Waiting failed: 300ms exceeded`) in `cause`; the error code is read from the message.
				throw error instanceof Error ? new Error(causeChainMessage(error), { cause: error }) : error
			})
			.catch(swallowIf(options.bestAttempt))
	}
	if (options.waitForTimeout) await sleep(options.waitForTimeout, undefined, { signal })
	signal.throwIfAborted()
	const pdf = await page.pdf(options.pdfOptions)
	return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
}

/** A browser of its own for one quick action: a launched Chrome, or a connection to the configured external one. */
export interface QuickActionBrowser {
	browser: Browser
	/** Close the launched Chrome, or only disconnect from an external one. */
	close(): Promise<void>
}

/**
 * Run `env.BROWSER.quickAction(action, options)`. An unknown action, a quick action other than `pdf`, an option lopata
 * does not support and a browser that cannot start throw; everything Cloudflare answers with an HTTP status comes back
 * as a Response.
 */
export async function runQuickAction(
	config: BrowserConfig,
	openBrowser: (config: BrowserConfig) => Promise<QuickActionBrowser>,
	action: unknown,
	rawOptions: unknown,
): Promise<Response> {
	const name = QUICK_ACTION_NAMES.find(candidate => candidate === action)
	if (name === undefined) throw new Error(`Invalid quick action: ${String(action)}`)
	if (name !== 'pdf') throw notSupportedLocally(`quickAction('${name}')`)

	const parsed = parsePdfActionOptions(rawOptions)
	if ('issues' in parsed) return withBrowserMs(Response.json({ success: false, errors: parsed.issues }, { status: 400 }), 0)
	const { options } = parsed

	const { browser, close } = await openBrowser(config)
	const start = performance.now()
	const actionEnded = new AbortController()
	let context: BrowserContext | undefined
	try {
		context = await browser.createBrowserContext()
		const page = await openPage(context, options)
		const response = await withTimeout(
			printPdf(page, options, actionEnded.signal),
			options.actionTimeout ?? DEFAULT_ACTION_TIMEOUT_MS,
			new Error('Request timed out'),
		)
		return withBrowserMs(response, Math.round(performance.now() - start))
	} catch (error) {
		return withBrowserMs(errorResponse(error), 0)
	} finally {
		actionEnded.abort()
		await context?.close().catch(() => {})
		await close().catch(() => {})
	}
}

/** A quick action's Response as a worker or Durable Object thread receives it over the binding RPC channel. */
export interface SerializedQuickActionResponse {
	status: number
	headers: [string, string][]
	body: Uint8Array
}

export async function serializeQuickActionResponse(response: Response): Promise<SerializedQuickActionResponse> {
	return { status: response.status, headers: [...response.headers], body: await response.bytes() }
}

function parseHeader(value: unknown): [string, string] {
	const parts: unknown[] = Array.isArray(value) ? value : []
	const [name, headerValue] = parts
	if (parts.length !== 2 || typeof name !== 'string' || typeof headerValue !== 'string') {
		throw new Error(`Unexpected Browser Run quick action header: ${JSON.stringify(value)}`)
	}
	return [name, headerValue]
}

export function parseSerializedQuickActionResponse(value: unknown): Response {
	if (!isRecord(value) || typeof value.status !== 'number' || !(value.body instanceof Uint8Array) || !Array.isArray(value.headers)) {
		throw new Error('Unexpected Browser Run quick action result')
	}
	const headers: unknown[] = value.headers
	return new Response(value.body, { status: value.status, headers: headers.map(parseHeader) })
}
