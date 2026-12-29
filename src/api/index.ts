import type { WranglerConfig } from '../config'
import type { GenerationManager } from '../generation-manager'
import type { LopataConfig } from '../lopata-config'
import type { RouteDispatcher } from '../route-matcher'
import type { WorkerRegistry } from '../worker-registry'
import { type AcceptedHosts, refuseApiRequest, refuseS3Request } from './access'
import { dispatch } from './dispatch'
import { handleR2Download, handleR2Upload } from './r2'
import type { HandlerContext, HostRouteInfo } from './types'

const ctx: HandlerContext = { config: null, manager: null, registry: null, lopataConfig: null, routeDispatcher: null, hostRoutes: [] }

export function setDashboardConfig(config: WranglerConfig): void {
	ctx.config = config
}

export function setGenerationManager(manager: GenerationManager): void {
	ctx.manager = manager
}

export function setWorkerRegistry(registry: WorkerRegistry): void {
	ctx.registry = registry
}

export function setLopataConfig(config: LopataConfig): void {
	ctx.lopataConfig = config
}

export function setRouteDispatcher(dispatcher: RouteDispatcher): void {
	ctx.routeDispatcher = dispatcher
}

export function setHostRoutes(routes: HostRouteInfo[]): void {
	ctx.hostRoutes = routes
}

let acceptedHosts: AcceptedHosts = { patterns: [] }

/** Hosts the API accepts beside the local ones and those of `setHostRoutes`. */
export function setAcceptedHosts(hosts: AcceptedHosts): void {
	acceptedHosts = hosts
}

function allAcceptedHosts(): AcceptedHosts {
	return { ...acceptedHosts, patterns: [...acceptedHosts.patterns, ...ctx.hostRoutes.map(route => route.pattern)] }
}

/** The refusal of a request the API does not accept, or null. An upgrade of `/__api/traces/ws` has to ask by itself. */
export function checkApiAccess(headers: Headers): Response | null {
	return refuseApiRequest(headers, allAcceptedHosts())
}

/** The refusal of a request to a local endpoint outside `/__api`, or null when it is accepted or belongs to the worker. */
export function checkEndpointAccess(pathname: string, headers: Headers): Response | null {
	if (pathname.startsWith('/__s3/')) return refuseS3Request(headers, allAcceptedHosts())
	if (pathname.startsWith('/cdn-cgi/handler/') || pathname.startsWith('/__artifacts/git/')) return checkApiAccess(headers)
	return null
}

export function handleApiRequest(request: Request): Response | Promise<Response> {
	const refused = checkApiAccess(request.headers)
	if (refused) return refused

	const url = new URL(request.url)

	// RPC endpoint
	if (url.pathname === '/__api/rpc' && request.method === 'POST') {
		return dispatch(request, ctx)
	}

	// R2 upload (multipart/form-data)
	if (url.pathname === '/__api/r2/upload' && request.method === 'POST') {
		return handleR2Upload(request)
	}

	// R2 download
	if (url.pathname === '/__api/r2/download' && request.method === 'GET') {
		return handleR2Download(url)
	}

	return new Response('Not found', { status: 404 })
}
