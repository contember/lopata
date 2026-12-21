import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer'
import { BrowserRunSessions, createBrowserRunBinding } from '../src/bindings/browser'
import { runQuickAction } from '../src/bindings/browser-quick-action'

const hasChrome = existsSync(puppeteer.executablePath())

/** The page boxes of a PDF in points, e.g. `[[595.92, 420]]` for one A5 landscape page. */
async function pageSizes(response: Response): Promise<number[][]> {
	const text = Buffer.from(await response.arrayBuffer()).toString('latin1')
	expect(text.startsWith('%PDF-')).toBe(true)
	return [...text.matchAll(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/g)].map(match => [Math.round(Number(match[1])), Math.round(Number(match[2]))])
}

/** The `{ success: false, errors }` body of a Browser Run error answer. */
async function errorBody(response: Response): Promise<{ success: unknown; errors: unknown[] }> {
	const body: unknown = await response.json()
	if (typeof body !== 'object' || body === null || !('errors' in body) || !Array.isArray(body.errors) || !('success' in body)) {
		throw new Error(`Not a Browser Run error body: ${JSON.stringify(body)}`)
	}
	return { success: body.success, errors: body.errors }
}

describe('Browser Run quickAction()', () => {
	const browser = createBrowserRunBinding({}, new BrowserRunSessions())

	test('invalid options answer 400 with every issue, before any browser starts', async () => {
		const response = await browser.quickAction('pdf', {
			url: 'https://example.com',
			html: '<p>both</p>',
			pdfOption: {},
			gotoOptions: { timeout: 90_000, waitUntil: 'idle' },
			addStyleTag: [{}],
			pdfOptions: { format: 'b5', scale: 3, margin: { top: true } },
		})
		expect(response.status).toBe(400)
		expect(response.headers.get('X-Browser-Ms-Used')).toBe('0')
		const body = await errorBody(response)
		expect(body.success).toBe(false)
		expect(body.errors).toEqual(
			expect.arrayContaining([
				{ path: '', message: 'Unrecognized key: "pdfOption"' },
				{ path: 'url', message: 'url and html cannot be set at the same time, please remove one of them' },
				{ path: 'gotoOptions.timeout', message: 'Timeout cannot exceed 60000ms.' },
				{ path: 'gotoOptions.waitUntil', message: expect.stringContaining('Invalid option') },
				{ path: 'addStyleTag.0', message: "Each style tag must have either 'content' or 'url' defined." },
				{ path: 'pdfOptions.format', message: expect.stringContaining('"a4"') },
				{ path: 'pdfOptions.scale', message: 'Too big: expected number to be <=2' },
				{ path: 'pdfOptions.margin.top', message: 'Invalid input: expected string or number, received boolean' },
			]),
		)
		expect(body.errors).toHaveLength(8)

		// Puppeteer would read 0 as no timeout at all, so a page that never loads would hang the action
		for (const timeout of [0, -1]) {
			const unbounded = await browser.quickAction('pdf', { html: '<p></p>', gotoOptions: { timeout } })
			expect(unbounded.status).toBe(400)
			expect((await errorBody(unbounded)).errors).toEqual([{ path: 'gotoOptions.timeout', message: 'Too small: expected number to be >=1' }])
		}

		const missing = await browser.quickAction('pdf', {})
		expect(missing.status).toBe(400)
		expect((await errorBody(missing)).errors).toEqual([{ path: 'url', message: "Either 'url' or 'html' is required." }])

		// The browser strips leading spaces, control characters and tabs, so the check must see the parsed URL
		for (const url of ['file:///etc/hostname', ' file:///etc/hostname', '\u0000file:///etc/hostname', 'fi\tle:///etc/hostname']) {
			const fileUrl = await browser.quickAction('pdf', { url })
			expect((await errorBody(fileUrl)).errors).toEqual([{ path: 'url', message: 'chrome://, javascript:, and file:// URLs are not allowed' }])
		}
		const viewSource = await browser.quickAction('pdf', { url: 'view-source:file:///etc/hostname' })
		expect((await errorBody(viewSource)).errors).toEqual([{
			path: 'url',
			message: 'view-source: URLs are not supported locally by lopata; use http:, https: or data:',
		}])
	})

	test('what lopata cannot do throws instead of answering', async () => {
		await expect(browser.quickAction('print', { html: '<p></p>' })).rejects.toThrow('Invalid quick action: print')
		await expect(browser.quickAction('screenshot', { html: '<p></p>' })).rejects.toThrow(
			"Browser Run quickAction('screenshot') is not supported locally by lopata",
		)
		await expect(browser.quickAction('pdf', { html: '<p></p>', cookies: [{ name: 'a', value: 'b', domain: 'x' }] })).rejects.toThrow(
			'Browser Run quickAction() option "cookies" is not supported locally by lopata',
		)
		await expect(browser.quickAction('pdf', { html: '<p></p>', browser: 'kitesurf' })).rejects.toThrow('"browser: kitesurf" is not supported locally')
		await expect(browser.quickAction('pdf')).rejects.toThrow("Cannot read properties of undefined (reading 'url')")
	})

	test.skipIf(!hasChrome)('html with addStyleTag and pdfOptions renders a PDF as a streamed application/pdf Response', async () => {
		const response = await browser.quickAction('pdf', {
			html: '<h1>Invoice</h1>',
			// The style tag sets the page size, so the page box proves it reached the page before printing
			addStyleTag: [{ content: '@page { size: 400px 200px }' }],
			pdfOptions: { preferCSSPageSize: true, printBackground: true },
		})
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('application/pdf')
		expect(Number(response.headers.get('X-Browser-Ms-Used'))).toBeGreaterThan(0)
		expect(await pageSizes(response)).toEqual([[300, 150]])

		const a5 = await browser.quickAction('pdf', { html: '<h1>Invoice</h1>', pdfOptions: { format: 'a5', landscape: true } })
		expect(await pageSizes(a5)).toEqual([[596, 420]])

		// Without pdfOptions Browser Run prints US Letter; empty unsupported lists and unknown nested keys are accepted
		const letter = await browser.quickAction('pdf', { html: '<h1>Invoice</h1>', cookies: [], viewport: { width: 800, height: 600, extra: 1 } })
		expect(await pageSizes(letter)).toEqual([[612, 792]])
	}, 30_000)

	test.skipIf(!hasChrome)('viewport, emulateMediaType and addScriptTag reach the page', async () => {
		// Each option decides the page size through CSS, so the page box shows it was applied
		const viewport = await browser.quickAction('pdf', {
			html: '<p>x</p>',
			viewport: { width: 400, height: 300 },
			addScriptTag: [{ content: `document.head.insertAdjacentHTML('beforeend', '<style>@page { size: ' + innerWidth + 'px 100px }</style>')` }],
			pdfOptions: { preferCSSPageSize: true },
		})
		expect(await pageSizes(viewport)).toEqual([[300, 75]])

		const screen = await browser.quickAction('pdf', {
			html: '<style>@media screen { @page { size: 200px 100px } }</style><p>x</p>',
			emulateMediaType: 'screen',
			pdfOptions: { preferCSSPageSize: true },
		})
		expect(await pageSizes(screen)).toEqual([[150, 75]])
	}, 30_000)

	test.skipIf(!hasChrome)('actionTimeout bounds the steps after page load and stops them; the browser closes on every outcome', async () => {
		let closes = 0
		let prints = 0
		let launchedAt = 0
		const openBrowser = async () => {
			const launched = await puppeteer.launch()
			launchedAt = performance.now()
			// Count page.pdf() calls, so a step that outlives the action shows up
			const createBrowserContext = launched.createBrowserContext.bind(launched)
			launched.createBrowserContext = async options => {
				const context = await createBrowserContext(options)
				const newPage = context.newPage.bind(context)
				context.newPage = async () => {
					const page = await newPage()
					const pdf = page.pdf.bind(page)
					page.pdf = async pdfOptions => {
						prints++
						return pdf(pdfOptions)
					}
					return page
				}
				return context
			}
			return {
				browser: launched,
				close: () => {
					closes++
					return launched.close()
				},
			}
		}
		const timedOut = await runQuickAction({}, openBrowser, 'pdf', { html: '<p>x</p>', waitForTimeout: 1_500, actionTimeout: 200 })
		// Timed from the launch, so a slow Chrome start does not count against the 1.5 s wait
		expect(performance.now() - launchedAt).toBeLessThan(1_500)
		expect(timedOut.status).toBe(422)
		expect((await errorBody(timedOut)).errors).toEqual([expect.objectContaining({ code: 6002, detail: 'Request timed out' })])
		// Past the end of the wait the action must not have gone on to print
		await new Promise(resolve => setTimeout(resolve, 2_000))
		expect(prints).toBe(0)

		const printed = await runQuickAction({}, openBrowser, 'pdf', { html: '<p>x</p>', actionTimeout: 10_000 })
		expect(printed.status).toBe(200)
		expect(prints).toBe(1)
		expect(closes).toBe(2)

		// A failure that is not the page's answers 500 with code 2000
		const broken = await runQuickAction(
			{},
			async () => {
				const launched = await puppeteer.launch()
				await launched.close()
				return { browser: launched, close: async () => void closes++ }
			},
			'pdf',
			{ html: '<p>x</p>' },
		)
		expect(broken.status).toBe(500)
		expect((await errorBody(broken)).errors).toEqual([{ code: 2000, message: expect.any(String) }])
		expect(closes).toBe(3)
	}, 30_000)

	describe.skipIf(!hasChrome)('url', () => {
		let server: ReturnType<typeof Bun.serve>
		let lastEcho: Headers | undefined
		beforeAll(() => {
			server = Bun.serve({
				port: 0,
				hostname: '127.0.0.1',
				async fetch(request) {
					const path = new URL(request.url).pathname
					if (path === '/slow') await new Promise(r => setTimeout(r, 3_000))
					if (path === '/delayed') await new Promise(r => setTimeout(r, 800))
					if (path === '/echo') {
						if (request.headers.get('authorization') === null) {
							return new Response('login', { status: 401, headers: { 'www-authenticate': 'Basic realm="test"' } })
						}
						lastEcho = request.headers
					}
					return new Response('<p>page</p><p>two</p>', { headers: { 'content-type': 'text/html' } })
				},
			})
		})
		afterAll(() => server.stop(true))

		test('goto(url) renders the page', async () => {
			const response = await browser.quickAction('pdf', {
				url: `http://127.0.0.1:${server.port}/`,
				gotoOptions: { waitUntil: 'load' },
				pdfOptions: { format: 'a4' },
			})
			expect(response.status).toBe(200)
			expect(await pageSizes(response)).toEqual([[596, 842]])
		}, 30_000)

		test('userAgent, setExtraHTTPHeaders and authenticate reach the server', async () => {
			const response = await browser.quickAction('pdf', {
				url: `http://127.0.0.1:${server.port}/echo`,
				userAgent: 'lopata-test-agent',
				setExtraHTTPHeaders: { 'x-test': 'yes' },
				authenticate: { username: 'user', password: 'secret' },
			})
			expect(response.status).toBe(200)
			expect(lastEcho?.get('user-agent')).toBe('lopata-test-agent')
			expect(lastEcho?.get('x-test')).toBe('yes')
			expect(lastEcho?.get('authorization')).toBe(`Basic ${btoa('user:secret')}`)
		}, 30_000)

		test('actionTimeout does not count the navigation', async () => {
			const response = await browser.quickAction('pdf', { url: `http://127.0.0.1:${server.port}/delayed`, actionTimeout: 200 })
			expect(response.status).toBe(200)
		}, 30_000)

		test('gotoOptions.timeout bounds the navigation; a timeout answers 422 with code 6002', async () => {
			const response = await browser.quickAction('pdf', { url: `http://127.0.0.1:${server.port}/slow`, gotoOptions: { timeout: 300 } })
			expect(response.status).toBe(422)
			expect(response.headers.get('X-Browser-Ms-Used')).toBe('0')
			expect(await response.json()).toEqual({
				success: false,
				errors: [{
					code: 6002,
					message: 'A timeout was reached. Check gotoOptions/waitForSelector/waitForTimeout/actionTimeout options.',
					detail: expect.stringContaining('Navigation timeout of 300 ms exceeded'),
				}],
			})
		}, 30_000)

		test('a waitForSelector that times out answers 422; with bestAttempt the page prints as it is', async () => {
			const options = { url: `http://127.0.0.1:${server.port}/`, waitForSelector: { selector: '#never', timeout: 300 } }
			const failed = await browser.quickAction('pdf', options)
			expect(failed.status).toBe(422)
			expect((await errorBody(failed)).errors).toEqual([expect.objectContaining({ code: 6002 })])

			const response = await browser.quickAction('pdf', { ...options, bestAttempt: true })
			expect(response.status).toBe(200)
			expect(await pageSizes(response)).toEqual([[612, 792]])
		}, 30_000)

		test('a refused connection answers 422 with code 5008', async () => {
			const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
			const port = closed.port
			await closed.stop(true)
			const response = await browser.quickAction('pdf', { url: `http://127.0.0.1:${port}/` })
			expect(response.status).toBe(422)
			expect((await errorBody(response)).errors).toEqual([{ code: 5008, message: 'Server refused connection.', detail: '' }])
		}, 30_000)
	})
})
