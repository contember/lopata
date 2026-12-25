import { isIP } from 'node:net'
import { matchHost } from '../route-matcher'

/** Hosts the API accepts beside the local ones: patterns as in `hosts` of lopata.config.ts, or `true` for any. */
export type AcceptedHosts = readonly string[] | true

function parseUrl(url: string): URL | null {
	return URL.canParse(url) ? new URL(url) : null
}

function isAcceptedHost(hostname: string, accepted: AcceptedHosts): boolean {
	if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
	if (isIP(hostname.replace(/^\[|\]$/g, '')) !== 0) return true
	return accepted === true || accepted.some(pattern => matchHost(hostname, pattern.toLowerCase()))
}

/**
 * The dashboard API has no authentication, so it answers only on a known host, and to a browser only for a page of
 * that host. A client that is not a browser sends neither `Origin` nor `Sec-Fetch-Site`. Returns the refusal, or null.
 */
export function refuseApiRequest(headers: Headers, accepted: AcceptedHosts): Response | null {
	const host = headers.get('host') ?? ''
	const target = parseUrl(`http://${host}`)
	if (!target || !isAcceptedHost(target.hostname, accepted)) {
		return refusal(
			`The dashboard API does not accept the host "${host}". Use localhost, *.localhost or an IP address, or add the host to "hosts" in lopata.config.ts, or to "server.allowedHosts" in the Vite config.`,
		)
	}

	const origin = headers.get('origin')
	const site = headers.get('sec-fetch-site')
	const samePage = origin !== null ? isHostOf(origin, host) : site === null || site === 'same-origin' || site === 'none'
	if (samePage) return null
	return refusal('The dashboard API accepts requests only from pages of its own origin. A proxy in front of it has to forward the Host header.')
}

/** Only hosts are compared, `host` read with the protocol of the page: behind a TLS proxy the page is on https and this server on http. */
function isHostOf(origin: string, host: string): boolean {
	const page = parseUrl(origin)
	// Without a host of its own, as in `file://`, a page belongs to none.
	return page !== null && page.host !== '' && parseUrl(`${page.protocol}//${host}`)?.host === page.host
}

function refusal(error: string): Response {
	return Response.json({ error }, { status: 403 })
}

const LOOPBACK = /^(localhost|127\..+|\[?::1\]?)$/

/** Warns when the server listens on more than the loopback interface. */
export function warnIfReachable(hostname: string): void {
	if (LOOPBACK.test(hostname)) return
	console.warn('[lopata] WARNING: the dashboard API and the S3 endpoint at /__s3/<bucket> are UNAUTHENTICATED and reachable from the network.')
	console.warn('[lopata]          Anyone on your network can read and change the local data of every binding.')
}
