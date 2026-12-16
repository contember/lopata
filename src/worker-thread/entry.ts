/** Worker-thread entry: imports user module, builds env, dispatches fetch. */

import './request-clone-fix' // global Request shim — must load before user code
import { ForwardableEmailMessage } from '../bindings/email'
import { buildLoopbackExports, durableObjectNamespaceBindings } from '../bindings/loopback-exports'
import { createScheduledController } from '../bindings/scheduled'
import { entrypointExport, resolveEntrypointTarget } from '../bindings/service-binding'
import { abandonConnection, serveConnection, type Socket } from '../bindings/sockets'
import { CFWebSocket, type ResponseWithWebSocket } from '../bindings/websocket-pair'
import { type DispatchExecutionContext, WorkerDispatcher } from '../bindings/worker-dispatcher'
import { resolveCompatibility } from '../compatibility'
import { initializeIsolateCompatibility } from '../compatibility-context'
import { localDurableObjectBindings, validateWorkerCacheConfig } from '../config'
import { getDatabase } from '../db'
import { callEntrypointMethod, resolveEntrypointHandler } from '../entrypoint-handler'
import { runWithExecutionContext } from '../execution-context'
import { registerModuleRules } from '../module-rules'
import { getActiveContext, runWithParentContext } from '../tracing/context'
import { setTraceStoreOverride } from '../tracing/store'
import { setGlobalExports } from '../worker-exports'
import { trackBackgroundWork, WorkerExecutionContext } from './execution-context'
import type {
	EntrypointRpcCall,
	ParentSpanContext,
	SerializedResponse,
	WorkerCommand,
	WorkerHandlerName,
	WorkerInitConfig,
	WorkerMessage,
	WorkflowControlOp,
	WorkflowControlResult,
} from './protocol'
import { deserializeError, serializeError } from './protocol'
import { RemoteTraceStore } from './remote-trace-store'
import { RpcClient } from './rpc-shared'
import { deserializeRequest, serializeResponseHeaders } from './serialize'
import { OutboundStreamRegistry, pumpStream, STREAM_BACKPRESSURE_WINDOW, StreamReceiver } from './stream-shared'
import { buildThreadEnv } from './thread-env'
import { discardResponse, installUncaughtErrorHandlers, runFailableCommand } from './uncaught-errors'
import { startThreadQueueConsumers, wireWorkflows } from './wire-handlers'
import { WsGuestBridge } from './ws-bridge-shared'

declare var self: Worker

installUncaughtErrorHandlers()

function post(msg: WorkerMessage, transfer: Bun.Transferable[] = []): void {
	postMessage(msg, transfer)
}

/** Outbound response-body pumps for the top-level fetch response (worker →
 *  main). Inbound `stream-cancel` (client disconnected) stops the source. */
const responseStreams = new OutboundStreamRegistry()
/** Active reconstructed top-level request bodies (main → worker). Chunks
 *  arriving before user code pulls the body queue inside the receiver. */
const requestStreams = new StreamReceiver(
	(streamId) => {
		post({ type: 'req-stream-cancel', streamId })
	},
	{
		window: STREAM_BACKPRESSURE_WINDOW,
		onCredit: (streamId) => post({ type: 'req-stream-ack', streamId }),
	},
)

/**
 * Serialize response status + headers only — the body is never buffered here.
 * WS upgrades carry a `webSocketId`; every other body is streamed via a
 * `streamId` (see `pumpResponseBody`). Buffering bodies via `arrayBuffer()` is
 * what made unbounded responses (SSE, chunked) hang forever.
 */
function serializeResponse(response: Response, ws: WsGuestBridge<WorkerMessage>): SerializedResponse {
	const cfSocket = (response as ResponseWithWebSocket).webSocket
	const headers = serializeResponseHeaders(response)
	const base = { status: response.status, statusText: response.statusText, headers, body: null }
	if (response.status === 101 && cfSocket) {
		// Always a CFWebSocket: `new WebSocketPair()` peers are, and a peer that
		// came back through a binding fetch was reconstructed as one by
		// `createBridgedSocket` (thread-env's proxyFetch) — reshipping it just
		// re-registers the bridged peer here (double-bridge to the client).
		if (!(cfSocket instanceof CFWebSocket)) {
			throw new Error(
				'Response.webSocket is not a CFWebSocket — '
					+ 'lopata can only ship WebSockets created via `new WebSocketPair()` or returned from a binding fetch.',
			)
		}
		return { ...base, webSocketId: ws.register(cfSocket) }
	}
	if (response.body) {
		return { ...base, streamId: responseStreams.allocateId() }
	}
	return base
}

type StreamChunkMsg = Extract<WorkerMessage, { type: 'stream-chunk' }>
type StreamEndMsg = Extract<WorkerMessage, { type: 'stream-end' }>
type StreamErrorMsg = Extract<WorkerMessage, { type: 'stream-error' }>

/** Per-in-flight-fetch AbortControllers, keyed by the main-side fetch id. Main
 *  posts `fetch-abort` on client disconnect; aborting fires the rebuilt Request's
 *  `signal` so user code's `request.signal.addEventListener('abort', …)` runs. */
const fetchAbortControllers = new Map<number, AbortController>()

/** Pump a response body to main as `stream-chunk`s, terminated by `stream-end`
 *  or `stream-error`. Started only after `fetch-result` is posted so main has
 *  the `streamId` registered before chunks arrive. */
function pumpResponseBody(streamId: number, body: ReadableStream<Uint8Array>, onComplete?: () => void): void {
	pumpStream<StreamChunkMsg, StreamEndMsg, StreamErrorMsg>(
		streamId,
		body,
		responseStreams,
		post,
		{
			chunk: (id, chunk) => ({ type: 'stream-chunk', id, chunk }),
			end: (id) => ({ type: 'stream-end', id }),
			error: (id, error) => ({ type: 'stream-error', id, error }),
		},
		undefined,
		STREAM_BACKPRESSURE_WINDOW,
		onComplete,
	)
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
	const msg = event.data
	if (msg.type !== 'init') return

	try {
		await initRuntime(msg.config)
	} catch (e) {
		post({ type: 'init-error', error: serializeError(e) })
	}
}

post({ type: 'need-init' })

/**
 * Dispatch a request to a legacy service-worker `fetch` handler via a minimal
 * `FetchEvent` shim. `respondWith` must be called synchronously during dispatch
 * (the spec allows passing it a promise); resolve with whatever it's handed.
 */
function dispatchServiceWorkerFetch(
	handler: (event: unknown) => void,
	request: Request,
	ctx: DispatchExecutionContext,
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		let responded = false
		const event = {
			type: 'fetch',
			request,
			respondWith(r: Response | Promise<Response>) {
				responded = true
				Promise.resolve(r).then(resolve, reject)
			},
			waitUntil(p: Promise<unknown>) {
				ctx.waitUntil(p)
			},
			passThroughOnException() {
				ctx.passThroughOnException()
			},
		}
		try {
			handler(event)
		} catch (e) {
			reject(e)
			return
		}
		if (!responded) {
			reject(new Error('Service worker "fetch" handler did not call event.respondWith()'))
		}
	})
}

async function initRuntime(init: WorkerInitConfig) {
	const compatibility = resolveCompatibility({ date: init.compatibility.date ?? undefined, flags: init.compatibility.flags })
	initializeIsolateCompatibility(compatibility)
	validateWorkerCacheConfig(init.config)
	// Plugin import must run before user code so Bun.plugin().module() intercepts
	// `cloudflare:workers` etc. and `globalThis.caches` is patched in.
	const plugin = await import('../plugin')
	registerModuleRules(init.config.rules)

	// Route all tracing operations through main so the dashboard's subscribers fire.
	setTraceStoreOverride(new RemoteTraceStore(post))

	const getParent = (): ParentSpanContext | undefined => {
		const active = getActiveContext()
		return active ? { traceId: active.traceId, spanId: active.spanId } : undefined
	}
	const rpc = new RpcClient(post, getParent)
	const wsBridge = new WsGuestBridge<WorkerMessage>(post, {
		remoteMessage: (wsId, data) => ({ type: 'ws-worker-send', wsId, data }),
		// User-worker channel doesn't propagate wasClean — drop it (matches the
		// pre-refactor wire format in `protocol.ts`).
		remoteClose: (wsId, code, reason, _wasClean) => ({ type: 'ws-worker-close', wsId, code, reason }),
	})
	// Bridge for `Response{webSocket}` returned by env-binding fetches the worker
	// calls (`env.DO.fetch('/ws')`). The user-facing peer lives here; user code can
	// consume it, and reshipping it registers it on `wsBridge` (double-bridge).
	const envWsBridge = new WsGuestBridge<WorkerMessage>(post, {
		remoteMessage: (wsId, data) => ({ type: 'env-ws-outgoing', wsId, data }),
		remoteClose: (wsId, code, reason, wasClean) => ({ type: 'env-ws-close-out', wsId, code, reason, wasClean }),
	})
	const built = buildThreadEnv({
		config: init.config,
		baseDir: init.baseDir,
		dataDir: init.dataDir,
		workerLoaderDir: init.workerLoaderDir,
		rpc,
		browserConfig: init.browserConfig,
		artifactsBaseUrl: init.artifactsBaseUrl,
		envWsBridge,
	})
	const { env } = built

	// Make env visible to top-level `import { env } from 'cloudflare:workers'`
	// in the user module — that import resolves to `globalEnv` from `src/env.ts`,
	// which is empty until we publish it. Must happen BEFORE the dynamic import
	// below.
	const { setGlobalEnv } = await import('../env')
	setGlobalEnv(env)

	// Route binding-RPC replies BEFORE importing the user module. A module that
	// touches a stateful binding at top level (`await env.SVC.fetch()`,
	// `env.QUEUE.send()`, a DO stub call) posts an RPC during `import()`; until the
	// full handler below is installed `self.onmessage` is the bootstrap handler that
	// drops everything but `init`, so the reply would never arrive, the import's
	// await would hang, `ready` would never post, and `GenerationManager.reload()`
	// would wait on `executor.ready()` forever. fetch/scheduled/email never arrive
	// pre-ready (main awaits `ready` before sending them), so handling RPC replies
	// is enough.
	self.onmessage = (event: MessageEvent<WorkerCommand>) => {
		rpc.handle(event.data as { type: string })
	}

	const workerModule = await import(init.modulePath)
	const defaultExport = workerModule.default
	setGlobalExports(buildLoopbackExports(workerModule, env, durableObjectNamespaceBindings(init.config)))
	const dispatcher = new WorkerDispatcher(
		workerModule,
		env,
		props => new WorkerExecutionContext(post, props),
		compatibility,
		(request, ctx) => {
			const handler = plugin.getServiceWorkerFetchHandler()
			if (!handler) throw new Error('Worker module does not export a fetch handler')
			return dispatchServiceWorkerFetch(handler, request, ctx)
		},
	)

	// Introspect DO + container classes for `alarm()` so main's
	// `DurableObjectNamespaceImpl.hasAlarmHandler()` returns the right value in
	// thread mode (main itself doesn't load the user module, so without this
	// hint it would shortcircuit to `false`).
	const doAlarmHandlers: Record<string, boolean> = {}
	const collectAlarmHandler = (className: string) => {
		if (doAlarmHandlers[className] !== undefined) return
		const cls = (workerModule as Record<string, unknown>)[className] as
			| { prototype?: { alarm?: unknown } }
			| undefined
		doAlarmHandlers[className] = typeof cls?.prototype?.alarm === 'function'
	}
	for (const binding of localDurableObjectBindings(init.config)) {
		collectAlarmHandler(binding.class_name)
	}
	for (const container of init.config.containers ?? []) {
		collectAlarmHandler(container.class_name)
	}

	wireWorkflows(built, workerModule)
	// Queue consumers run as setIntervals in this thread. A reload drains the old
	// generation: main posts `stop-queue-consumers` so we stop claiming NEW
	// messages (instead of competing with the new generation for the whole grace
	// period), while in-flight batches finish — each registered with reload drain
	// via `trackBackgroundWork` so `isIdle()` waits for them.
	const queueConsumers = startThreadQueueConsumers(
		init.config,
		built.db,
		env,
		workerModule,
		init.workerName,
		(p) => trackBackgroundWork(post, p),
		dispatcher,
	)

	const invokeEntrypointRpc = async (
		entrypoint: string | undefined,
		method: string,
		args: unknown[],
		props: Record<string, unknown> | undefined,
		call: EntrypointRpcCall,
	): Promise<unknown> => {
		const ctx = dispatcher.context(props)
		return runWithExecutionContext(ctx, async () => {
			const target = resolveEntrypointTarget(workerModule, entrypoint, ctx, env)
			const missing = () => new Error(`Service binding RPC: "${method}" is not a function on the ${entrypoint ?? 'default'} entrypoint`)
			if (call === 'property-function') {
				const member = target[method]
				if (typeof member !== 'function') throw missing()
				return await Reflect.apply(member, target, args)
			}
			return await callEntrypointMethod(entrypointExport(workerModule, entrypoint), target, method, args, env, ctx, missing)
		})
	}

	const invokeEntrypointPropertyGet = (
		entrypoint: string | undefined,
		property: string,
		props?: Record<string, unknown>,
	): { kind: 'value'; value: unknown } | { kind: 'function' } => {
		const ctx = dispatcher.context(props)
		return runWithExecutionContext(ctx, () => {
			const target = resolveEntrypointTarget(workerModule, entrypoint, ctx, env)
			const member = target?.[property]
			if (typeof member === 'function') return { kind: 'function' }
			return { kind: 'value', value: member }
		})
	}

	const invokeWorkflowControl = async (bindingName: string, op: WorkflowControlOp): Promise<WorkflowControlResult> => {
		const wf = built.workflows.find(w => w.bindingName === bindingName)
		if (!wf) throw new Error(`Workflow binding "${bindingName}" not found`)
		return wf.binding.executeControl(op)
	}

	/** Resolve a named handler honoring class- vs object-based exports. */
	function resolveHandler(name: WorkerHandlerName, ctx: DispatchExecutionContext): ((...args: unknown[]) => unknown) | null {
		return resolveEntrypointHandler(defaultExport, name, ctx, env)
	}

	const callScheduled = async (cronExpr: string, scheduledTime: number): Promise<{ ok: boolean; noHandler?: boolean }> => {
		const ctx = dispatcher.context()
		return runWithExecutionContext(ctx, async () => {
			const handler = resolveHandler('scheduled', ctx)
			if (!handler) return { ok: false, noHandler: true }
			const controller = createScheduledController(cronExpr, scheduledTime)
			await handler(controller, env, ctx)
			return { ok: true }
		})
	}

	const callEmail = async (messageId: string, from: string, to: string, raw: Uint8Array): Promise<{ ok: boolean; noHandler?: boolean }> => {
		const ctx = dispatcher.context()
		return runWithExecutionContext(ctx, async () => {
			const handler = resolveHandler('email', ctx)
			if (!handler) return { ok: false, noHandler: true }
			const message = new ForwardableEmailMessage(getDatabase(), messageId, from, to, raw)
			await handler(message, env, ctx)
			return { ok: true }
		})
	}

	// When `noHandler:true` the `error.message` field is a wire-format placeholder —
	// the main-side executor resolves with `ok:false` rather than rejecting, so the
	// message is never surfaced to user code.
	self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
		const cmd = event.data
		if (rpc.handle(cmd as { type: string })) return
		switch (cmd.type) {
			case 'fetch': {
				const abortController = new AbortController()
				fetchAbortControllers.set(cmd.id, abortController)
				try {
					const reqBody = cmd.request.streamId !== undefined ? requestStreams.open(cmd.request.streamId) : undefined
					const request = deserializeRequest(cmd.request, reqBody, abortController.signal)
					const response = await runFailableCommand(
						() => runWithParentContext(cmd.parent, () => dispatcher.fetch(request, cmd.entrypoint, cmd.props)),
						discardResponse,
					)
					const serialized = serializeResponse(response, wsBridge)
					post({ type: 'fetch-result', id: cmd.id, response: serialized })
					if (serialized.streamId !== undefined && response.body) {
						// Keep the AbortController alive until the streamed body finishes
						// (an SSE loop may still observe request.signal); drop it on end.
						pumpResponseBody(serialized.streamId, response.body, () => fetchAbortControllers.delete(cmd.id))
					} else {
						fetchAbortControllers.delete(cmd.id)
					}
				} catch (e) {
					fetchAbortControllers.delete(cmd.id)
					// The request is over; a handler still running (its command failed) observes that.
					abortController.abort(e)
					if (cmd.request.streamId !== undefined) requestStreams.cancel(cmd.request.streamId)
					post({ type: 'fetch-error', id: cmd.id, error: serializeError(e) })
				}
				break
			}
			case 'scheduled':
				try {
					const result = await runFailableCommand(() => runWithParentContext(cmd.parent, () => callScheduled(cmd.cronExpr, cmd.scheduledTime)))
					if (!result.ok) post({ type: 'scheduled-error', id: cmd.id, error: { message: 'no-handler' }, noHandler: true })
					else post({ type: 'scheduled-result', id: cmd.id })
				} catch (e) {
					post({ type: 'scheduled-error', id: cmd.id, error: serializeError(e) })
				}
				break
			case 'email':
				try {
					const result = await runFailableCommand(() => runWithParentContext(cmd.parent, () => callEmail(cmd.messageId, cmd.from, cmd.to, cmd.raw)))
					if (!result.ok) post({ type: 'email-error', id: cmd.id, error: { message: 'no-handler' }, noHandler: true })
					else post({ type: 'email-result', id: cmd.id })
				} catch (e) {
					post({ type: 'email-error', id: cmd.id, error: serializeError(e) })
				}
				break
			case 'connect': {
				let served: Socket | undefined
				try {
					const info = { remoteAddress: cmd.remoteAddress, localAddress: cmd.localAddress }
					await runFailableCommand(() =>
						runWithParentContext(cmd.parent, () =>
							serveConnection(cmd.port, info, (socket, accept) => {
								served = socket
								return dispatcher.connect(socket, accept, cmd.entrypoint, cmd.props)
							}, cmd.protocol))
					)
					post({ type: 'connect-result', id: cmd.id })
				} catch (e) {
					// An uncaught error fails the command while the handler may still hold the connection.
					if (served) abandonConnection(served)
					post({ type: 'connect-error', id: cmd.id, error: serializeError(e) })
				}
				break
			}
			case 'ws-client-message':
				wsBridge.deliverClientMessage(cmd.wsId, cmd.data)
				break
			case 'ws-client-close':
				wsBridge.deliverClientClose(cmd.wsId, cmd.code, cmd.reason, cmd.wasClean)
				break
			case 'env-ws-incoming':
				envWsBridge.deliverClientMessage(cmd.wsId, cmd.data)
				break
			case 'env-ws-close-in':
				envWsBridge.deliverClientClose(cmd.wsId, cmd.code, cmd.reason, cmd.wasClean)
				break
			case 'stream-cancel':
				responseStreams.cancel(cmd.id)
				break
			case 'stream-ack':
				responseStreams.grantCredit(cmd.id)
				break
			case 'req-stream-chunk':
				requestStreams.push(cmd.streamId, cmd.chunk)
				break
			case 'req-stream-end':
				requestStreams.end(cmd.streamId)
				break
			case 'req-stream-error':
				requestStreams.error(cmd.streamId, deserializeError(cmd.error))
				break
			case 'stop-queue-consumers':
				// Reload drain — stop polling for new messages. In-flight batches keep
				// running and are awaited by main via their wait-until registration.
				for (const consumer of queueConsumers) consumer.stop()
				break
			case 'fetch-abort':
				// Client disconnected — fire the request's signal so user cleanup runs.
				fetchAbortControllers.get(cmd.id)?.abort()
				break
			case 'entrypoint-rpc':
				try {
					const value = await runFailableCommand(() =>
						runWithParentContext(
							cmd.parent,
							() => invokeEntrypointRpc(cmd.entrypoint, cmd.method, cmd.args, cmd.props, cmd.call),
						)
					)
					post({ type: 'entrypoint-rpc-result', id: cmd.id, value })
				} catch (e) {
					post({ type: 'entrypoint-rpc-error', id: cmd.id, error: serializeError(e) })
				}
				break
			case 'entrypoint-rpc-get':
				try {
					const result = runWithParentContext(cmd.parent, () => invokeEntrypointPropertyGet(cmd.entrypoint, cmd.property, cmd.props))
					if (result.kind === 'function') {
						post({ type: 'entrypoint-rpc-get-result', id: cmd.id, kind: 'function' })
					} else {
						post({ type: 'entrypoint-rpc-get-result', id: cmd.id, kind: 'value', value: result.value })
					}
				} catch (e) {
					post({ type: 'entrypoint-rpc-get-error', id: cmd.id, error: serializeError(e) })
				}
				break
			case 'workflow-control':
				try {
					const result = await runFailableCommand(() => runWithParentContext(cmd.parent, () => invokeWorkflowControl(cmd.binding, cmd.op)))
					post({ type: 'workflow-control-result', id: cmd.id, result })
				} catch (e) {
					post({ type: 'workflow-control-error', id: cmd.id, error: serializeError(e) })
				}
				break
		}
	}

	post({ type: 'ready', doAlarmHandlers })
}
