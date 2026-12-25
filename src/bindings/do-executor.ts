import type { Database } from 'bun:sqlite'
import type { CompatibilitySelection } from '../compatibility'
import type { WranglerConfig } from '../config'
import type { BrowserConfig } from './browser'
import type { ContainerConfig } from './container'
import type { DurableObjectBase, DurableObjectIdImpl, DurableObjectLimits } from './durable-object'

/** Settings main gives the worker thread's env, passed to DO workers so their env matches. */
export interface DOWorkerRuntimeOptions {
	/** Base URL of main's Artifacts git endpoint. */
	artifactsBaseUrl?: string
	browserConfig?: BrowserConfig
	/** The DO thread's Worker Loader directory, set per thread by `WorkerExecutor`, which removes it when the thread closes. */
	workerLoaderDir?: string
}

export interface DOAbortPolicy {
	readonly reason: string
	readonly retryAlarm: boolean
}

export interface ExecutorConfig {
	id: DurableObjectIdImpl
	db: Database
	/** Storage key of the class's data (see doStorageKey). */
	namespaceName: string
	/** The exported class to instantiate. */
	className: string
	cls: new(ctx: any, env: unknown) => DurableObjectBase
	env: Record<string, unknown>
	dataDir?: string
	limits?: DurableObjectLimits
	containerConfig?: ContainerConfig
	onAlarmSet?: (time: number | null) => void
	/** @internal The stored alarm that is being handled while this executor is created. */
	_runningAlarm?: number
	/** @internal Worker-thread DO executors re-import the user module + config
	 *  inside their Bun Worker; the factory injects these paths. */
	_modulePath?: string
	_configPath?: string
	/** @internal Main's already-parsed, env-overridden wrangler config. Passed to
	 *  the DO worker so it doesn't re-load from `_configPath` WITHOUT the `--env`
	 *  overrides (which the re-parse silently dropped). */
	_wranglerConfig?: WranglerConfig
	/** Absent only when the standalone worker must select from its config-file fallback. */
	compatibility?: CompatibilitySelection
	/** @internal Runtime settings the worker env gets too, so the DO env matches it. */
	_runtime?: DOWorkerRuntimeOptions
	/** @internal Disposal of the PRIOR executor for this same id, still in flight
	 *  (its Docker container is being `docker rm`'d). A container DO awaits this
	 *  before its first command so a fresh `docker run` for the same name doesn't
	 *  race the teardown — which could `docker rm -f` the replacement. */
	_priorDisposal?: Promise<void>
}

export interface DOExecutor {
	/** Execute a fetch call on the DO instance */
	executeFetch(request: Request): Promise<Response>

	/** Execute an RPC method call */
	executeRpc(method: string, args: unknown[]): Promise<unknown>

	/** Execute an RPC property get */
	executeRpcGet(prop: string): Promise<unknown>

	/** Execute the handler of the alarm stored for `time` (null when there is none) */
	executeAlarm(retryCount: number, time: number | null): Promise<void>

	/** Policy of the first `ctx.abort()`, which decides whether an interrupted alarm is retried. */
	getAbortPolicy?(): DOAbortPolicy | undefined

	/** Whether the instance has in-flight requests */
	isActive(): boolean

	/** Whether blockConcurrencyWhile is running */
	isBlocked(): boolean

	/** Count of accepted WebSockets */
	activeWebSocketCount(): number

	/** Whether the instance has been aborted */
	isAborted(): boolean

	/** Whether the underlying executor is dead (e.g. its Worker crashed). A
	 *  disposed executor is unusable — the namespace drops it and recreates a
	 *  fresh one on next access. Optional: executors that can't die report `false`. */
	isDisposed?(): boolean

	/** Hot-swap the DO class and env without disposing (preserves WebSocket connections) */
	reloadClass?(cls: new(ctx: any, env: unknown) => DurableObjectBase, env: unknown, compatibility?: CompatibilitySelection): void

	/** Kill the instance */
	dispose(): Promise<void>
}

export interface DOExecutorFactory {
	create(config: ExecutorConfig): DOExecutor
	/** Tell the factory where user code lives + the already-parsed env-overridden
	 *  config (only used by worker-thread DO executors). */
	configure?(modulePath: string, configPath: string, wranglerConfig?: WranglerConfig, runtime?: DOWorkerRuntimeOptions): void
}
