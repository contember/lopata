import { randomUUIDv7 } from 'bun'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import type { Plugin, ViteDevServer } from 'vite'
import { warnIfReachable } from '../api/access.ts'
import type { BrowserConfig } from '../bindings/browser.ts'
import { createScheduledController } from '../bindings/scheduled.ts'
import { type CFWebSocket, copyWebSocketBytes } from '../bindings/websocket-pair.ts'
import { MissingFetchHandlerError, WorkerDispatcher } from '../bindings/worker-dispatcher.ts'
import { legacyCompatibility, runWithCompatibility } from '../compatibility-context.ts'
import { resolveCompatibility } from '../compatibility.ts'
import { type EntrypointHandlerName, resolveEntrypointHandler } from '../entrypoint-handler.ts'
import { ExecutionContext as CacheContext, getActiveExecutionContext, runWithExecutionContext } from '../execution-context.ts'
import { FileWatcher } from '../file-watcher.ts'
import type { RoutableManager } from '../route-matcher.ts'
import { extractHostname, RouteDispatcher } from '../route-matcher.ts'
import type { SpanOptions } from '../tracing/span.ts'
import { serializeResponseHeaders } from '../worker-thread/serialize.ts'

interface AuxiliaryWorkerOption {
	configPath: string
	name?: string
	hosts?: string[]
}

interface DevServerPluginOptions {
	configPath?: string
	envName: string
	hosts?: string[]
	auxiliaryWorkers?: AuxiliaryWorkerOption[]
	browser?: BrowserConfig
}

/**
 * Main Vite dev server middleware plugin. Intercepts SSR requests and
 * dispatches them through the worker's fetch() handler with Lopata
 * bindings as the env object.
 *
 * Returns a callback from configureServer (post-middleware) so that
 * framework plugins (React Router, SolidStart, etc.) get first crack
 * at requests. Lopata acts as the fallback.
 *
 * Also sets up:
 * - Request-level tracing (startSpan around fetch)
 * - Dashboard routes (/__dashboard)
 * - WebSocket trace streaming (/__api/traces/ws)
 * - Error page rendering with trace context
 *
 * The plugin is externalized by Vite's config bundler (it's in node_modules
 * via link:), so dynamic imports here run through Bun's native loader.
 */
export function devServerPlugin(options: DevServerPluginOptions): Plugin {
	let compatibility = legacyCompatibility
	let server: ViteDevServer
	let config: any
	let env: Record<string, unknown>
	let registry: any
	let workerRegistry: any

	// Lazy-loaded runtime functions
	let wireClassRefs: Function
	let setGlobalEnv: Function
	let publishLoopbackExports: (workerModule: Record<string, unknown>) => void
	let ExecutionContext: typeof CacheContext

	// Tracing functions (lazy-loaded)
	let startSpan: typeof import('../tracing/span.ts').startSpan
	let setSpanAttribute: Function
	let persistError: Function
	let getActiveContext: Function
	let renderErrorPage: Function
	let handleDashboardRequest: Function
	let handleApiRequest: Function
	let checkApiAccess: typeof import('../api/index.ts').checkApiAccess
	let checkEndpointAccess: typeof import('../api/index.ts').checkEndpointAccess
	let getTraceStore: Function
	let handleS3ProxyRequest: typeof import('../s3/proxy.ts').handleS3ProxyRequest
	let matchS3Path: typeof import('../s3/proxy.ts').matchS3Path
	let ForwardableEmailMessage: typeof import('../bindings/email.ts').ForwardableEmailMessage
	let getDatabase: typeof import('../db.ts').getDatabase

	// Route dispatcher for multi-worker route-based dispatching
	let routeDispatcher: RouteDispatcher | undefined

	// Sentinel for "this worker has no fetch() at all" — distinct from any Response, so the
	// fall-through to Vite's own middleware can be decided after the span has closed.
	const NO_FETCH_HANDLER = Symbol('no-fetch-handler')

	// Track current module to detect when Vite HMR invalidates it
	let currentModule: Record<string, unknown> | null = null
	let workerDispatcher: WorkerDispatcher | undefined
	// Serializes module reload — prevents concurrent wireClassRefs calls
	let reloadLock: Promise<void> | null = null
	// Generation counter — increments on each module reload for tracing
	let currentGenerationId = 0
	// Track generation records for dashboard visibility
	const viteGenerations = new Map<number, { id: number; createdAt: number; state: 'active' | 'stopped' }>()
	const genActiveRequests = new Map<number, number>()

	/**
	 * Import the worker module through Vite's SSR runner and re-wire
	 * class refs when the module identity changes (HMR invalidation).
	 * Serialized via reloadLock to prevent concurrent wireClassRefs calls.
	 */
	async function ensureWorkerModule(): Promise<Record<string, unknown>> {
		return runWithCompatibility(compatibility, loadWorkerModule)
	}

	async function loadWorkerModule(): Promise<Record<string, unknown>> {
		const ssrEnv = server.environments[options.envName]
		if (!ssrEnv || !('runner' in ssrEnv)) {
			throw new Error(`SSR environment "${options.envName}" not found or has no runner`)
		}

		const entrypoint = resolve(server.config.root, config.main)

		// Wait for any in-progress reload before importing
		if (reloadLock) await reloadLock

		const workerModule = await (ssrEnv as any).runner.import(entrypoint) as Record<string, unknown>

		// Re-wire class refs when module changes (HMR invalidation)
		if (workerModule !== currentModule) {
			if (reloadLock) {
				// Another request started reloading while we were importing — wait for it
				await reloadLock
			} else {
				let resolveReload!: () => void
				reloadLock = new Promise(r => {
					resolveReload = r
				})
				const previousModule = currentModule
				const previousGenId = currentGenerationId
				try {
					currentModule = workerModule
					// Track generation lifecycle
					if (viteGenerations.has(previousGenId)) {
						viteGenerations.get(previousGenId)!.state = 'stopped'
					}
					currentGenerationId++
					viteGenerations.set(currentGenerationId, { id: currentGenerationId, createdAt: Date.now(), state: 'active' })
					wireClassRefs(registry, workerModule, env, workerRegistry, currentGenerationId, compatibility)
					workerDispatcher = new WorkerDispatcher(
						workerModule,
						env,
						props => new CacheContext(props),
						compatibility,
					)
					setGlobalEnv(env)
					publishLoopbackExports(workerModule)
					console.log(`[lopata:vite] Worker module (re)loaded, classes wired (generation ${currentGenerationId})`)
					// Schedule cleanup of old generation after successful reload
					if (viteGenerations.has(previousGenId)) {
						setTimeout(() => viteGenerations.delete(previousGenId), 60_000)
					}
				} catch (err) {
					// Revert generation tracking
					viteGenerations.delete(currentGenerationId)
					currentGenerationId = previousGenId
					if (viteGenerations.has(previousGenId)) {
						viteGenerations.get(previousGenId)!.state = 'active'
					}
					if (previousModule) {
						// Serve old module while Vite module graph settles (e.g. DO class not yet re-exported)
						currentModule = previousModule
						console.warn('[lopata:vite] Module reload failed, serving previous version:', err instanceof Error ? err.message : err)
					} else {
						// First load — no fallback
						currentModule = null
						throw err
					}
				} finally {
					reloadLock = null
					resolveReload()
				}
			}
		}

		return currentModule ?? workerModule
	}

	/**
	 * Resolve a named handler off the worker's default export, honoring both entrypoint
	 * shapes. Shared with the CLI worker thread and the test harness — see
	 * src/entrypoint-handler.ts for why a class entrypoint has to be constructed first.
	 */
	function resolveWorkerHandler(
		activeModule: Record<string, unknown>,
		name: EntrypointHandlerName,
		ctx: unknown,
	): ((...args: unknown[]) => unknown) | null {
		return resolveEntrypointHandler(activeModule.default, name, ctx, env)
	}

	/**
	 * Dispatch a request through the worker's fetch() handler with tracing
	 * and generation tracking. Throws on HMR race conditions so the caller
	 * can retry.
	 */
	async function handleWorkerFetch(req: IncomingMessage, res: ServerResponse, next: Function): Promise<void> {
		await ensureWorkerModule()
		const request = nodeReqToRequest(req)
		const callerStack = new Error()
		const ctx = new ExecutionContext()
		const response = await runWorkerSpan({
			name: `${request.method} ${new URL(request.url).pathname}`,
			kind: 'server',
			attributes: { 'http.method': request.method, 'http.url': request.url, 'lopata.generation_id': currentGenerationId },
		}, () =>
			runWithExecutionContext(ctx, async (): Promise<Response | typeof NO_FETCH_HANDLER> => {
				try {
					// Resolved in here rather than up front because a class entrypoint is
					// constructed at this point, and a throwing constructor deserves the same
					// error page and persisted error as a throwing fetch().
					if (!workerDispatcher) throw new Error('Worker dispatcher is not initialized')
					const resp = await workerDispatcher.fetch(request, 'default', undefined, ctx)
					setSpanAttribute('http.status_code', resp.status)

					// Intercept React Router error boundary responses with lopata error page
					const routeError = (globalThis as any).__lopata_routeError
					delete (globalThis as any).__lopata_routeError
					if (routeError) {
						if (resp.body) ctx.waitUntil(resp.body.cancel(routeError))
						if (routeError instanceof Error) {
							stitchAsyncStack(routeError, callerStack)
						}
						console.error('[lopata:vite] Route error:\n' + (routeError instanceof Error ? routeError.stack : String(routeError)))
						return (renderErrorPage as Function)(routeError, request, env, config)
					}

					return resp
				} catch (err) {
					if (err instanceof MissingFetchHandlerError && err.entrypoint === 'default') return NO_FETCH_HANDLER
					if (isHmrRaceError(err)) {
						currentModule = null
						throw err
					}
					if (err instanceof Error) {
						stitchAsyncStack(err, callerStack)
					}
					console.error('[lopata:vite] Request error:\n' + (err instanceof Error ? err.stack : String(err)))
					return (renderErrorPage as Function)(err, request, env, config)
				} finally {
					ctx._awaitAll().catch(() => {})
				}
			}))
		if (response === NO_FETCH_HANDLER) {
			console.error('[lopata:vite] Worker module default export has no fetch() method')
			next()
			return
		}
		writeResponse(response, res).catch(() => {})
	}

	/** Run a worker event inside a server span, counting it as active work of the current generation. */
	async function runWorkerSpan<T>(options: SpanOptions, callback: () => Promise<T>): Promise<T> {
		const genId = currentGenerationId
		genActiveRequests.set(genId, (genActiveRequests.get(genId) ?? 0) + 1)
		try {
			return await runWithCompatibility(compatibility, () => startSpan(options, callback))
		} finally {
			const count = genActiveRequests.get(genId) ?? 1
			if (count <= 1) genActiveRequests.delete(genId)
			else genActiveRequests.set(genId, count - 1)
		}
	}

	async function runWorkerEvent(options: SpanOptions, callback: (ctx: CacheContext) => Promise<Response>): Promise<Response> {
		return runWorkerSpan(options, async () => {
			const ctx = new ExecutionContext()
			workerDispatcher?.attachContext(ctx)
			try {
				return await runWithExecutionContext(ctx, () => callback(ctx))
			} finally {
				ctx._awaitAll().catch(() => {})
			}
		})
	}

	/**
	 * Dispatch a cron tick through the worker's scheduled() handler.
	 *
	 * The dashboard's manual trigger reaches this via `active.callScheduled()` on the
	 * generation adapter below. Under the CLI that adapter is a real `Generation`, which
	 * hands the cron to its worker thread; in Vite mode the worker lives in this process
	 * behind the SSR runner, so mirror `handleWorkerFetch` instead — same module, env,
	 * ExecutionContext and tracing, with a ScheduledController in place of a Request.
	 */
	async function handleWorkerScheduled(cronExpr: string): Promise<Response> {
		const activeModule = await ensureWorkerModule()
		const genId = currentGenerationId

		const controller = createScheduledController(cronExpr, Date.now())

		return await runWorkerEvent({
			name: 'scheduled',
			kind: 'server',
			attributes: { cron: cronExpr, 'lopata.generation_id': genId },
		}, async ctx => {
			// Resolved inside the span: constructing a class entrypoint runs user code,
			// which belongs in the trace and in persistError like the handler body itself.
			const handler = resolveWorkerHandler(activeModule, 'scheduled', ctx)
			if (!handler) {
				return new Response('No scheduled handler defined', { status: 404 })
			}
			try {
				await handler(controller, env, ctx)
				// waitUntil work outlives the trigger, as it does on a real cron tick — the
				// dev server stays up, so let it settle instead of blocking the response.
				return new Response(`Scheduled handler executed (cron: ${cronExpr})`, { status: 200 })
			} catch (err) {
				console.error('[lopata:vite] scheduled handler error:\n' + (err instanceof Error ? err.stack : String(err)))
				persistError(err, 'scheduled', config.name)
				throw err
			}
		})
	}

	/**
	 * Deliver a message through the worker's email() handler.
	 *
	 * Same story as `handleWorkerScheduled`: the dashboard reaches this via
	 * `active.callEmail()`. Mirrors `Generation.callEmail` — the row lands in
	 * `email_messages` before the handler runs, because `setReject()` / `forward()` on the
	 * message look themselves up there by id.
	 */
	async function handleWorkerEmail(rawBytes: Uint8Array, from: string, to: string): Promise<Response> {
		const activeModule = await ensureWorkerModule()
		const genId = currentGenerationId

		return await runWorkerEvent({
			name: 'email',
			kind: 'server',
			attributes: { 'email.from': from, 'email.to': to, 'lopata.generation_id': genId },
		}, async ctx => {
			// Persist before dispatch, as Generation.callEmail does: a message the worker
			// has no handler for still belongs in the dashboard's list, and setReject() /
			// forward() resolve themselves from this row by id.
			const db = getDatabase()
			const messageId = randomUUIDv7()
			db.run(
				"INSERT INTO email_messages (id, binding, from_addr, to_addr, raw, raw_size, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'received', ?)",
				[messageId, '_incoming', from, to, rawBytes, rawBytes.byteLength, Date.now()],
			)
			const handler = resolveWorkerHandler(activeModule, 'email', ctx)
			if (!handler) {
				return new Response('No email handler defined', { status: 404 })
			}
			try {
				await handler(new ForwardableEmailMessage(db, messageId, from, to, rawBytes), env, ctx)
				return new Response(`Email handled (from: ${from}, to: ${to})`, { status: 200 })
			} catch (err) {
				console.error('[lopata:vite] email handler error:\n' + (err instanceof Error ? err.stack : String(err)))
				persistError(err, 'email', config.name)
				throw err
			}
		})
	}

	/**
	 * Resolve a `?worker=` param on the /cdn-cgi trigger routes.
	 *
	 * Mirrors `resolveWorkerParam` in src/cli/dev.ts: an unknown name — including every
	 * name in a single-worker setup, where there is no auxiliary registry at all — warns
	 * and falls back to the main worker rather than failing the request.
	 */
	function resolveTriggerTarget(params: URLSearchParams): { gen: any } | { inactive: string } | null {
		const name = params.get('worker')
		if (!name || name === config.name) return null
		const manager = workerRegistry?.getManager(name)
		if (!manager) {
			console.warn(`[lopata:vite] Unknown worker "${name}" in ?worker= param, using main worker`)
			return null
		}
		const gen = manager.active
		return gen ? { gen } : { inactive: name }
	}

	/**
	 * Resolve an auxiliary worker for the given request.
	 * Returns null if the request should be handled by the main worker.
	 */
	function resolveAuxWorker(req: IncomingMessage, url: string): { manager: RoutableManager; workerName: string } | null {
		if (!routeDispatcher) return null
		const parsedUrl = new URL(url, 'http://localhost')
		const hostname = extractHostname(nodeHeaders(req).get('host') ?? '')
		const targetManager = routeDispatcher.resolve(parsedUrl.pathname, hostname)
		if (!routeDispatcher.isFallback(targetManager)) {
			return { manager: targetManager, workerName: (targetManager as any).config?.name ?? 'aux' }
		}
		return null
	}

	return {
		name: 'lopata:dev-server',

		transform(code, id) {
			if (!config) return
			if (this.environment?.name !== options.envName) return
			const entrypoint = resolve(server.config.root, config.main)
			if (id !== entrypoint) return
			return code + '\nif (import.meta.hot) { import.meta.hot.accept() }\n'
		},

		async configureServer(viteServer: ViteDevServer) {
			server = viteServer
			const projectRoot = server.config.root

			// Deeper stacks in dev mode
			Error.stackTraceLimit = 50

			// Prevent unhandled rejections from worker code from crashing the dev server
			process.on('unhandledRejection', (reason) => {
				console.error('[lopata] Unhandled promise rejection:', reason)
			})

			// Lazy import runtime modules — runs through Bun's native loader
			const configMod = await import('../config.ts')
			const envMod = await import('../env.ts')
			const ecMod = await import('../execution-context.ts')
			const spanMod = await import('../tracing/span.ts')
			const ctxMod = await import('../tracing/context.ts')
			const errorPageMod = await import('../error-page-render.ts')
			const dashboardMod = await import('../dashboard-serve.ts')
			const apiMod = await import('../api/index.ts')
			const traceMod = await import('../tracing/store.ts')
			const s3Mod = await import('../s3/proxy.ts')
			const emailMod = await import('../bindings/email.ts')
			const dbMod = await import('../db.ts')
			const workerExportsMod = await import('../worker-exports.ts')
			const loopbackExportsMod = await import('../bindings/loopback-exports.ts')

			wireClassRefs = envMod.wireClassRefs
			setGlobalEnv = envMod.setGlobalEnv
			publishLoopbackExports = (workerModule) => {
				workerExportsMod.setGlobalExports(
					loopbackExportsMod.buildLoopbackExports(workerModule, env, loopbackExportsMod.durableObjectNamespaceBindings(config)),
				)
			}
			// The modules-plugin `exports` proxy reads this, bridging the Vite SSR runner ↔ native module graphs.
			Reflect.set(globalThis, '__lopata_exports', workerExportsMod.globalExports)
			ExecutionContext = ecMod.ExecutionContext
			startSpan = spanMod.startSpan
			setSpanAttribute = spanMod.setSpanAttribute
			persistError = spanMod.persistError
			getActiveContext = ctxMod.getActiveContext
			renderErrorPage = errorPageMod.renderErrorPage
			handleDashboardRequest = dashboardMod.handleDashboardRequest
			handleApiRequest = apiMod.handleApiRequest
			checkApiAccess = apiMod.checkApiAccess
			checkEndpointAccess = apiMod.checkEndpointAccess
			getTraceStore = traceMod.getTraceStore
			handleS3ProxyRequest = s3Mod.handleS3ProxyRequest
			matchS3Path = s3Mod.matchS3Path
			ForwardableEmailMessage = emailMod.ForwardableEmailMessage
			getDatabase = dbMod.getDatabase
			globalThis.__lopata_tracing = spanMod.tracing
			globalThis.__lopata_waitUntil = promise => {
				getActiveExecutionContext()?.waitUntil(promise)
			}

			// 1. Load wrangler config
			const loadedConfig = options.configPath
				? await configMod.loadConfig(resolve(projectRoot, options.configPath))
				: await configMod.autoLoadConfig(projectRoot)
			config = loadedConfig
			compatibility = resolveCompatibility({ date: loadedConfig.compatibility_date, flags: loadedConfig.compatibility_flags })
			console.log(`[lopata:vite] Loaded config: ${config.name}`)

			// The Vite plugin drives a worker built by Vite, so the main worker must have
			// an entry module. `loadConfig` accepts an assets-only config (valid on its own
			// via the CLI), but here there would be nothing for the SSR runner to import —
			// fail with the reason instead of an `ERR_INVALID_ARG_TYPE` from `resolve()`.
			if (!configMod.hasScript(config)) {
				throw new Error(
					`[lopata:vite] "${config.name}" has no "main" — an assets-only worker has no module for Vite to build. `
						+ `Serve it with the lopata CLI (or as an auxiliary worker in lopata.config.ts) instead.`,
				)
			}

			// Auxiliary worker configs, one per definition. Loaded before the main worker's env applies its migrations, so
			// Durable Object data an earlier version stored for an auxiliary worker moves first, as in `lopata dev`.
			const auxConfigs = new Map<AuxiliaryWorkerOption, { config: any; name: string }>()
			for (const workerDef of options.auxiliaryWorkers ?? []) {
				const auxConfig = await configMod.loadConfig(resolve(projectRoot, workerDef.configPath))
				auxConfigs.set(workerDef, { config: auxConfig, name: workerDef.name ?? auxConfig.name })
			}
			if (auxConfigs.size > 0) {
				const { moveAuxiliaryDurableObjectData } = await import('../bindings/do-storage-key.ts')
				moveAuxiliaryDurableObjectData(dbMod.getDatabase(), dbMod.getDataDir(), config, [...auxConfigs.values()])
			}

			// 2. Build env with bindings
			const built = envMod.buildEnv(config, projectRoot, undefined, options.browser)
			env = built.env
			registry = built.registry

			// Set globalEnv immediately so that top-level module code
			// (e.g. `import { env } from "cloudflare:workers"`) sees bindings
			// before the first request triggers worker module import.
			// Also set globalThis.__lopata_env — the modules-plugin env proxy
			// reads from this, bridging the Vite SSR runner ↔ native module graphs.
			setGlobalEnv(env)
			;(globalThis as any).__lopata_env = env
			;(globalThis as any).__lopata_startSpan = startSpan
			;(globalThis as any).__lopata_setSpanStatus = spanMod.setSpanStatus

			// Propagate string vars/secrets to process.env so libraries
			// that read process.env (e.g. better-auth, Sentry) see them.
			for (const [key, value] of Object.entries(env)) {
				if (typeof value === 'string') {
					process.env[key] = value
				}
			}

			// 3. Set up API context
			apiMod.setDashboardConfig(config)
			const { allowedHosts, host } = server.config.server
			apiMod.setAcceptedHosts({
				any: allowedHosts === true,
				patterns: [...options.hosts ?? [], ...(allowedHosts === true ? [] : allowedHosts ?? []).flatMap(viteHostPatterns)],
			})
			if (host) warnIfReachable(host === true ? '0.0.0.0' : host)

			// 3b. Create generation tracking adapter for dashboard
			const mainAdapter: import('../route-matcher.ts').RoutableManager & Record<string, unknown> = {
				config,
				gracePeriodMs: 0,
				// The Vite generation exists as soon as env and the registry are built; the
				// worker module itself is imported lazily, on first use. Gating this on
				// `currentModule` would report "No active generation" until something loaded
				// the app — precisely the state the dashboard's Trigger buttons are for — so
				// expose the generation right away and let `workerModule` stay null until the
				// import lands. `handleWorkerScheduled` awaits `ensureWorkerModule()` itself.
				get active() {
					return {
						get workerModule() {
							return currentModule
						},
						env,
						registry,
						callFetch(_request: Request, _server: unknown) {
							throw new Error('Main worker in Vite mode should be dispatched via handleWorkerFetch, not callFetch')
						},
						callScheduled(cronExpr: string) {
							return handleWorkerScheduled(cronExpr)
						},
						callEmail(rawBytes: Uint8Array, from: string, to: string) {
							return handleWorkerEmail(rawBytes, from, to)
						},
					}
				},
				list() {
					return Array.from(viteGenerations.values()).map(g => ({
						id: g.id,
						state: g.state,
						createdAt: g.createdAt,
						activeRequests: genActiveRequests.get(g.id) ?? 0,
						workerName: config.name,
						durableObjects: g.state === 'active'
							? registry.durableObjects.map((entry: any) => {
								const executors = entry.namespace._listActiveExecutors()
								return {
									namespace: entry.className,
									activeInstances: executors.length,
									totalWebSockets: executors.reduce((sum: number, e: any) => sum + e.wsCount, 0),
								}
							})
							: undefined,
					}))
				},
				get(id: number) {
					const record = viteGenerations.get(id)
					if (!record) return null
					return {
						getInfo() {
							return {
								id: record.id,
								state: record.state,
								createdAt: record.createdAt,
								activeRequests: genActiveRequests.get(record.id) ?? 0,
								workerName: config.name,
							}
						},
						registry,
					}
				},
				reload() {
					return Promise.reject(new Error('Main worker uses Vite HMR — save a file to trigger reload'))
				},
				// The module loads on its first request. An auxiliary worker calling a Durable
				// Object class it hosts (script_name) may come first, so it loads the module here.
				async whenLoaded() {
					await ensureWorkerModule()
				},
				stop(id: number) {
					const record = viteGenerations.get(id)
					if (record) {
						record.state = 'stopped'
						setTimeout(() => viteGenerations.delete(id), 60_000)
					}
				},
				setGracePeriod() {},
			}
			apiMod.setGenerationManager(mainAdapter as any) // Dashboard adapter, not RoutableManager

			// 4. Set up auxiliary workers (if configured)
			if (options.auxiliaryWorkers && options.auxiliaryWorkers.length > 0) {
				await import('../plugin.ts')

				const { WorkerRegistry } = await import('../worker-registry.ts')
				const { GenerationManager } = await import('../generation-manager.ts')
				const { WorkerExecutorFactory } = await import('../bindings/do-executor-worker.ts')

				workerRegistry = new WorkerRegistry()
				workerRegistry.register(config.name, mainAdapter as any, true) // Dashboard adapter

				for (const workerDef of options.auxiliaryWorkers) {
					const auxConfigPath = resolve(projectRoot, workerDef.configPath)
					const auxBaseDir = dirname(auxConfigPath)
					const auxEntry = auxConfigs.get(workerDef)
					if (!auxEntry) continue
					const { config: auxConfig, name: workerName } = auxEntry
					console.log(`[lopata:vite] Auxiliary worker: ${workerName}`)

					// Aux workers run in their own Bun Worker thread (GenerationManager's
					// universal model) loaded via native Bun import — NOT through Vite's
					// SSR/transform pipeline like the main worker. See `auxiliaryWorkers`
					// in index.ts: author them as plain Bun-resolvable modules.
					// Each aux worker gets its own DO executor factory: it carries that worker's
					// module and config, which its Durable Object threads import.
					const auxManager = new GenerationManager(auxConfig, auxBaseDir, {
						workerName,
						workerRegistry,
						isMain: false,
						executorFactory: new WorkerExecutorFactory(),
						configPath: auxConfigPath,
						browserConfig: options.browser,
					})
					workerRegistry.register(workerName, auxManager)

					try {
						const gen = await auxManager.reload()
						console.log(`[lopata:vite] Auxiliary worker "${workerName}" loaded (gen ${gen.id})`)
					} catch (err) {
						console.error(`[lopata:vite] Failed to load auxiliary worker "${workerName}":`, err)
					}

					// File watcher for aux worker reload. An assets-only aux worker has no
					// module to watch — its files are read from disk per request.
					if (!configMod.hasScript(auxConfig)) {
						console.log(`[lopata:vite] Auxiliary worker "${workerName}" is assets-only — no watcher`)
						continue
					}
					const auxSrcDir = dirname(resolve(auxBaseDir, auxConfig.main))
					const auxWatcher = new FileWatcher(auxSrcDir, () => {
						auxManager.reload().then(async gen => {
							console.log(`[lopata:vite] Auxiliary worker "${workerName}" reloaded → generation ${gen.id}`)
							// Re-read config and update routes in case routes changed
							if (routeDispatcher) {
								try {
									const freshConfig = await configMod.loadConfig(auxConfigPath)
									routeDispatcher.addRoutes(freshConfig, auxManager, workerName, workerDef.hosts)
								} catch (err) {
									console.warn(`[lopata:vite] Failed to re-read config for "${workerName}" routes:`, err)
								}
							}
						}).catch(err => {
							console.error(`[lopata:vite] Reload failed for "${workerName}":`, err)
						})
					})
					auxWatcher.start()
					console.log(`[lopata:vite] Watching ${auxSrcDir} for changes (${workerName})`)
				}

				apiMod.setWorkerRegistry(workerRegistry)

				// Warn if main worker has routes — they are ignored because main is the fallback
				if (config.routes && config.routes.length > 0) {
					console.warn(
						'[lopata:vite] Warning: main worker has "routes" in config — these are ignored (main worker is the fallback for unmatched requests)',
					)
				}

				// Build route dispatcher (aux workers only — main is the fallback)
				routeDispatcher = new RouteDispatcher(mainAdapter)

				// Register main worker host patterns so they take priority over wildcard aux hosts
				if (options.hosts?.length) {
					routeDispatcher.addHostWorker(mainAdapter, config.name, options.hosts)
				}

				for (const workerDef of options.auxiliaryWorkers) {
					const cached = auxConfigs.get(workerDef)
					if (!cached) continue
					const auxMgr = workerRegistry.getManager(cached.name)
					if (!auxMgr) continue
					routeDispatcher.addRoutes(cached.config, auxMgr, cached.name, workerDef.hosts)
					// Workers with hosts but no wrangler routes still need a catch-all entry
					if (workerDef.hosts && (!cached.config.routes || cached.config.routes.length === 0)) {
						routeDispatcher.addHostWorker(auxMgr, cached.name, workerDef.hosts)
					}
				}
				if (routeDispatcher.hasRoutes()) {
					for (const r of routeDispatcher.getRegisteredRoutes()) {
						const hostInfo = r.hostPatterns ? ` (hosts: ${r.hostPatterns.join(', ')})` : ''
						console.log(`[lopata:vite] Route: ${r.pattern} → ${r.workerName}${hostInfo}`)
					}
				}
				apiMod.setRouteDispatcher(routeDispatcher)

				// Expose host routes to the dashboard API
				const hostRoutes: Array<{ pattern: string; workerName: string }> = []
				if (options.hosts?.length) {
					for (const host of options.hosts) {
						hostRoutes.push({ pattern: host, workerName: config.name })
					}
				}
				for (const workerDef of options.auxiliaryWorkers) {
					if (!workerDef.hosts) continue
					const cached = auxConfigs.get(workerDef)
					if (!cached) continue
					for (const host of workerDef.hosts) {
						hostRoutes.push({ pattern: host, workerName: cached.name })
					}
				}
				if (hostRoutes.length > 0) {
					apiMod.setHostRoutes(hostRoutes)
				}
			}

			// 5. Set up WebSocket trace streaming on httpServer
			setupTraceWebSocket(server)

			// 6. Return middleware callback (post-middleware — runs after framework plugins)
			return () => {
				server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: Function) => {
					const url = req.url
					if (!url) return next()

					// Skip Vite internal paths
					if (url.startsWith('/@') || url.startsWith('/__vite') || url.startsWith('/node_modules/')) {
						return next()
					}

					// API routes (RPC, R2 upload/download)
					if (url.startsWith('/__api')) {
						// WebSocket upgrades are handled separately via httpServer upgrade event
						if (url.startsWith('/__api/traces/ws')) return next()
						try {
							const request = nodeReqToRequest(req)
							const response = await (handleApiRequest as (r: Request) => Response | Promise<Response>)(request)
							await writeResponse(response, res)
						} catch (err) {
							console.error('[lopata:vite] API error:', err)
							if (!res.headersSent) {
								res.writeHead(500, { 'content-type': 'text/plain' })
								res.end(String(err))
							}
						}
						return
					}

					// Dashboard routes (HTML, assets)
					if (url.startsWith('/__dashboard')) {
						try {
							const request = nodeReqToRequest(req)
							const response = await (handleDashboardRequest as (r: Request) => Response | Promise<Response>)(request)
							await writeResponse(response, res)
						} catch (err) {
							console.error('[lopata:vite] Dashboard error:', err)
							if (!res.headersSent) {
								res.writeHead(500, { 'content-type': 'text/plain' })
								res.end(String(err))
							}
						}
						return
					}

					const refused = checkEndpointAccess(url.split('?')[0] ?? url, nodeHeaders(req))
					if (refused) {
						await writeResponse(refused, res)
						return
					}

					// Manual cron trigger: GET /cdn-cgi/handler/scheduled?cron=<expression>&worker=<name>
					// Same URL shape `bunx lopata dev` exposes (see src/cli/dev.ts), so scripted
					// triggers work identically under Vite.
					if ((url.split('?')[0] ?? url) === '/cdn-cgi/handler/scheduled') {
						try {
							const params = new URL(url, 'http://localhost').searchParams
							const cronExpr = params.get('cron') ?? '* * * * *'
							const target = resolveTriggerTarget(params)
							if (target && 'inactive' in target) {
								res.writeHead(503, { 'content-type': 'text/plain' })
								res.end(`Worker "${target.inactive}" has no active generation`)
								return
							}
							const response = target ? await target.gen.callScheduled(cronExpr) : await handleWorkerScheduled(cronExpr)
							await writeResponse(response, res)
						} catch (err) {
							console.error('[lopata:vite] Scheduled trigger error:', err)
							if (!res.headersSent) {
								res.writeHead(500, { 'content-type': 'text/plain' })
								res.end(String(err))
							}
						}
						return
					}

					// Manual email delivery: POST /cdn-cgi/handler/email?from=…&to=…&worker=<name>
					if ((url.split('?')[0] ?? url) === '/cdn-cgi/handler/email' && req.method === 'POST') {
						try {
							const params = new URL(url, 'http://localhost').searchParams
							const from = params.get('from') ?? ''
							const to = params.get('to') ?? ''
							const raw = new Uint8Array(await nodeReqToRequest(req).arrayBuffer())
							const target = resolveTriggerTarget(params)
							if (target && 'inactive' in target) {
								res.writeHead(503, { 'content-type': 'text/plain' })
								res.end(`Worker "${target.inactive}" has no active generation`)
								return
							}
							const response = target ? await target.gen.callEmail(raw, from, to) : await handleWorkerEmail(raw, from, to)
							await writeResponse(response, res)
						} catch (err) {
							console.error('[lopata:vite] Email trigger error:', err)
							if (!res.headersSent) {
								res.writeHead(500, { 'content-type': 'text/plain' })
								res.end(String(err))
							}
						}
						return
					}

					// S3-compatible proxy: /__s3/{bucket}/{key...} → R2 binding on the main worker env.
					// Routes straight through to lopata's S3 handler without going through the
					// worker's fetch(), so sandbox uploaders etc. can hit R2 bindings directly
					// with the same URL shape that `bunx lopata dev` exposes.
					{
						const pathOnly = url.split('?')[0] ?? url
						const s3Match = matchS3Path(pathOnly)
						if (s3Match) {
							try {
								const response = await handleS3ProxyRequest(nodeReqToRequest(req), s3Match, env)
								await writeResponse(response, res)
							} catch (err) {
								console.error('[lopata:vite] S3 proxy error:', err)
								if (!res.headersSent) {
									res.writeHead(500, { 'content-type': 'text/plain' })
									res.end(String(err))
								}
							}
							return
						}
					}

					// Aux worker dispatch: host-based first, then route-based
					{
						const resolved = resolveAuxWorker(req, url)
						if (resolved) {
							const gen = resolved.manager.active
							if (!gen) {
								if (!res.headersSent) {
									res.writeHead(503, { 'content-type': 'text/plain' })
									res.end('No active generation')
								}
								return
							}
							try {
								const request = nodeReqToRequest(req)
								const parsedUrl = new URL(request.url)
								const response = await (startSpan as Function)({
									name: `${request.method} ${parsedUrl.pathname}`,
									kind: 'server',
									attributes: { 'http.method': request.method, 'http.url': request.url, 'lopata.worker': resolved.workerName },
								}, async () => {
									const resp = await gen.callFetch(request, null) as Response
									;(setSpanAttribute as Function)('http.status_code', resp.status)
									return resp
								}) as Response
								await writeResponse(response, res)
							} catch (err) {
								writeRequestError(res, err)
							}
							return
						}
					}

					try {
						await handleWorkerFetch(req, res, next)
					} catch (err) {
						if (!isHmrRaceError(err)) {
							writeRequestError(res, err)
							return
						}
						// Retry once after a short delay — module graph may be mid-evaluation during HMR
						await new Promise((resolve) => setTimeout(resolve, 200))
						try {
							await handleWorkerFetch(req, res, next)
						} catch (retryErr) {
							writeRequestError(res, retryErr)
						}
					}
				})
			}
		},
	}

	function setupTraceWebSocket(server: ViteDevServer) {
		const httpServer = (server as any).httpServer
		if (!httpServer) return

		// Dynamically import ws (available as Vite dependency)
		import('ws').then(({ WebSocketServer }) => {
			const traceWss = new WebSocketServer({ noServer: true })
			const workerWss = new WebSocketServer({ noServer: true })

			httpServer.on('upgrade', (req: IncomingMessage, socket: any, head: Buffer) => {
				const url = req.url ?? ''

				// Skip Vite HMR WebSocket — Vite uses sec-websocket-protocol
				// "vite-hmr" / "vite-ping" to identify its connections
				const wsProtocol = req.headers['sec-websocket-protocol']
				if (wsProtocol === 'vite-hmr' || wsProtocol === 'vite-ping') return

				if (url.startsWith('/__api/traces/ws')) {
					if (checkApiAccess(nodeHeaders(req))) {
						socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
						return
					}
					traceWss.handleUpgrade(req, socket, head, (ws: any) => {
						handleTraceWebSocket(ws, req)
					})
					return
				}

				// Worker WebSocket upgrade — bridge to CF WebSocketPair
				if (req.headers.upgrade?.toLowerCase() === 'websocket') {
					handleWorkerWebSocketUpgrade(workerWss, req, socket, head)
				}
			})

			console.log('[lopata:vite] Dashboard: http://localhost:5173/__dashboard')
		}).catch(() => {
			// ws not available — trace streaming disabled
			console.log('[lopata:vite] Dashboard available (trace streaming disabled — ws package not found)')
		})
	}

	function handleTraceWebSocket(ws: any, req: IncomingMessage) {
		const store = getTraceStore()
		let filter: { path?: string; status?: string; attributeFilters?: Array<{ key: string; value: string; type: 'include' | 'exclude' }> } = {}
		let buffer: any[] = []
		const MAX_BUFFER = 1000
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

		const unsubscribe = store.subscribe((event: any) => {
			const traceId = event.type === 'span.event' ? event.event.traceId : event.span.traceId
			if ((event.type === 'span.start' || event.type === 'span.end') && event.span.parentSpanId === null) {
				if (isRootSpanFiltered(event.span)) {
					excludedTraces.add(traceId)
					allowedTraces.delete(traceId)
					return
				}
				excludedTraces.delete(traceId)
				allowedTraces.add(traceId)
			} else {
				if (excludedTraces.has(traceId)) return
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

		// Parse filter from query params
		try {
			const reqUrl = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`)
			const statusParam = reqUrl.searchParams.get('status')
			const pathParam = reqUrl.searchParams.get('path')
			if (statusParam) filter.status = statusParam
			if (pathParam) filter.path = pathParam
		} catch {}

		let sinceMs = 15 * 60 * 1000
		const since = Date.now() - sinceMs
		const recent = store.getRecentTraces(since, 200, filter)
		ws.send(JSON.stringify({ type: 'initial', traces: recent }))

		ws.on('message', (data: any) => {
			try {
				const msg = JSON.parse(typeof data === 'string' ? data : data.toString())
				if (msg.type === 'filter') {
					filter = { path: msg.path, status: msg.status, attributeFilters: msg.attributeFilters }
					if (msg.sinceMs !== undefined) sinceMs = msg.sinceMs
					allowedTraces.clear()
					excludedTraces.clear()
					const freshSince = sinceMs > 0 ? Date.now() - sinceMs : 0
					const freshTraces = store.getRecentTraces(freshSince, 200, filter)
					ws.send(JSON.stringify({ type: 'initial', traces: freshTraces }))
				}
			} catch {}
		})

		ws.on('close', () => {
			unsubscribe()
			clearInterval(interval)
		})
	}

	/**
	 * Complete the handshake before asking the worker: bun >= 1.4's `ws` can no longer finish it once the
	 * event loop has turned, so nothing may await before `handleUpgrade`. A refusal closes the open socket.
	 */
	function handleWorkerWebSocketUpgrade(wss: any, req: IncomingMessage, socket: any, head: Buffer) {
		let request: Request
		try {
			request = nodeReqToRequest(req)
		} catch (err) {
			console.error('[lopata:vite] Invalid WebSocket upgrade request:', err)
			socket.destroy()
			return
		}
		try {
			wss.handleUpgrade(req, socket, head, (ws: UpgradedSocket) => {
				void bridgeWorkerWebSocket(holdClient(ws), req, request)
			})
		} catch (err) {
			console.error('[lopata:vite] Worker WebSocket handshake failed:', err)
			socket.destroy()
		}
	}

	async function bridgeWorkerWebSocket(client: HeldClient, req: IncomingMessage, request: Request) {
		const { ws } = client
		const refuse = (why: string) => {
			client.release()
			try {
				ws.close(1011, why.slice(0, 123))
			} catch {}
		}

		try {
			const { CFWebSocket } = await import('../bindings/websocket-pair.ts')
			const parsedUrl = new URL(request.url)

			// Aux worker dispatch for WebSocket: host-based first, then route-based
			const resolved = resolveAuxWorker(req, req.url ?? '/')
			let response: Response & { webSocket?: InstanceType<typeof CFWebSocket> }
			if (resolved) {
				const gen = resolved.manager.active
				if (!gen) {
					refuse('worker not running')
					return
				}
				response = await (startSpan as Function)({
					name: `WS ${parsedUrl.pathname}`,
					kind: 'server',
					attributes: {
						'http.method': 'GET',
						'http.url': request.url,
						'lopata.worker': resolved.workerName,
						'lopata.websocket': true,
					},
				}, async () => {
					return gen.callFetch(request, null) as Promise<Response & { webSocket?: InstanceType<typeof CFWebSocket> }>
				}) as Response & { webSocket?: InstanceType<typeof CFWebSocket> }
			} else {
				await ensureWorkerModule()
				try {
					response = await runWorkerEvent({
						name: `WS ${parsedUrl.pathname}`,
						kind: 'server',
						attributes: { 'http.url': request.url, 'lopata.websocket': true, 'lopata.generation_id': currentGenerationId },
					}, async ctx => {
						if (!workerDispatcher) throw new Error('Worker dispatcher is not initialized')
						return workerDispatcher.fetch(request, 'default', undefined, ctx)
					})
				} catch (err) {
					if (!(err instanceof MissingFetchHandlerError && err.entrypoint === 'default')) throw err
					refuse('worker has no fetch handler')
					return
				}
			}

			const cfSocket = response.webSocket
			if (response.status !== 101 || !cfSocket || !(cfSocket instanceof CFWebSocket)) {
				refuse(`worker did not upgrade (${response.status})`)
				return
			}

			client.release()
			bridgeCfWebSocket(cfSocket, ws)
			for (const [data, isBinary] of client.held) ws.emit('message', data, isBinary)
			if (client.closed) ws.emit('close', client.closed[0], client.closed[1])
		} catch (err) {
			console.error('[lopata:vite] Worker WebSocket upgrade failed:', err)
			// No `socket.destroy()` here: the handshake already handed the socket to `ws`, and
			// cutting it now would truncate the close frame the client is owed.
			refuse('worker error')
		}
	}
}

/** Detect transient TypeError from Vite module graph being mid-evaluation during HMR */
function isHmrRaceError(err: unknown): boolean {
	return err instanceof TypeError && err.message.includes('not be null or undefined')
}

function writeRequestError(res: ServerResponse, err: unknown): void {
	console.error('[lopata:vite] Request error:', err)
	if (!res.headersSent) {
		res.writeHead(500, { 'content-type': 'text/plain' })
		res.end(err instanceof Error ? err.stack ?? err.message : String(err))
	}
}

function stitchAsyncStack(err: Error, callerError: Error | null): void {
	if (!callerError) return
	if (!err.stack || !callerError.stack) return
	if (err.stack.includes('--- async ---')) return

	const errFrames = err.stack.split('\n').filter(l => l.trim().startsWith('at '))
	const looksShort = errFrames.length <= 5 || err.stack.includes('processTicksAndRejections')
	if (!looksShort) return

	const callerLines = callerError.stack.split('\n').slice(1)
	const filtered = callerLines.filter(l => !l.includes('/lopata/src/'))
	if (filtered.length === 0) return

	err.stack += '\n    --- async ---\n' + filtered.join('\n')
}

/** The server side of a `ws` connection, as far as the worker upgrade path uses it. */
interface UpgradedSocket {
	on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): void
	on(event: 'close', listener: (code: number, reason: Buffer) => void): void
	off(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): void
	off(event: 'close', listener: (code: number, reason: Buffer) => void): void
	emit(event: 'message', data: Buffer, isBinary: boolean): boolean
	emit(event: 'close', code: number, reason: Buffer): boolean
	close(code: number, reason: string): void
}

interface HeldClient {
	ws: UpgradedSocket
	held: Array<[Buffer, boolean]>
	closed: [number, Buffer] | null
	release(): void
}

/**
 * Bytes a client may send while the worker decides; beyond that the socket closes with 1009 (message too big).
 * A worker that still accepts sees that close replayed, with the server's reason.
 */
const MAX_HELD_BYTES = 1024 * 1024

/**
 * Hold what the client sends until the worker has answered. Attached in the `handleUpgrade` callback so no
 * frame can arrive before it; replaying through `emit` keeps the translation in `bridgeCfWebSocket`.
 */
function holdClient(ws: UpgradedSocket): HeldClient {
	let heldBytes = 0
	const client: HeldClient = {
		ws,
		held: [],
		closed: null,
		release() {
			ws.off('message', holdMessage)
			ws.off('close', holdClose)
		},
	}
	const holdMessage = (data: Buffer, isBinary: boolean) => {
		if (heldBytes > MAX_HELD_BYTES) return
		heldBytes += data.byteLength
		if (heldBytes > MAX_HELD_BYTES) {
			ws.close(1009, 'too much data before the worker accepted the WebSocket')
			return
		}
		client.held.push([data, isBinary])
	}
	const holdClose = (code: number, reason: Buffer) => {
		client.closed = [code, reason]
	}
	ws.on('message', holdMessage)
	ws.on('close', holdClose)
	return client
}

/** Bridge a CFWebSocket (from worker response) to a real ws WebSocket. */
function bridgeCfWebSocket(cfSocket: CFWebSocket, ws: any): void {
	cfSocket._useRawBinaryDelivery()
	// CF → real WS
	cfSocket.addEventListener('message', (ev: Event) => {
		const msgData = (ev as MessageEvent).data
		try {
			ws.send(msgData)
		} catch {}
	})
	cfSocket.addEventListener('close', (ev: Event) => {
		const ce = ev as CloseEvent
		try {
			ws.close(ce.code, ce.reason)
		} catch {}
	})
	// Accept the client side so events from server.send() are dispatched
	cfSocket.accept()

	// Real WS → CF
	ws.on('message', (data: Buffer, isBinary: boolean) => {
		const msgData = isBinary
			? copyWebSocketBytes(data)
			: data.toString('utf-8')
		const evt = { type: 'message' as const, data: msgData }
		if (cfSocket._peer?._accepted) {
			cfSocket._peer._dispatchWSEvent(evt)
		} else if (cfSocket._peer) {
			cfSocket._peer._eventQueue.push(evt)
		}
	})

	ws.on('close', (code: number, reason: Buffer) => {
		if (cfSocket._peer && cfSocket._peer.readyState !== 3) {
			const evt = { type: 'close' as const, code: code ?? 1000, reason: reason?.toString('utf-8') ?? '', wasClean: true }
			if (cfSocket._peer._accepted) {
				cfSocket._peer._dispatchWSEvent(evt)
			} else {
				cfSocket._peer._eventQueue.push(evt)
			}
			cfSocket._peer.readyState = 3
		}
		cfSocket.readyState = 3
	})
}

function matchGlob(text: string, pattern: string): boolean {
	const regex = pattern
		.replace(/\*\*/g, '\0')
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\0/g, '.*')
		.replace(/\*/g, '[^/]*')
	return new RegExp(`^${regex}`).test(text)
}

/** Vite's `.example.com` in `server.allowedHosts` stands for the domain and all its subdomains. */
function viteHostPatterns(host: string): string[] {
	return host.startsWith('.') ? [host.slice(1), `*${host}`] : [host]
}

function nodeHeaders(req: IncomingMessage): Headers {
	const headers = new Headers()
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue
		if (key.startsWith(':')) {
			// HTTP/2 pseudo-headers; the authority is what HTTP/1.1 calls the host.
			if (key === ':authority' && typeof value === 'string') headers.set('host', value)
			continue
		}
		if (Array.isArray(value)) {
			for (const v of value) headers.append(key, v)
		} else {
			headers.set(key, value)
		}
	}
	return headers
}

function nodeReqToRequest(req: IncomingMessage): Request {
	const protocol = 'http'
	const headers = nodeHeaders(req)
	const host = headers.get('host') ?? 'localhost'
	const url = `${protocol}://${host}${req.url}`

	const method = req.method ?? 'GET'
	const hasBody = method !== 'GET' && method !== 'HEAD'

	return new Request(url, {
		method,
		headers,
		body: hasBody ? nodeStreamToReadable(req) : undefined,
		duplex: hasBody ? 'half' : undefined,
	})
}

function nodeStreamToReadable(stream: IncomingMessage): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			stream.on('data', (chunk: Buffer) => {
				controller.enqueue(new Uint8Array(chunk))
			})
			stream.on('end', () => {
				controller.close()
			})
			stream.on('error', (err) => {
				controller.error(err)
			})
		},
	})
}

/**
 * Convert Response headers to a node writeHead record. `set-cookie` must go
 * through `getSetCookie()`: Headers iteration yields it once per cookie (and a
 * keyed record would keep only the last one), so a multi-cookie response —
 * e.g. better-auth's session_token + session_data — would silently lose
 * cookies. `serializeResponseHeaders` emits one pair per cookie; collecting
 * those into an array lets Node write each as its own header line. Exported
 * for tests.
 */
export function buildNodeHeaders(response: Response): Record<string, string | string[]> {
	const headerRecord: Record<string, string | string[]> = {}
	for (const [key, value] of serializeResponseHeaders(response)) {
		if (key.toLowerCase() === 'set-cookie') {
			const existing = headerRecord['set-cookie']
			headerRecord['set-cookie'] = Array.isArray(existing) ? [...existing, value] : [value]
		} else {
			headerRecord[key] = value
		}
	}
	return headerRecord
}

async function writeResponse(response: Response, res: ServerResponse): Promise<void> {
	res.writeHead(response.status, buildNodeHeaders(response))

	if (!response.body) {
		res.end()
		return
	}

	const reader = response.body.getReader()
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			res.write(value)
		}
	} catch {
		// Upstream stream error (e.g. ECONNRESET) — just end the response
	} finally {
		reader.releaseLock()
		res.end()
	}
}
