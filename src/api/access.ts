import { isIP } from 'node:net'
import { matchHost } from '../route-matcher'

/** Hosts accepted beside the local ones. */
export interface AcceptedHosts {
	/** Patterns as in `hosts` of lopata.config.ts. */
	patterns: readonly string[]
	/** Requests may name any host. It says nothing about the pages that send them. */
	any?: boolean
}

function parseUrl(url: string): URL | null {
	return URL.canParse(url) ? new URL(url) : null
}

function isLocalName(hostname: string): boolean {
	return hostname === 'localhost' || hostname.endsWith('.localhost')
}

function isIpAddress(hostname: string): boolean {
	return isIP(hostname.replace(/^\[|\]$/g, '')) !== 0
}

/** How a container reaches this machine. `.internal` is reserved, so no page on the internet can have this host. */
const CONTAINER_HOST = 'host.docker.internal'

function isAcceptedHost(hostname: string, accepted: AcceptedHosts): boolean {
	if (isLocalName(hostname) || hostname === CONTAINER_HOST) return true
	if (isIpAddress(hostname)) return true
	return accepted.any === true || isConfiguredHost(hostname, accepted)
}

function isConfiguredHost(hostname: string, accepted: AcceptedHosts): boolean {
	return accepted.patterns.some(pattern => matchHost(hostname, pattern.toLowerCase()))
}

/**
 * The dashboard API and the local endpoints that run handlers or read queues have no authentication, so they answer only
 * on a known host, and to a browser only for a page of that host. A client that is not a browser sends neither `Origin`
 * nor `Sec-Fetch-Site`; nor does a browser for an `<img>` on a plain http host that is not local. Returns the refusal, or null.
 */
export function refuseApiRequest(headers: Headers, accepted: AcceptedHosts): Response | null {
	const host = headers.get('host') ?? ''
	const refused = refuseHost(host, accepted)
	if (refused) return refused

	const origin = headers.get('origin')
	const site = headers.get('sec-fetch-site')
	const samePage = origin !== null ? isHostOf(origin, host) : site === null || site === 'same-origin' || site === 'none'
	if (samePage) return null
	return refusal('This endpoint accepts requests only from pages of its own origin. A proxy in front of it has to forward the Host header.')
}

/**
 * The S3 endpoint takes uploads from pages of a project on another port or host, as a bucket with CORS does, but not from
 * a foreign site. Without `Origin` a page can only send a GET, e.g. an `<img>`; no CORS header then lets it read the response.
 */
export function refuseS3Request(headers: Headers, accepted: AcceptedHosts): Response | null {
	const host = headers.get('host') ?? ''
	const refused = refuseHost(host, accepted)
	if (refused) return refused

	const origin = headers.get('origin')
	if (origin === null || isProjectPage(origin, host, accepted)) return null
	return refusal(
		`The S3 endpoint does not accept requests from pages of "${origin}". Pages on localhost, *.localhost and the host of the endpoint may call it, on any port. Add another host to "hosts" in lopata.config.ts, or to "server.allowedHosts" in the Vite config.`,
	)
}

function refuseHost(host: string, accepted: AcceptedHosts): Response | null {
	const target = parseUrl(`http://${host}`)
	if (target && isAcceptedHost(target.hostname, accepted)) return null
	return refusal(
		`Lopata does not accept the host "${host}" here. Use localhost, *.localhost or an IP address, or add the host to "hosts" in lopata.config.ts, or to "server.allowedHosts" in the Vite config.`,
	)
}

/** Unlike the host of a request, an IP address says nothing about a page: a foreign site can have one too. */
function isProjectPage(origin: string, host: string, accepted: AcceptedHosts): boolean {
	const page = parseUrl(origin)?.hostname
	if (!page) return false
	if (page === parseUrl(`http://${host}`)?.hostname) return true
	return (isIpAddress(page) && LOOPBACK.test(page)) || isLocalName(page) || isConfiguredHost(page, accepted)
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
	console.warn('[lopata] WARNING: the dashboard API, /__s3/<bucket> and /cdn-cgi/handler/* are UNAUTHENTICATED and reachable from the network.')
	console.warn('[lopata]          Anyone on your network can read and change the local data of every binding.')
}
