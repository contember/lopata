// Capture deeper stacks in dev mode (default is 10, async boundaries still truncate)
Error.stackTraceLimit = 50

// Prevent unhandled rejections from worker code from crashing the dev server
process.on('unhandledRejection', (reason) => {
	console.error('[lopata] Unhandled promise rejection:', reason)
})

// Last-resort guard so a synchronous throw on main (e.g. a worker message
// handler choking on a non-serializable user value) logs instead of killing the
// whole dev server — every worker, the dashboard and the file watcher with it.
process.on('uncaughtException', (err) => {
	console.error('[lopata] Uncaught exception (dev server kept alive):', err)
})

import '../plugin'
import path from 'node:path'
import {
	checkApiAccess,
	checkEndpointAccess,
	handleApiRequest,
	setAcceptedHosts,
	setDashboardConfig,
	setGenerationManager,
	setHostRoutes,
	setLopataConfig,
	setRouteDispatcher,
	setWorkerRegistry,
} from '../api'
import { warnIfReachable } from '../api/access'
import { handleArtifactsGitRequest } from '../bindings/artifacts-git-http'
import { reapOrphanContainers } from '../bindings/container-cleanup'
import { moveAuxiliaryDurableObjectData } from '../bindings/do-storage-key'
import { QueuePullConsumer } from '../bindings/queue'
import type { AckRequest, PullRequest } from '../bindings/queue'
import { CFWebSocket, copyWebSocketBytes } from '../bindings/websocket-pair'
import type { WranglerConfig } from '../config'
import { findConfigPath, hasScript, loadConfig } from '../config'
import { startConnectListeners } from '../connect-listeners'
import { handleDashboardRequest } from '../dashboard-serve'
import { getDatabase, getDataDir } from '../db'
import { FileWatcher } from '../file-watcher'
import { GenerationManager } from '../generation-manager'
import { ImportGraphWatcher } from '../import-graph'
import { loadLopataConfig } from '../lopata-config'
import { addCfProperty } from '../request-cf'
import { extractHostname, RouteDispatcher } from '../route-matcher'
import { handleS3ProxyRequest, matchS3Path } from '../s3/proxy'
import { getTraceStore } from '../tracing/store'
import type { TraceEvent } from '../tracing/types'
import { WorkerRegistry } from '../worker-registry'
import type { CliContext } from './context'
import { parseArgs } from './context'

function makeReloadCallback(manager: GenerationManager, successLabel: string): () => void {
	return () => {
		manager.reload().then(gen => {
			console.log(`[lopata] ${successLabel} → generation ${gen.id}`)
		}).catch(err => {
			console.error('[lopata] Reload failed:', err)
		})
	}
}

export async function run(ctx: CliContext, args: string[]) {
	const { values } = parseArgs(args, {
		listen: { type: 'string' },
		host: { type: 'boolean' },
		port: { type: 'string' },
	})
	const envFlag = ctx.envName
	const portFlag = values.port

	// Resolve port + host early so baseUrls (e.g. the Artifacts git remote) can be
	// built before the generation managers, which pass it into their worker threads.
	const earlyPort = parseInt(portFlag ?? process.env.PORT ?? '8787', 10)
	const earlyHost = values.host ? '0.0.0.0' : (values.listen ?? process.env.HOST ?? 'localhost')
	const artifactsHost = earlyHost === '0.0.0.0' ? 'localhost' : earlyHost
	const baseUrls = {
		artifacts: process.env.LOPATA_ARTIFACTS_BASE_URL ?? `http://${artifactsHost}:${earlyPort}/__artifacts/git`,
	}

	const baseDir = process.cwd()
	const watchers: { stop(): void }[] = []

	// Reap orphan containers left behind by previous lopata runs that crashed
	// or were `kill -9`'d before the exit handler fired. Silently does nothing
	// if docker isn't installed or nothing matches the label filter.
	reapOrphanContainers().then(count => {
		if (count > 0) console.log(`[lopata] Reaped ${count} orphan container(s) from previous run(s)`)
	}).catch(() => {})

	// Try to load lopata.config.ts for multi-worker mode
	const lopataConfig = await loadLopataConfig(baseDir)
	if (lopataConfig && ctx.configPath) {
		console.warn('[lopata] -c/--config is ignored: lopata.config.ts defines the workers')
	}

	let manager: GenerationManager
	let routeDispatcher: RouteDispatcher | undefined
	let registry: WorkerRegistry | undefined

	if (lopataConfig) {
		// ─── Multi-worker mode ─────────────────────────────────────────
		console.log('[lopata] Multi-worker mode (lopata.config.ts found)')
		setLopataConfig(lopataConfig)

		if (lopataConfig.isolation) {
			if (lopataConfig.isolation === 'dev' || lopataConfig.isolation === 'isolated') {
				console.warn(
					`[lopata] "isolation" is deprecated and has no effect — workers always run in their own Bun Worker thread. Remove it from lopata.config.ts.`,
				)
			} else {
				console.warn(`[lopata] Unknown isolation mode "${lopataConfig.isolation}" — has no effect`)
			}
		}
		// DOs always run in worker threads now — main thread can't host the user
		// classes since the worker entry imports user code in its own thread.
		// Each manager gets its OWN factory instance: the factory carries the
		// owning worker's module/config path (set via configure() on every
		// reload). A single shared instance would be clobbered by the
		// last-reloaded worker, so aux-worker DOs would spawn with the wrong
		// worker's module — see generation-manager._doReload().
		registry = new WorkerRegistry()

		// Load main worker config
		const mainConfig = await loadConfig(lopataConfig.main, envFlag)
		const mainBaseDir = path.dirname(lopataConfig.main)
		console.log(`[lopata] Main worker: ${mainConfig.name}${envFlag ? ` (env: ${envFlag})` : ''}`)
		setDashboardConfig(mainConfig)

		const mainManager = new GenerationManager(mainConfig, mainBaseDir, {
			workerName: mainConfig.name,
			workerRegistry: registry,
			isMain: true,
			cron: lopataConfig.cron,
			executorFactory: await makeExecutorFactory(),
			configPath: lopataConfig.main,
			browserConfig: lopataConfig.browser,
			baseUrls,
		})
		registry.register(mainConfig.name, mainManager, true)
		watchers.push(await startConnectListeners(mainManager))

		// Load auxiliary worker configs (also used for route setup)
		const auxConfigs = new Map<string, WranglerConfig>()
		for (const workerDef of lopataConfig.workers ?? []) {
			auxConfigs.set(workerDef.name, await loadConfig(workerDef.config, envFlag))
		}
		// Before any worker opens its Durable Objects
		moveAuxiliaryDurableObjectData(
			getDatabase(),
			getDataDir(),
			mainConfig,
			[...auxConfigs].map(([name, config]) => ({ name, config })),
		)

		for (const workerDef of lopataConfig.workers ?? []) {
			const auxConfig = auxConfigs.get(workerDef.name)
			if (!auxConfig) continue
			const auxBaseDir = path.dirname(workerDef.config)
			console.log(`[lopata] Auxiliary worker: ${workerDef.name} (${auxConfig.name})`)

			const auxManager = new GenerationManager(auxConfig, auxBaseDir, {
				workerName: workerDef.name,
				workerRegistry: registry,
				isMain: false,
				cron: lopataConfig.cron,
				executorFactory: await makeExecutorFactory(),
				configPath: workerDef.config,
				browserConfig: lopataConfig.browser,
				baseUrls,
			})
			registry.register(workerDef.name, auxManager)
			watchers.push(await startConnectListeners(auxManager))

			// Load aux worker first so main's service bindings can resolve
			try {
				const gen = await auxManager.reload()
				console.log(`[lopata] Auxiliary worker "${workerDef.name}" → generation ${gen.id}`)
			} catch (err) {
				console.error(`[lopata] Failed to load auxiliary worker "${workerDef.name}":`, err)
			}

			// Assets-only aux worker: no module graph to watch. Its files are read from disk
			// per request — `_headers` / `_redirects` re-parse when they change — so an edit
			// is picked up without a reload.
			if (!hasScript(auxConfig)) {
				console.log(`[lopata] "${workerDef.name}" is assets-only (${auxConfig.assets?.directory}) — served without a worker thread`)
				continue
			}

			// Import-graph watcher for the aux worker — follows its transitive
			// imports (matching single-worker mode), not just the entry's directory.
			// `watchExtra` remains the answer for non-import assets / shared dirs.
			const auxEntry = path.resolve(auxBaseDir, auxConfig.main)
			const auxWatcher: ImportGraphWatcher = new ImportGraphWatcher(auxEntry, auxBaseDir, () => {
				const onSettled = () => auxWatcher.rescan()
				auxManager.reload().then(async gen => {
					onSettled()
					console.log(`[lopata] Auxiliary worker "${workerDef.name}" reloaded → generation ${gen.id} (watching ${auxWatcher.size} files)`)
					// Re-read config and update routes in case routes changed
					if (routeDispatcher) {
						try {
							const freshConfig = await loadConfig(workerDef.config, envFlag)
							routeDispatcher.addRoutes(freshConfig, auxManager, workerDef.name, workerDef.hosts)
						} catch (err) {
							console.warn(`[lopata] Failed to re-read config for "${workerDef.name}" routes:`, err)
						}
					}
				}, err => {
					onSettled()
					console.error(`[lopata] Reload failed for "${workerDef.name}":`, err)
				})
			})
			auxWatcher.start()
			watchers.push(auxWatcher)
			console.log(`[lopata] Watching ${auxWatcher.size} imported files for changes (${workerDef.name})`)
		}

		// Load main worker after aux workers
		const firstGen = await mainManager.reload()
		console.log(`[lopata] Main worker → generation ${firstGen.id}`)

		// Warn if main worker has routes — they are ignored because main is the fallback
		if (mainConfig.routes && mainConfig.routes.length > 0) {
			console.warn(
				'[lopata] Warning: main worker has "routes" in config — these are ignored in multi-worker mode (main worker is the fallback for unmatched requests)',
			)
		}

		// Build route dispatcher (aux workers only — main is the fallback)
		routeDispatcher = new RouteDispatcher(mainManager)

		// Register main worker host patterns so they take priority over wildcard aux hosts
		if (lopataConfig.hosts?.length) {
			routeDispatcher.addHostWorker(mainManager, mainConfig.name, lopataConfig.hosts)
		}

		for (const workerDef of lopataConfig.workers ?? []) {
			const auxMgr = registry.getManager(workerDef.name)
			if (!auxMgr) continue
			const auxConfig = auxConfigs.get(workerDef.name)
			if (auxConfig) routeDispatcher.addRoutes(auxConfig, auxMgr, workerDef.name, workerDef.hosts)
			// Workers with hosts but no wrangler routes still need a catch-all entry
			if (workerDef.hosts && (!auxConfig?.routes || auxConfig.routes.length === 0)) {
				routeDispatcher.addHostWorker(auxMgr, workerDef.name, workerDef.hosts)
			}
		}
		if (routeDispatcher.hasRoutes()) {
			for (const r of routeDispatcher.getRegisteredRoutes()) {
				const hostInfo = r.hostPatterns ? ` (hosts: ${r.hostPatterns.join(', ')})` : ''
				console.log(`[lopata] Route: ${r.pattern} → ${r.workerName}${hostInfo}`)
			}
		}

		// Expose host routes to the dashboard API
		const hostRoutes: Array<{ pattern: string; workerName: string }> = []
		if (lopataConfig.hosts?.length) {
			for (const host of lopataConfig.hosts) {
				hostRoutes.push({ pattern: host, workerName: mainConfig.name })
			}
		}
		for (const workerDef of lopataConfig.workers ?? []) {
			if (!workerDef.hosts) continue
			for (const host of workerDef.hosts) {
				hostRoutes.push({ pattern: host, workerName: workerDef.name })
			}
		}
		if (hostRoutes.length > 0) {
			setHostRoutes(hostRoutes)
		}

		manager = mainManager
		setGenerationManager(manager)
		setWorkerRegistry(registry)
		setRouteDispatcher(routeDispatcher)

		// Import-graph watcher for the main worker (follows its transitive imports).
		const reloadMain = makeReloadCallback(mainManager, 'Main worker reloaded')
		if (hasScript(mainConfig)) {
			const mainEntry = path.resolve(mainBaseDir, mainConfig.main)
			const mainWatcher: ImportGraphWatcher = new ImportGraphWatcher(mainEntry, mainBaseDir, () => {
				mainManager.reload().then(gen => {
					mainWatcher.rescan()
					console.log(`[lopata] Main worker reloaded → generation ${gen.id} (watching ${mainWatcher.size} files)`)
				}, err => {
					mainWatcher.rescan()
					console.error('[lopata] Reload failed:', err)
				})
			})
			mainWatcher.start()
			watchers.push(mainWatcher)
			console.log(`[lopata] Watching ${mainWatcher.size} imported files for changes (main)`)
		} else {
			console.log(`[lopata] Main worker is assets-only (${mainConfig.assets?.directory}) — served without a worker thread`)
		}

		// Extra directories that should also trigger a main reload (e.g. shared
		// monorepo packages / non-import assets the static scan won't follow).
		for (const extraDir of lopataConfig.watchExtra ?? []) {
			const extraWatcher = new FileWatcher(extraDir, reloadMain)
			extraWatcher.start()
			watchers.push(extraWatcher)
			console.log(`[lopata] Watching ${extraDir} for changes (extra)`)
		}
	} else {
		// ─── Single-worker mode ────────────────────────────────────────
		// Like wrangler, `-c` picks the config file and its directory becomes the
		// worker's base: `main`, `assets.directory` and `.dev.vars` resolve against it.
		const configPath = ctx.configPath ?? findConfigPath(baseDir)
		const workerBaseDir = path.dirname(configPath)
		const config = await loadConfig(configPath, envFlag)
		console.log(`[lopata] Loaded config: ${config.name}${envFlag ? ` (env: ${envFlag})` : ''}`)
		setDashboardConfig(config)

		const executorFactory = await makeExecutorFactory()
		// Even in single-worker mode we need a registry so service bindings that
		// reference the worker by name (self-bindings) resolve to its own
		// thread executor instead of an empty `workerModule`.
		registry = new WorkerRegistry()
		manager = new GenerationManager(config, workerBaseDir, {
			workerName: config.name,
			workerRegistry: registry,
			isMain: true,
			executorFactory,
			configPath,
			baseUrls,
		})
		registry.register(config.name, manager, true)
		watchers.push(await startConnectListeners(manager))
		const firstGen = await manager.reload()
		console.log(`[lopata] Generation ${firstGen.id} loaded`)
		setGenerationManager(manager)
		setWorkerRegistry(registry)

		// File watcher — follow the worker's actual import graph, not just the
		// entry's directory. This catches edits to code imported from elsewhere in
		// the project (e.g. an entry at `workers/app.ts` importing `../app/**`),
		// which a dir-only watcher would miss. A reload re-imports the whole graph,
		// so after each one we rescan to pick up newly-added imports.
		//
		// An assets-only worker has no graph: its files are read from disk per
		// request, so edits are picked up with no reload at all.
		if (hasScript(config)) {
			const entry = path.resolve(workerBaseDir, config.main)
			const watcher = new ImportGraphWatcher(entry, workerBaseDir, () => {
				manager.reload().then(gen => {
					watcher.rescan()
					console.log(`[lopata] Reloaded → generation ${gen.id} (watching ${watcher.size} files)`)
				}, err => {
					// Rescan even on a FAILED reload: a newly-added import whose first
					// build failed (it referenced a file with a syntax error), or a
					// delete-then-recreate, must still enter the watch set — otherwise
					// fixing that file produces no event and the dev server stays broken
					// until an already-watched file is re-touched.
					watcher.rescan()
					console.error('[lopata] Reload failed:', err)
				})
			})
			watcher.start()
			watchers.push(watcher)
			console.log(`[lopata] Watching ${watcher.size} imported files for changes`)
		} else {
			console.log(`[lopata] Assets-only worker (${config.assets?.directory}) — served without a worker thread`)
		}
	}

	// Start server — one Bun.serve(), delegates to active generation
	const port = earlyPort
	const hostname = earlyHost
	// Containers may clone Artifacts repos through a configured host name.
	setAcceptedHosts({ patterns: [hostname, ...URL.canParse(baseUrls.artifacts) ? [new URL(baseUrls.artifacts).hostname] : []] })

	const server = Bun.serve({
		port,
		hostname,
		async fetch(request, server) {
			addCfProperty(request)

			const url = new URL(request.url)

			// Trace WebSocket stream (must be before API/dashboard catch-all for server.upgrade)
			if (url.pathname === '/__api/traces/ws') {
				const refused = checkApiAccess(request.headers)
				if (refused) return refused
				const upgraded = server.upgrade(request, { data: { type: 'trace-stream', _url: request.url } as any })
				if (!upgraded) return new Response('WebSocket upgrade failed', { status: 500 })
				return undefined as unknown as Response
			}

			// API routes (RPC, R2 upload/download)
			if (url.pathname.startsWith('/__api')) {
				return handleApiRequest(request)
			}

			// Dashboard routes (HTML, assets)
			if (url.pathname.startsWith('/__dashboard')) {
				return handleDashboardRequest(request)
			}

			const refused = checkEndpointAccess(url.pathname, request.headers)
			if (refused) return refused

			// Artifacts git HTTP backend (clone/fetch/push) — backed by `git http-backend`.
			if (url.pathname.startsWith('/__artifacts/git/')) {
				const resp = await handleArtifactsGitRequest(request, {
					db: getDatabase(),
					artifactsDir: path.join(getDataDir(), 'artifacts'),
				})
				if (resp) return resp
			}

			// S3-compatible proxy: /__s3/{bucket}/{key...} → R2 binding on active worker
			const s3Match = matchS3Path(url.pathname)
			if (s3Match) {
				const gen = resolveWorkerParam(url, registry, manager).active
				return handleS3ProxyRequest(request, s3Match, gen?.env)
			}

			// Queue pull consumer endpoints: POST /cdn-cgi/handler/queues/<name>/messages/pull and /ack
			const queuePullMatch = url.pathname.match(/^\/cdn-cgi\/handler\/queues\/([^/]+)\/messages\/(pull|ack)$/)
			if (queuePullMatch && request.method === 'POST') {
				const queueName = decodeURIComponent(queuePullMatch[1]!)
				const action = queuePullMatch[2]!
				const queueDb = getDatabase()
				const pullConsumer = new QueuePullConsumer(queueDb, queueName)

				try {
					const body = await request.json() as PullRequest | AckRequest
					if (action === 'pull') {
						const result = pullConsumer.pull(body as PullRequest)
						return Response.json(result)
					} else {
						const result = pullConsumer.ack(body as AckRequest)
						return Response.json(result)
					}
				} catch (err) {
					return Response.json({ error: String(err) }, { status: 400 })
				}
			}

			// Email handler: POST /cdn-cgi/handler/email?from=...&to=...&worker=<name>
			if (url.pathname === '/cdn-cgi/handler/email' && request.method === 'POST') {
				const targetManager = resolveWorkerParam(url, registry, manager)
				const gen = targetManager.active
				if (!gen) return new Response('No active generation', { status: 503 })
				const from = url.searchParams.get('from') ?? ''
				const to = url.searchParams.get('to') ?? ''
				const raw = await request.arrayBuffer()
				return gen.callEmail(new Uint8Array(raw), from, to)
			}

			// Manual trigger: GET /cdn-cgi/handler/scheduled?cron=<expression>&worker=<name>
			if (url.pathname === '/cdn-cgi/handler/scheduled') {
				const targetManager = resolveWorkerParam(url, registry, manager)
				const gen = targetManager.active
				if (!gen) return new Response('No active generation', { status: 503 })
				const cronExpr = url.searchParams.get('cron') ?? '* * * * *'
				return gen.callScheduled(cronExpr)
			}

			// Delegate to active generation (host + route dispatch in multi-worker mode)
			const reqHostname = extractHostname(request.headers.get('host') ?? '')
			const targetManager = routeDispatcher ? routeDispatcher.resolve(url.pathname, reqHostname) : manager
			const gen = targetManager.active
			if (!gen) {
				return new Response('No active generation', { status: 503 })
			}

			return (await gen.callFetch(request, server)) as Response
		},
		websocket: {
			open(ws) {
				const data = ws.data as unknown as Record<string, unknown>
				if (data.type === 'trace-stream') {
					// Trace streaming WebSocket
					const store = getTraceStore()

					let filter: { path?: string; status?: string; attributeFilters?: Array<{ key: string; value: string; type: 'include' | 'exclude' }> } = {}
					let buffer: TraceEvent[] = []
					const MAX_BUFFER = 1000

					// Track which traceIds pass/fail the filter so child spans don't leak
					const allowedTraces = new Set<string>()
					const excludedTraces = new Set<string>()

					function isRootSpanFiltered(span: { name: string; status: string; parentSpanId: string | null; attributes: Record<string, unknown> }): boolean {
						if (filter.status && filter.status !== 'all') {
							if (span.status !== 'unset' && span.status !== filter.status) return true
						}
						if (filter.path) {
							if (!matchGlob(span.name, filter.path)) return true
						}
						if (filter.attributeFilters && filter.attributeFilters.length > 0) {
							const attrs = span.attributes
							for (const af of filter.attributeFilters) {
								const val = attrs[af.key]
								const matches = val !== undefined && String(val).toLowerCase().includes(af.value.toLowerCase())
								if (af.type === 'include' && !matches) return true
								if (af.type === 'exclude' && matches) return true
							}
						}
						return false
					}

					const unsubscribe = store.subscribe((event) => {
						// Determine traceId for this event
						const traceId = event.type === 'span.event'
							? event.event.traceId
							: event.span.traceId

						// For root spans, evaluate filter and track decision
						if ((event.type === 'span.start' || event.type === 'span.end') && event.span.parentSpanId === null) {
							if (isRootSpanFiltered(event.span)) {
								excludedTraces.add(traceId)
								allowedTraces.delete(traceId)
								return
							}
							excludedTraces.delete(traceId)
							allowedTraces.add(traceId)
						} else {
							// Child span or event: check if its trace was already filtered
							if (excludedTraces.has(traceId)) return
							// If we haven't seen the root span yet, allow it through
						}

						if (buffer.length < MAX_BUFFER) {
							buffer.push(event)
						}
					})

					const interval = setInterval(() => {
						if (buffer.length > 0) {
							ws.send(JSON.stringify({ type: 'batch', events: buffer }))
							buffer = []
						}
					}, 500)

					// Send initial traces (after filter is available from query params)
					try {
						// Parse filter from initial connection URL if provided
						const reqUrl = new URL((data as any)._url ?? 'ws://localhost')
						const statusParam = reqUrl.searchParams.get('status')
						const pathParam = reqUrl.searchParams.get('path')
						if (statusParam) filter.status = statusParam
						if (pathParam) filter.path = pathParam
					} catch {}

					let sinceMs = 15 * 60 * 1000 // default 15 minutes
					const since = Date.now() - sinceMs
					const recent = store.getRecentTraces(since, 200, filter)
					ws.send(JSON.stringify({ type: 'initial', traces: recent })) // Store cleanup handles on ws.data
					;(data as any)._traceCleanup = { unsubscribe, interval }
					;(data as any)._setFilter = (f: typeof filter & { sinceMs?: number }) => {
						filter = f
						if (f.sinceMs !== undefined) sinceMs = f.sinceMs
						// Reset trace tracking when filter changes
						allowedTraces.clear()
						excludedTraces.clear()
						// Re-send filtered initial traces so the client replaces stale data
						const freshSince = sinceMs > 0 ? Date.now() - sinceMs : 0
						const freshTraces = store.getRecentTraces(freshSince, 200, filter)
						ws.send(JSON.stringify({ type: 'initial', traces: freshTraces }))
					}
					return
				}

				// CF WebSocket bridge
				const cfSocket = (data as { cfSocket: CFWebSocket }).cfSocket
				cfSocket._useRawBinaryDelivery()
				cfSocket.addEventListener('message', (ev: Event) => {
					const msgData = (ev as MessageEvent).data
					ws.send(msgData)
				})
				cfSocket.addEventListener('close', (ev: Event) => {
					const ce = ev as CloseEvent
					ws.close(ce.code, ce.reason)
				})
				// Accept the client side so events from server.send() are dispatched
				// (in CF production the runtime handles this; here we bridge manually)
				cfSocket.accept()
			},
			message(ws, message) {
				const data = ws.data as unknown as Record<string, unknown>
				if (data.type === 'trace-stream') {
					try {
						const msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message))
						if (msg.type === 'filter') {
							const setFilter = (data as any)._setFilter
							if (setFilter) setFilter({ path: msg.path, status: msg.status, attributeFilters: msg.attributeFilters, sinceMs: msg.sinceMs })
						}
					} catch {}
					return
				}

				const cfSocket = (data as { cfSocket: CFWebSocket }).cfSocket
				cfSocket._peer?.dispatchOrQueue({
					type: 'message',
					data: typeof message === 'string' ? message : copyWebSocketBytes(message),
				})
			},
			close(ws, code, reason) {
				const data = ws.data as unknown as Record<string, unknown>
				if (data.type === 'trace-stream') {
					const cleanup = (data as any)._traceCleanup
					if (cleanup) {
						cleanup.unsubscribe()
						clearInterval(cleanup.interval)
					}
					return
				}

				const cfSocket = (data as { cfSocket: CFWebSocket }).cfSocket
				if (cfSocket._peer && cfSocket._peer.readyState !== 3 /* CLOSED */) {
					cfSocket._peer.dispatchOrQueue({ type: 'close', code: code ?? 1000, reason: reason ?? '', wasClean: true })
					cfSocket._peer.readyState = 3
				}
				cfSocket.readyState = 3
			},
		},
	})

	console.log(`[lopata] Server running at http://${hostname}:${port}`)
	console.log(`[lopata] Dashboard: http://${hostname}:${port}/__dashboard`)

	warnIfReachable(hostname)

	// Graceful shutdown
	const shutdown = () => {
		console.log('\n[lopata] Shutting down…')
		for (const w of watchers) w.stop()
		server.stop()
		getTraceStore().close()
		process.exit(0)
	}

	process.on('SIGINT', shutdown)
	process.on('SIGTERM', shutdown)

	// Keep the process alive until signal
	await new Promise(() => {})
}

/** Resolve a ?worker= query param to the target GenerationManager, falling back to the main manager. */
function resolveWorkerParam(url: URL, registry: WorkerRegistry | undefined, fallback: GenerationManager): GenerationManager {
	const workerName = url.searchParams.get('worker')
	if (!workerName || !registry) return fallback
	const target = registry.getManager(workerName)
	if (!target) {
		console.warn(`[lopata] Unknown worker "${workerName}" in ?worker= param, using main worker`)
		return fallback
	}
	return target
}

async function makeExecutorFactory(): Promise<import('../bindings/do-executor').DOExecutorFactory> {
	const { WorkerExecutorFactory } = await import('../bindings/do-executor-worker')
	return new WorkerExecutorFactory()
}

function matchGlob(text: string, pattern: string): boolean {
	// Placeholder approach: protect ** before escaping special chars
	const regex = pattern
		.replace(/\*\*/g, '\0')
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\0/g, '.*')
		.replace(/\*/g, '[^/]*')
	return new RegExp(`^${regex}`).test(text)
}
