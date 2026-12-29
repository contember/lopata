import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { types } from 'node:util'
import type { CompatibilitySelection } from '../compatibility'
import { legacyCompatibility } from '../compatibility-context'
import type { Clock } from '../testing/clock'
import { realClock } from '../testing/clock'
import { persistError, startSpan, startSyncSpan } from '../tracing/span'
import { globalExports } from '../worker-exports'
import type { ContainerContext } from './container'
import type { ContainerConfig } from './container'
import type { DOAbortPolicy, DOExecutor, DOExecutorFactory } from './do-executor'
import { NON_RPC_PROPS, wrapRpcReturnValue } from './rpc-stub'
import { runStatements, stripLeadingComments } from './sql-split'
import {
	beforeWrite,
	isDatabaseLocked,
	isInTransaction,
	type OpenTransaction,
	openTransaction,
	openTransactionOnFirstWrite,
	runInTransaction,
} from './sqlite-transaction'
import { CFWebSocket } from './websocket-pair'

// --- SQL Storage Cursor ---

export class SqlStorageCursor implements Iterable<Record<string, unknown>> {
	private _rows: Record<string, unknown>[]
	private _rawRows: unknown[][]
	private _columnNames: string[]
	private _rowsRead: number
	private _rowsWritten: number
	private _index = 0

	constructor(
		rows: Record<string, unknown>[],
		rawRows: unknown[][],
		columnNames: string[],
		rowsRead: number,
		rowsWritten: number,
	) {
		this._rows = rows
		this._rawRows = rawRows
		this._columnNames = columnNames
		this._rowsRead = rowsRead
		this._rowsWritten = rowsWritten
	}

	get columnNames(): string[] {
		return this._columnNames
	}

	get rowsRead(): number {
		return this._rowsRead
	}

	get rowsWritten(): number {
		return this._rowsWritten
	}

	// As in workerd, next(), iteration, toArray(), one() and raw() all read from one position, so each row is read once
	*[Symbol.iterator](): Generator<Record<string, unknown>, void, undefined> {
		while (this._index < this._rows.length) yield this._rows[this._index++]!
	}

	next(): IteratorResult<Record<string, unknown>> {
		if (this._index < this._rows.length) {
			return { done: false, value: this._rows[this._index++]! }
		}
		return { done: true, value: undefined }
	}

	toArray(): Record<string, unknown>[] {
		return [...this]
	}

	one(): Record<string, unknown> {
		const remaining = this._rows.length - this._index
		if (remaining === 0) throw new Error('Expected exactly one result from SQL query, but got no results.')
		if (remaining > 1) {
			this._index = this._rows.length
			throw new Error('Expected exactly one result from SQL query, but got multiple results.')
		}
		return this._rows[this._index++]!
	}

	/** Reads lazily: a row is consumed only when the returned iterator yields it. */
	*raw(): Generator<unknown[], void, undefined> {
		while (this._index < this._rawRows.length) yield this._rawRows[this._index++]!
	}
}

// --- DB-level transaction mutex ---
// Shared across all SqliteDurableObjectStorage instances using the same Database connection.
// Savepoints on one connection must be released in LIFO order, so an async transaction()
// waits for any unrelated one still open on the same connection.
const dbTxnLocks = new WeakMap<Database, Promise<void>>()

async function acquireDbTxnLock(db: Database): Promise<() => void> {
	let unlock!: () => void
	const next = new Promise<void>((r) => {
		unlock = r
	})
	const ready = dbTxnLocks.get(db) ?? Promise.resolve()
	dbTxnLocks.set(db, next)
	await ready
	return () => {
		unlock()
	}
}

// --- SQL Storage API ---

function removeSqliteFiles(dbPath: string): void {
	for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
}

export class SqlStorage {
	private _dbPath: string | null
	private _db: Database | null = null
	private _namespace: string
	private _id: string

	constructor(dbPath: string | null, namespace: string, id: string) {
		this._dbPath = dbPath
		this._namespace = namespace
		this._id = id
	}

	/** @internal The object's own SQLite database, opened on first use. */
	_getDb(): Database {
		if (!this._db) {
			if (this._dbPath) {
				const dir = this._dbPath.substring(0, this._dbPath.lastIndexOf('/'))
				mkdirSync(dir, { recursive: true })
				this._db = new Database(this._dbPath, { create: true })
				this._db.run('PRAGMA journal_mode=WAL')
				// This per-DO file now lives in the DO worker thread while the dashboard
				// opens the same file from main; WAL allows one writer at a time, so
				// without busy_timeout an overlapping write fails instantly with
				// SQLITE_BUSY. Matches db.ts / do-worker-env.ts on data.sqlite.
				this._db.run('PRAGMA busy_timeout=5000')
			} else {
				this._db = new Database(':memory:')
			}
			this._db.run('PRAGMA foreign_keys = ON')
		}
		return this._db
	}

	/** @internal Like workerd's `SqliteDatabase::reset()`: the database is gone and the next use starts an empty one. */
	_reset(): void {
		this._db?.close()
		this._db = null
		if (this._dbPath) removeSqliteFiles(this._dbPath)
	}

	exec(query: string, ...values: (SQLQueryBindings | ArrayBuffer)[]): SqlStorageCursor {
		// workerd binds an ArrayBuffer as a BLOB; bun:sqlite only takes typed arrays.
		const bindings = values.map(value => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))
		return startSyncSpan(
			{
				name: 'do_sql.exec',
				kind: 'client',
				attributes: {
					'binding.type': 'do_sql',
					'binding.name': this._namespace,
					'do.id': this._id,
					'db.statement': query,
				},
			},
			() => {
				const db = this._getDb()
				if (!/^SELECT\b/i.test(stripLeadingComments(query))) beforeWrite(db)
				// workerd accepts several semicolon-separated statements and returns the cursor of the last one.
				// On Cloudflare the implicit transaction around the event rolls back a failed exec(); runStatements'
				// savepoint gives the same all-or-nothing outcome here.
				return runStatements(db, query, lastSql => this._execOne(db, lastSql, bindings), 'applies')
			},
		)
	}

	private _execOne(db: Database, query: string, bindings: SQLQueryBindings[]): SqlStorageCursor {
		const stmt = db.prepare(query)

		// Determine if this is a query that returns rows. Plain
		// SELECT/WITH/PRAGMA do, and so does any INSERT/UPDATE/DELETE that
		// carries a RETURNING clause — workerd's DO SQLite surfaces those rows,
		// so we must too (running such a write via stmt.run() would silently
		// drop the echoed rows). The `\bRETURNING\b` test is a heuristic: a
		// RETURNING substring inside a string literal is a false positive, but a
		// harmless one — stmt.all() still executes the statement, and rowsWritten
		// is gated on it being a write (below), so a misdetected read reports 0.
		const trimmed = stripLeadingComments(query).toUpperCase()
		const yieldsRows = trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA')
		const hasReturning = /\bRETURNING\b/.test(trimmed)

		if (yieldsRows || hasReturning) {
			const rows = stmt.all(...bindings) as Record<string, unknown>[]
			const columnNames = (stmt.columnNames as string[]) ?? []
			const rawRows = rows.map((row) => columnNames.map((col) => row[col]))
			// A RETURNING write still mutates rows: report changes() as written.
			// A real RETURNING clause only exists on INSERT/UPDATE/DELETE — which may
			// be CTE-wrapped (`WITH … DELETE … RETURNING`, which starts with WITH) —
			// so we can't gate on the leading keyword. SELECT/PRAGMA can never modify
			// rows, so attribute changes() to any RETURNING statement that isn't one
			// of those plain reads.
			const isPlainRead = trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')
			const rowsWritten = hasReturning && !isPlainRead
				? (db.query('SELECT changes() as c').get() as { c: number }).c
				: 0
			// rowsRead is an approximation. workerd derives it from libSQL's
			// LIBSQL_STMTSTATUS_ROWS_READ counter — rows physically scanned from
			// tables/indexes (its billing metric), which is neither the returned-row
			// count nor 0 for a RETURNING write. Stock bun:sqlite exposes no such
			// counter, so we report the returned-row count as the closest stand-in.
			return new SqlStorageCursor(rows, rawRows, columnNames, rows.length, rowsWritten)
		} else {
			stmt.run(...bindings)
			const changes = db.query('SELECT changes() as c').get() as { c: number }
			return new SqlStorageCursor([], [], [], 0, changes.c)
		}
	}

	get databaseSize(): number {
		if (!this._dbPath) {
			const db = this._getDb()
			const row = db.query('SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()').get() as { size: number } | null
			return row?.size ?? 0
		}
		try {
			return statSync(this._dbPath).size
		} catch {
			return 0
		}
	}
}

// --- WebSocket support ---

export class WebSocketRequestResponsePair {
	readonly request: string
	readonly response: string

	constructor(request: string, response: string) {
		this.request = request
		this.response = response
	}
}

/** Options accepted by DO storage methods — all are no-ops in dev */
interface StorageOptions {
	allowConcurrency?: boolean
	allowUnconfirmed?: boolean
	noCache?: boolean
}

/** Configurable limits for Durable Objects */
export interface DurableObjectLimits {
	maxTagsPerWebSocket?: number
	maxTagLength?: number
	maxConcurrentWebSockets?: number
	maxAutoResponseLength?: number
	/** Eviction timeout in ms. Idle instances are evicted after this time. 0 = disabled. Default: 120000 */
	evictionTimeoutMs?: number
}

const DO_DEFAULTS: Required<DurableObjectLimits> = {
	maxTagsPerWebSocket: 10,
	maxTagLength: 256,
	maxConcurrentWebSockets: 32_768,
	maxAutoResponseLength: 2048,
	evictionTimeoutMs: 120_000,
}

// --- Storage ---

/**
 * Synchronous KV API for Durable Object storage.
 * Uses the same `do_storage` table as the async API.
 */
export class SyncKV {
	private db: Database
	private namespace: string
	private id: string

	constructor(db: Database, namespace: string, id: string) {
		this.db = db
		this.namespace = namespace
		this.id = id
	}

	get(key: string): unknown {
		const row = this.db
			.query('SELECT value FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.get(this.namespace, this.id, key) as { value: string } | null
		if (!row) return undefined
		return JSON.parse(row.value)
	}

	put(key: string, value: unknown): void {
		beforeWrite(this.db)
		this.db
			.query('INSERT OR REPLACE INTO do_storage (namespace, id, key, value) VALUES (?, ?, ?, ?)')
			.run(this.namespace, this.id, key, JSON.stringify(value))
	}

	delete(key: string): boolean {
		beforeWrite(this.db)
		const existing = this.db
			.query('SELECT 1 FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.get(this.namespace, this.id, key)
		this.db
			.query('DELETE FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.run(this.namespace, this.id, key)
		return existing !== null
	}

	*list(
		options?: { prefix?: string; start?: string; startAfter?: string; end?: string; limit?: number; reverse?: boolean },
	): Iterable<[string, unknown]> {
		const prefix = options?.prefix ?? ''
		const limit = options?.limit ?? 1000
		const reverse = options?.reverse ?? false

		let sql = 'SELECT key, value FROM do_storage WHERE namespace = ? AND id = ?'
		const params: (string | number)[] = [this.namespace, this.id]

		if (prefix) {
			sql += ' AND key LIKE ?'
			const escaped = prefix.replace(/%/g, '\\%').replace(/_/g, '\\_')
			params.push(escaped + '%')
			sql += " ESCAPE '\\'"
		}

		if (options?.startAfter) {
			sql += ' AND key > ?'
			params.push(options.startAfter)
		} else if (options?.start) {
			sql += ' AND key >= ?'
			params.push(options.start)
		}

		if (options?.end) {
			sql += ' AND key < ?'
			params.push(options.end)
		}

		sql += ` ORDER BY key ${reverse ? 'DESC' : 'ASC'} LIMIT ?`
		params.push(limit)

		const rows = this.db.query(sql).all(...params) as { key: string; value: string }[]
		for (const row of rows) {
			yield [row.key, JSON.parse(row.value)]
		}
	}
}

/** workerd's kj::Date bounds: the time in nanoseconds must fit a signed 64-bit integer. */
const MAX_DATE_NANOS = 2 ** 63

/**
 * Parses a `setAlarm()` argument into whole epoch milliseconds, throwing the same TypeErrors as workerd
 * (`DateWrapper::tryUnwrap` + `toKjDate`, then the `<= 0` check in `setAlarm`).
 */
function parseAlarmTime(value: unknown, owner: 'DurableObjectStorage' | 'DurableObjectTransaction'): number {
	let millis: number
	// V8 IsDate() + ValueOf(): brand-checked, so cross-realm Dates pass and a getTime() override is ignored.
	if (types.isDate(value)) millis = Date.prototype.getTime.call(value)
	else if (typeof value === 'number') millis = value
	else throw new TypeError(`Failed to execute 'setAlarm' on '${owner}': parameter 1 is not of type 'date'.`)
	if (!Number.isFinite(millis)) throw new TypeError('The value cannot be converted because it is not a valid Date.')
	const nanos = millis * 1_000_000
	if (nanos >= MAX_DATE_NANOS) throw new TypeError("This API doesn't support dates after 2189.")
	if (nanos <= -MAX_DATE_NANOS) throw new TypeError("This API doesn't support dates before 1687.")
	// toKjDate truncates to whole milliseconds (static_cast<int64_t>).
	const time = Math.trunc(millis)
	if (time <= 0) throw new TypeError('setAlarm() cannot be called with an alarm time <= 0')
	return time
}

export class SqliteDurableObjectStorage {
	private db: Database
	private namespace: string
	private id: string
	private _sql: SqlStorage | null = null
	private _dataDir: string | null = null
	private _kv: SyncKV | null = null

	constructor(db: Database, namespace: string, id: string, dataDir?: string, private compatibility = legacyCompatibility) {
		this.db = db
		this.namespace = namespace
		this.id = id
		this._dataDir = dataDir ?? null
	}

	get kv(): SyncKV {
		if (!this._kv) {
			this._kv = new SyncKV(this.db, this.namespace, this.id)
		}
		return this._kv
	}

	get sql(): SqlStorage {
		if (!this._sql) {
			const dbPath = this._dataDir
				? join(this._dataDir, 'do-sql', this.namespace, `${this.id}.sqlite`)
				: null
			this._sql = new SqlStorage(dbPath, this.namespace, this.id)
		}
		return this._sql
	}

	async get<T = unknown>(key: string, options?: StorageOptions): Promise<T | undefined>
	async get<T = unknown>(keys: string[], options?: StorageOptions): Promise<Map<string, T>>
	async get<T = unknown>(keyOrKeys: string | string[], _options?: StorageOptions): Promise<T | undefined | Map<string, T>> {
		if (Array.isArray(keyOrKeys)) {
			if (keyOrKeys.length === 0) return new Map<string, T>()
			const placeholders = keyOrKeys.map(() => '?').join(', ')
			const rows = this.db
				.query(`SELECT key, value FROM do_storage WHERE namespace = ? AND id = ? AND key IN (${placeholders})`)
				.all(this.namespace, this.id, ...keyOrKeys) as { key: string; value: string }[]
			const result = new Map<string, T>()
			for (const row of rows) {
				result.set(row.key, JSON.parse(row.value) as T)
			}
			return result
		}
		const row = this.db
			.query('SELECT value FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.get(this.namespace, this.id, keyOrKeys) as { value: string } | null
		if (!row) return undefined
		return JSON.parse(row.value) as T
	}

	async put(key: string, value: unknown, options?: StorageOptions): Promise<void>
	async put(entries: Record<string, unknown>, options?: StorageOptions): Promise<void>
	async put(keyOrEntries: string | Record<string, unknown>, valueOrOptions?: unknown, _options?: StorageOptions): Promise<void> {
		beforeWrite(this.db)
		if (typeof keyOrEntries === 'string') {
			this.db
				.query('INSERT OR REPLACE INTO do_storage (namespace, id, key, value) VALUES (?, ?, ?, ?)')
				.run(this.namespace, this.id, keyOrEntries, JSON.stringify(valueOrOptions))
		} else {
			const stmt = this.db.query(
				'INSERT OR REPLACE INTO do_storage (namespace, id, key, value) VALUES (?, ?, ?, ?)',
			)
			runInTransaction(this.db, () => {
				for (const [k, v] of Object.entries(keyOrEntries)) {
					stmt.run(this.namespace, this.id, k, JSON.stringify(v))
				}
			})
		}
	}

	async delete(key: string, options?: StorageOptions): Promise<boolean>
	async delete(keys: string[], options?: StorageOptions): Promise<number>
	async delete(keyOrKeys: string | string[], _options?: StorageOptions): Promise<boolean | number> {
		beforeWrite(this.db)
		if (Array.isArray(keyOrKeys)) {
			if (keyOrKeys.length === 0) return 0
			// Count existing keys first
			const placeholders = keyOrKeys.map(() => '?').join(', ')
			const countRow = this.db
				.query(`SELECT COUNT(*) as c FROM do_storage WHERE namespace = ? AND id = ? AND key IN (${placeholders})`)
				.get(this.namespace, this.id, ...keyOrKeys) as { c: number }
			const count = countRow.c
			this.db
				.query(`DELETE FROM do_storage WHERE namespace = ? AND id = ? AND key IN (${placeholders})`)
				.run(this.namespace, this.id, ...keyOrKeys)
			return count
		}
		const existing = this.db
			.query('SELECT 1 FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.get(this.namespace, this.id, keyOrKeys)
		this.db
			.query('DELETE FROM do_storage WHERE namespace = ? AND id = ? AND key = ?')
			.run(this.namespace, this.id, keyOrKeys)
		return existing !== null
	}

	async deleteAll(_options?: StorageOptions): Promise<void> {
		// Shared-connection transactions must not roll back deletion after its scheduler cancellation has escaped.
		if (isInTransaction(this.db)) throw new Error('Cannot call deleteAll() within a transaction')
		const deleteAlarm = this.compatibility.deleteAllDeletesAlarm === 'enabled'
		this.db.transaction(() => {
			this.db.query('DELETE FROM do_storage WHERE namespace = ? AND id = ?').run(this.namespace, this.id)
			if (deleteAlarm) {
				this.db.query('DELETE FROM do_alarms WHERE namespace = ? AND id = ?').run(this.namespace, this.id)
			}
		})()
		// workerd keeps KV and SQL in one database and deleteAll() resets it, dropping every SQL table too.
		this.sql._reset()
		if (deleteAlarm) {
			this._alarmRun = null
			this._onAlarmSet?.(null)
		}
	}

	/** @internal Retained state follows the owning executor's hot-reloaded configuration. */
	_setCompatibility(compatibility: CompatibilitySelection): void {
		this.compatibility = compatibility
	}

	async list(
		options?: { prefix?: string; start?: string; startAfter?: string; end?: string; limit?: number; reverse?: boolean },
	): Promise<Map<string, unknown>> {
		const prefix = options?.prefix ?? ''
		const limit = options?.limit ?? 1000
		const reverse = options?.reverse ?? false

		let sql = 'SELECT key, value FROM do_storage WHERE namespace = ? AND id = ?'
		const params: (string | number)[] = [this.namespace, this.id]

		if (prefix) {
			sql += ' AND key LIKE ?'
			// Escape % and _ in prefix for LIKE, then append %
			const escaped = prefix.replace(/%/g, '\\%').replace(/_/g, '\\_')
			params.push(escaped + '%')
			sql += " ESCAPE '\\'"
		}

		if (options?.startAfter) {
			sql += ' AND key > ?'
			params.push(options.startAfter)
		} else if (options?.start) {
			sql += ' AND key >= ?'
			params.push(options.start)
		}

		if (options?.end) {
			sql += ' AND key < ?'
			params.push(options.end)
		}

		sql += ` ORDER BY key ${reverse ? 'DESC' : 'ASC'} LIMIT ?`
		params.push(limit)

		const rows = this.db.query(sql).all(...params) as { key: string; value: string }[]
		const result = new Map<string, unknown>()
		for (const row of rows) {
			result.set(row.key, JSON.parse(row.value))
		}
		return result
	}

	async sync(): Promise<void> {
		// No-op in dev — in production this flushes the write buffer
	}

	/**
	 * Like workerd's SQLite-backed storage: the closure runs inside a savepoint, a
	 * transaction() started from inside it nests as a further savepoint, and a thrown
	 * error or `txn.rollback()` undoes KV, SQL and alarm writes made in it.
	 */
	async transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
		const outer = openAsyncTransactions.getStore() ?? []
		const nested = outer.some(frame => frame.active && frame.db === this.db)
		const unlock = nested ? null : await acquireDbTxnLock(this.db)
		const frame: AsyncTransactionFrame = { db: this.db, active: true }
		try {
			const savepoint = this._openSavepoint(true)
			const txn = new DurableObjectTransaction(this, () => this._rollback(savepoint))
			try {
				const result = await openAsyncTransactions.run([...outer, frame], () => closure(txn))
				if (!txn.rolledBack) savepoint.commit()
				return result
			} catch (e) {
				txn.rollback()
				throw e
			}
		} finally {
			frame.active = false
			unlock?.()
		}
	}

	/** Runs `callback` in a savepoint; nested calls nest, and a throw rolls back KV, SQL and alarm writes. */
	transactionSync<T>(callback: () => T): T {
		const savepoint = this._openSavepoint()
		try {
			const result = callback()
			savepoint.commit()
			return result
		} catch (e) {
			this._rollback(savepoint)
			throw e
		}
	}

	/** workerd keeps KV, SQL and the alarm in one database; here they live in two, so a savepoint spans both. */
	private _openSavepoint(onFirstWrite = false): StorageSavepoint {
		return new StorageSavepoint(this.db, this.sql._getDb(), onFirstWrite, this._alarmVersion, this._alarmRun, this._currentRun)
	}

	private _rollback(savepoint: StorageSavepoint): void {
		savepoint.rollback()
		// The alarm scheduler was told about the rolled-back setAlarm()/deleteAlarm() — resync it.
		if (savepoint.alarmVersion !== this._alarmVersion) {
			this._alarmVersion++
			// A run that began after the savepoint handles the alarm that the rollback brings back.
			this._alarmRun = this._currentRun === savepoint.currentRun ? savepoint.alarmRun : this._currentRun
			this._onAlarmSet?.(this._readAlarm())
			const run = this._alarmRun
			// Its handler finished while the transaction was open, so nobody else deletes the alarm that came back.
			if (run?.succeeded) {
				deleteFiredAlarm(this.db, this.namespace, this.id, run.time, () => this._alarmRun === run).catch((e: unknown) => persistError(e, 'alarm'))
			}
		}
	}

	// --- Alarm methods ---

	private _onAlarmSet?: (scheduledTime: number | null) => void
	/** Bumped on every alarm write, so a rollback knows whether the scheduler needs a resync. */
	private _alarmVersion = 0

	/** The alarm being handled, until it is deleted, set or its handler fails. */
	private _alarmRun: AlarmRun | null = null
	/** The latest run, also after its alarm was set or deleted: a rollback can bring that alarm back. */
	private _currentRun: AlarmRun | null = null

	/** @internal Marks the alarm stored for `time` as being handled by an earlier executor of this object. */
	_setRunningAlarm(time: number): void {
		this._currentRun = { time, active: true, succeeded: false }
		this._alarmRun = this._currentRun
	}

	/**
	 * @internal Runs the handler of the alarm stored for `time`. As in workerd, `getAlarm()` reports no alarm meanwhile, but
	 * the stored one is deleted only after the handler succeeds: a process that ends before that runs it again after a restart.
	 */
	async _runAlarm(time: number | null, handler: () => Promise<void>): Promise<void> {
		const run: AlarmRun = { time, active: true, succeeded: false }
		this._currentRun = run
		// An alarm set since this one fired stays.
		if (this._storedAlarm() === time) this._alarmRun = run
		try {
			await handler()
			run.succeeded = true
			if (this._alarmRun === run) await deleteFiredAlarm(this.db, this.namespace, this.id, time, () => this._alarmRun === run)
			if (this._alarmRun === run) {
				this._alarmVersion++
				this._alarmRun = null
			}
		} finally {
			run.active = false
		}
	}

	/** @internal Register callback for when alarm is set/deleted */
	_setAlarmCallback(cb: (scheduledTime: number | null) => void) {
		this._onAlarmSet = cb
	}

	async getAlarm(_options?: StorageOptions): Promise<number | null> {
		return this._readAlarm()
	}

	private _readAlarm(): number | null {
		const time = this._storedAlarm()
		const run = this._alarmRun
		return (run?.active || run?.succeeded) && run.time === time ? null : time
	}

	private _storedAlarm(): number | null {
		const row = this.db
			.query('SELECT alarm_time FROM do_alarms WHERE namespace = ? AND id = ?')
			.get(this.namespace, this.id) as { alarm_time: number } | null
		return row ? row.alarm_time : null
	}

	async setAlarm(scheduledTime: number | Date, _options?: StorageOptions): Promise<void> {
		const time = parseAlarmTime(scheduledTime, 'DurableObjectStorage')
		beforeWrite(this.db)
		this.db
			.query('INSERT OR REPLACE INTO do_alarms (namespace, id, alarm_time) VALUES (?, ?, ?)')
			.run(this.namespace, this.id, time)
		this._alarmVersion++
		this._alarmRun = null
		this._onAlarmSet?.(time)
	}

	async deleteAlarm(_options?: StorageOptions): Promise<void> {
		beforeWrite(this.db)
		this.db
			.query('DELETE FROM do_alarms WHERE namespace = ? AND id = ?')
			.run(this.namespace, this.id)
		this._alarmVersion++
		this._alarmRun = null
		this._onAlarmSet?.(null)
	}
}

interface AlarmRun {
	/** The stored alarm that fired; null when the dashboard triggered the handler without one. */
	time: number | null
	active: boolean
	/** The handler finished: the alarm is handled, even when a rollback brings its row back. */
	succeeded: boolean
}

/** How long to wait after a locked database; `busy_timeout` has already passed by then. */
const ALARM_LOCK_RETRY_MS = 1000

/**
 * Deletes the alarm stored for `time`, waiting for a lock and for a transaction that would take the deletion back when it
 * rolls back. An alarm set meanwhile stays; `wanted` is asked again after every wait.
 */
async function deleteFiredAlarm(db: Database, namespace: string, id: string, time: number | null, wanted: () => boolean): Promise<void> {
	const unlock = await acquireDbTxnLock(db)
	try {
		while (wanted()) {
			try {
				db.query('DELETE FROM do_alarms WHERE namespace = ? AND id = ? AND alarm_time = ?').run(namespace, id, time)
				return
			} catch (e) {
				if (!isDatabaseLocked(e)) throw e
			}
			await Bun.sleep(ALARM_LOCK_RETRY_MS)
		}
	} finally {
		unlock()
	}
}

/** A savepoint on the KV and the SQL connection, committed or rolled back together. */
class StorageSavepoint {
	private readonly kv: OpenTransaction
	private readonly sql: OpenTransaction

	/** With `onFirstWrite` each connection takes its write lock at its first write, for a `transaction()` that may await. */
	constructor(
		kvDb: Database,
		sqlDb: Database,
		onFirstWrite: boolean,
		readonly alarmVersion: number,
		readonly alarmRun: AlarmRun | null,
		readonly currentRun: AlarmRun | null,
	) {
		const open = onFirstWrite ? openTransactionOnFirstWrite : openTransaction
		this.kv = open(kvDb)
		try {
			this.sql = open(sqlDb)
		} catch (e) {
			this.kv.rollback()
			throw e
		}
	}

	/** SQL goes first: a deferred foreign key violation fails its commit, and both can still be rolled back. */
	commit(): void {
		this.sql.commit()
		this.kv.commit()
	}

	rollback(): void {
		this.kv.rollback()
		this.sql.rollback()
	}
}

interface AsyncTransactionFrame {
	db: Database
	/** Cleared when the transaction ends, so work the closure left running doesn't count as nested. */
	active: boolean
}

/** The async transactions open in the current async call chain, outermost first. */
const openAsyncTransactions = new AsyncLocalStorage<AsyncTransactionFrame[]>()

/** The `txn` handed to a `storage.transaction()` closure (workerd's `DurableObjectTransaction`). */
export class DurableObjectTransaction {
	private _rolledBack = false

	constructor(private readonly storage: SqliteDurableObjectStorage, private readonly rollbackSavepoint: () => void) {}

	get rolledBack(): boolean {
		return this._rolledBack
	}

	/** Undo every write made in this transaction; later operations on `txn` throw. */
	rollback(): void {
		if (this._rolledBack) return
		this._rolledBack = true
		this.rollbackSavepoint()
	}

	private _live(op: string): SqliteDurableObjectStorage {
		if (this._rolledBack) throw new Error(`Cannot ${op} on rolled back transaction`)
		return this.storage
	}

	async get<T = unknown>(key: string, options?: StorageOptions): Promise<T | undefined>
	async get<T = unknown>(keys: string[], options?: StorageOptions): Promise<Map<string, T>>
	async get<T = unknown>(keyOrKeys: string | string[], options?: StorageOptions): Promise<T | undefined | Map<string, T>> {
		const storage = this._live('get')
		return Array.isArray(keyOrKeys) ? storage.get<T>(keyOrKeys, options) : storage.get<T>(keyOrKeys, options)
	}

	async put(key: string, value: unknown, options?: StorageOptions): Promise<void>
	async put(entries: Record<string, unknown>, options?: StorageOptions): Promise<void>
	async put(keyOrEntries: string | Record<string, unknown>, valueOrOptions?: unknown, options?: StorageOptions): Promise<void> {
		const storage = this._live('put')
		return typeof keyOrEntries === 'string' ? storage.put(keyOrEntries, valueOrOptions, options) : storage.put(keyOrEntries, options)
	}

	async delete(key: string, options?: StorageOptions): Promise<boolean>
	async delete(keys: string[], options?: StorageOptions): Promise<number>
	async delete(keyOrKeys: string | string[], options?: StorageOptions): Promise<boolean | number> {
		const storage = this._live('delete')
		return Array.isArray(keyOrKeys) ? storage.delete(keyOrKeys, options) : storage.delete(keyOrKeys, options)
	}

	deleteAll(): never {
		throw new Error('Cannot call deleteAll() within a transaction')
	}

	async list(options?: Parameters<SqliteDurableObjectStorage['list']>[0]): Promise<Map<string, unknown>> {
		return this._live('list').list(options)
	}

	async getAlarm(options?: StorageOptions): Promise<number | null> {
		return this._live('getAlarm').getAlarm(options)
	}

	async setAlarm(scheduledTime: number | Date, options?: StorageOptions): Promise<void> {
		// workerd converts the argument before the method runs, so a bad time wins over a finished transaction.
		const time = parseAlarmTime(scheduledTime, 'DurableObjectTransaction')
		return this._live('setAlarm').setAlarm(time, options)
	}

	async deleteAlarm(options?: StorageOptions): Promise<void> {
		return this._live('deleteAlarm').deleteAlarm(options)
	}
}

// --- ID ---

export class DurableObjectIdImpl {
	readonly name?: string

	constructor(readonly id: string, name?: string) {
		this.name = name
	}

	toString() {
		return this.id
	}

	equals(other: DurableObjectIdImpl): boolean {
		return this.id === other.id
	}
}

/** Deterministic id from name. Shared by the in-process namespace and the thread-mode proxy. */
export function hashIdFromName(name: string): string {
	const hasher = new Bun.CryptoHasher('sha256')
	hasher.update(name)
	return hasher.digest('hex')
}

/** Random id in the 64-hex-digit shape of Cloudflare's `newUniqueId`. */
export function randomUniqueIdHex(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
}

/**
 * `idFromString`: accept only hex ids, as workerd does, so an id can never act as a path.
 * Lopata 0.31 and older minted 32-digit ids from `newUniqueId()`; those still parse.
 */
export function durableObjectIdFromString(id: string): DurableObjectIdImpl {
	if (!/^(?:[0-9a-f]{64}|[0-9a-f]{32})$/i.test(id)) throw new TypeError('Invalid Durable Object ID: must be 64 hex digits')
	return new DurableObjectIdImpl(id.toLowerCase())
}

// --- State ---

interface AcceptedWebSocket {
	ws: WebSocket
	tags: string[]
	autoResponseTimestamp: Date | null
}

export class DurableObjectStateImpl {
	readonly id: DurableObjectIdImpl
	readonly storage: SqliteDurableObjectStorage
	container?: ContainerContext
	private _concurrencyGate: Promise<void> | null = null
	private _acceptedWebSockets: Set<AcceptedWebSocket> = new Set()
	private _autoResponsePair: WebSocketRequestResponsePair | null = null
	private _hibernatableTimeout: number | null = null
	private _limits: Required<DurableObjectLimits>
	private _instanceResolver: (() => DurableObjectBase | null) | null = null
	private _activeRequests = 0
	private _aborted = false
	private _abortReason: string | undefined
	private _abortPolicy?: DOAbortPolicy
	private _onAbort?: (policy: DOAbortPolicy) => void

	/** @internal Container executors keep the eviction-only abort lifecycle. */
	_setAbortCallback(callback: (policy: DOAbortPolicy) => void): void {
		this._onAbort = callback
	}

	constructor(
		id: DurableObjectIdImpl,
		db: Database,
		namespace: string,
		dataDir?: string,
		limits?: DurableObjectLimits,
		compatibility = legacyCompatibility,
	) {
		this.id = id
		this.storage = new SqliteDurableObjectStorage(db, namespace, id.toString(), dataDir, compatibility)
		this._limits = { ...DO_DEFAULTS, ...limits }
	}

	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		let resolve: () => void
		this._concurrencyGate = new Promise<void>(r => {
			resolve = r
		})
		return callback().finally(() => {
			this._concurrencyGate = null
			resolve!()
		})
	}

	/** @internal Wait until blockConcurrencyWhile completes */
	async _waitForReady(): Promise<void> {
		while (this._concurrencyGate) {
			await this._concurrencyGate
		}
	}

	/** @internal Whether blockConcurrencyWhile is active */
	_isBlocked(): boolean {
		return this._concurrencyGate !== null
	}

	/** @internal Whether there are active requests in the queue */
	_hasActiveRequests(): boolean {
		return this._activeRequests > 0
	}

	/** @internal Enter a request — waits for blockConcurrencyWhile, checks abort, increments counter. */
	async _enter(): Promise<void> {
		if (this._aborted) {
			throw new Error(this._abortReason ?? 'Durable Object has been aborted')
		}
		await this._waitForReady()
		if (this._aborted) {
			throw new Error(this._abortReason ?? 'Durable Object has been aborted')
		}
		this._activeRequests++
	}

	/** @internal Exit a request — decrements counter. */
	_exit(): void {
		this._activeRequests--
	}

	/**
	 * Abort the Durable Object instance. Rejects all queued requests and
	 * marks the instance for eviction so it will be re-created fresh on next access.
	 */
	abort(reason?: string, options?: { retryAlarm?: boolean }): void {
		if (this._abortPolicy) throw new Error(this._abortPolicy.reason)
		this._aborted = true
		this._abortReason = reason ?? 'Durable Object reset by abort()'
		if (!this._onAbort) return
		this._abortPolicy = { reason: this._abortReason, retryAlarm: options?.retryAlarm ?? true }
		this._onAbort(this._abortPolicy)
		throw new Error(this._abortReason)
	}

	/** @internal Check if this state has been aborted */
	_isAborted(): boolean {
		return this._aborted
	}

	/** @internal Set the instance resolver for WebSocket handler delegation */
	_setInstanceResolver(resolver: () => DurableObjectBase | null) {
		this._instanceResolver = resolver
	}

	/** @internal Get the DO instance via resolver */
	_resolveInstance(): DurableObjectBase | null {
		return this._instanceResolver?.() ?? null
	}

	/** `ctx.exports` — loopback bindings to this worker's own exports. */
	get exports(): Record<string, unknown> {
		return globalExports
	}

	waitUntil(_promise: Promise<unknown>) {
		// no-op in dev
	}

	// --- WebSocket Hibernation API ---

	acceptWebSocket(ws: WebSocket, tags?: string[]): void {
		const tagList = tags ?? []
		if (tagList.length > this._limits.maxTagsPerWebSocket) {
			throw new Error(`Exceeded max tags per WebSocket (${this._limits.maxTagsPerWebSocket})`)
		}
		for (const tag of tagList) {
			if (tag.length > this._limits.maxTagLength) {
				throw new Error(`Tag exceeds max length of ${this._limits.maxTagLength} characters`)
			}
		}
		if (this._acceptedWebSockets.size >= this._limits.maxConcurrentWebSockets) {
			throw new Error(`Exceeded max concurrent WebSocket connections (${this._limits.maxConcurrentWebSockets})`)
		}

		if (ws instanceof CFWebSocket) ws._useHibernationDelivery()

		const entry: AcceptedWebSocket = { ws, tags: tagList, autoResponseTimestamp: null }
		this._acceptedWebSockets.add(entry)

		ws.addEventListener('message', (event: MessageEvent) => {
			const message = event.data
			// Check auto-response before delegating to handler
			if (this._autoResponsePair !== null) {
				const msgStr = typeof message === 'string' ? message : null
				if (msgStr !== null && msgStr === this._autoResponsePair.request) {
					ws.send(this._autoResponsePair.response)
					entry.autoResponseTimestamp = new Date()
					return
				}
			}
			const instance = this._resolveInstance()
			const obj = instance as unknown as Record<string, unknown>
			if (instance && typeof obj.webSocketMessage === 'function') {
				;(obj.webSocketMessage as (ws: WebSocket, message: string | ArrayBuffer) => Promise<void>).call(instance, ws, message)
			}
		})

		ws.addEventListener('close', (event: CloseEvent) => {
			this._acceptedWebSockets.delete(entry)
			const instance = this._resolveInstance()
			const obj = instance as unknown as Record<string, unknown>
			if (instance && typeof obj.webSocketClose === 'function') {
				;(obj.webSocketClose as (ws: WebSocket, code: number, reason: string, wasClean: boolean) => Promise<void>).call(
					instance,
					ws,
					event.code,
					event.reason,
					event.wasClean,
				)
			}
		})

		ws.addEventListener('error', (event: Event) => {
			const instance = this._resolveInstance()
			const obj = instance as unknown as Record<string, unknown>
			if (instance && typeof obj.webSocketError === 'function') {
				;(obj.webSocketError as (ws: WebSocket, error: unknown) => Promise<void>).call(instance, ws, event)
			}
		})
		if ('accept' in ws && typeof ws.accept === 'function') ws.accept()
	}

	getWebSockets(tag?: string): WebSocket[] {
		const results: WebSocket[] = []
		for (const entry of this._acceptedWebSockets) {
			if (tag === undefined || entry.tags.includes(tag)) {
				results.push(entry.ws)
			}
		}
		return results
	}

	getTags(ws: WebSocket): string[] {
		for (const entry of this._acceptedWebSockets) {
			if (entry.ws === ws) return entry.tags
		}
		return []
	}

	setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void {
		if (pair) {
			if (pair.request.length > this._limits.maxAutoResponseLength) {
				throw new Error(`Auto-response request exceeds max length of ${this._limits.maxAutoResponseLength} characters`)
			}
			if (pair.response.length > this._limits.maxAutoResponseLength) {
				throw new Error(`Auto-response response exceeds max length of ${this._limits.maxAutoResponseLength} characters`)
			}
		}
		this._autoResponsePair = pair ?? null
	}

	getWebSocketAutoResponse(): WebSocketRequestResponsePair | null {
		return this._autoResponsePair
	}

	getWebSocketAutoResponseTimestamp(ws: WebSocket): Date | null {
		for (const entry of this._acceptedWebSockets) {
			if (entry.ws === ws) return entry.autoResponseTimestamp
		}
		return null
	}

	setHibernatableWebSocketEventTimeout(ms?: number): void {
		this._hibernatableTimeout = ms ?? null
	}

	getHibernatableWebSocketEventTimeout(): number | null {
		return this._hibernatableTimeout
	}
}

// --- Base class ---

export class DurableObjectBase {
	ctx: DurableObjectStateImpl
	env: unknown

	constructor(ctx: DurableObjectStateImpl, env: unknown) {
		this.ctx = ctx
		this.env = env
	}
}

// --- Alarm scheduling ---

const MAX_ALARM_RETRIES = 6
/** One run of an alarm handler. */
interface AlarmAttempt {
	/** The stored alarm that fired; null when the dashboard triggered the handler without one. */
	time: number | null
	/** False while the instance is created for this attempt: its constructor still sees the alarm, as in workerd. */
	started: boolean
	/** Set when the alarm is set or deleted during the attempt. */
	changed: boolean
}

/** setTimeout overflows to 1 ms above a signed 32-bit delay. */
const MAX_TIMER_DELAY = 2 ** 31 - 1

// Properties handled specially on the stub (not forwarded as RPC)
const STUB_PROPS = new Set(['id', 'name', 'fetch'])

// --- Namespace ---

/**
 * Placeholder class handed to `ExecutorConfig.cls` for external (thread-mode)
 * namespaces. The factory in this case (`WorkerExecutorFactory`) never reads
 * `cls`; this class throws on accidental instantiation by any other factory.
 */
const _externalClassSentinel = class ExternalDurableObject {
	constructor() {
		throw new Error('Durable Object is wired in thread mode; its real class lives in the worker thread, not main.')
	}
}

export class DurableObjectNamespaceImpl {
	private _executors = new Map<string, DOExecutor>()
	/** In-flight disposals per id (container DOs only). A respawn for the same id
	 *  chains its first command on this so a fresh `docker run` doesn't race the
	 *  old container's teardown. */
	private _disposing = new Map<string, Promise<void>>()
	private _stubs = new Map<string, Record<string, unknown>>()
	private _knownIds = new Map<string, DurableObjectIdImpl>()
	private _class?: new(ctx: DurableObjectStateImpl, env: unknown) => DurableObjectBase
	private _externalClassName?: string
	/**
	 * In thread mode the real DO class isn't available on main. The user-worker
	 * introspects its prototype and reports `alarm()` presence back through the
	 * `'ready'` message; `GenerationManager` forwards it via `_setAlarmHandlerHint`.
	 * Read by `hasAlarmHandler()` when `_externalClassName` is set.
	 */
	private _externalAlarmHandler?: boolean
	private _env?: Record<string, unknown>
	private db: Database
	/** Storage key of the class's data (see doStorageKey); equals the class name for the main worker. */
	private namespaceName: string
	/** The exported class this namespace instantiates. */
	readonly className: string
	private alarmTimers = new Map<string, ReturnType<typeof setTimeout>>()
	/** Running alarm attempts by id. */
	private runningAlarms = new Map<string, AlarmAttempt>()
	private _destroyed = false
	private dataDir: string | undefined
	private limits: DurableObjectLimits | undefined
	private _lastActivity = new Map<string, number>()
	private _evictionTimer: ReturnType<typeof setInterval> | null = null
	private _evictionTimeoutMs: number
	private _containerConfig?: ContainerConfig
	private _factoryOverride?: DOExecutorFactory
	private _defaultFactory?: DOExecutorFactory
	private _generationId?: number
	private _compatibility?: CompatibilitySelection
	private clock: Clock

	constructor(
		db: Database,
		namespaceName: string,
		dataDir?: string,
		limits?: DurableObjectLimits,
		factory?: DOExecutorFactory,
		clock?: Clock,
		className = namespaceName,
	) {
		this.db = db
		this.namespaceName = namespaceName
		this.className = className
		this.dataDir = dataDir
		this.limits = limits
		this._factoryOverride = factory
		this._evictionTimeoutMs = limits?.evictionTimeoutMs ?? 120_000
		this.clock = clock ?? realClock
		if (this._evictionTimeoutMs > 0) {
			this._evictionTimer = setInterval(() => this._evictIdle(), 30_000)
		}
	}

	/** The key this namespace's data is stored under (do_* tables, do-sql directory). */
	get storageKey(): string {
		return this.namespaceName
	}

	private _getFactory(): DOExecutorFactory {
		if (this._factoryOverride) return this._factoryOverride
		if (!this._defaultFactory) {
			const { InProcessExecutorFactory } = require('./do-executor-inprocess') as typeof import('./do-executor-inprocess')
			this._defaultFactory = new InProcessExecutorFactory()
		}
		return this._defaultFactory
	}

	/** Called after worker module is loaded to wire the actual class */
	_setClass(
		cls: new(ctx: DurableObjectStateImpl, env: unknown) => DurableObjectBase,
		env: Record<string, unknown>,
		generationId?: number,
		compatibility = legacyCompatibility,
	) {
		for (const [idStr, executor] of this._executors) {
			if (executor.activeWebSocketCount() > 0 && executor.reloadClass) {
				// Hot-swap: reuse state + WebSocket connections, create new instance with new code
				executor.reloadClass(cls, env, compatibility)
			} else {
				executor.dispose().catch(() => {})
				this._executors.delete(idStr)
				this._lastActivity.delete(idStr)
			}
		}

		this._class = cls
		this._compatibility = compatibility
		this._externalClassName = undefined
		this._env = env
		this._generationId = generationId
		// Restore persisted alarms on startup
		this._restoreAlarms()
	}

	/**
	 * Thread-mode counterpart of `_setClass`: the real DO class lives in a worker
	 * thread, so main only stores the className for diagnostics and treats the
	 * namespace as wired. Must be used with an executor factory that does not
	 * need the JS class on main (e.g. `WorkerExecutorFactory`).
	 */
	_setExternalClass(className: string, env: Record<string, unknown>, generationId?: number) {
		// Thread-mode executors (the only kind that lands here) can't hot-swap their
		// class — the class lives in a Bun Worker and the only reload mechanism is
		// terminate + respawn, which is what `dispose()` does. Active WebSockets are
		// dropped along with the executor; preserving them would require a class-level
		// swap that Bun Worker can't perform without re-importing the user module.
		for (const [idStr, executor] of this._executors) {
			// Detach from the namespace first so new requests get a fresh executor on
			// the new code instead of reusing this one.
			this._executors.delete(idStr)
			this._lastActivity.delete(idStr)
			if (executor.isActive()) {
				// An old-generation request is mid-DO-call. Disposing now rejects it
				// with "Worker terminated" → 500, defeating the reload drain. Let the
				// in-flight command settle, then dispose (bounded so a hung call can't
				// keep the old worker thread alive indefinitely).
				this._disposeExecutorWhenIdle(idStr, executor)
			} else {
				this._disposeExecutor(idStr, executor)
			}
		}

		this._class = undefined
		this._compatibility = undefined
		this._externalClassName = className
		// Clear the previous generation's hint; the new generation's `'ready'` message
		// will deliver a fresh one via `_setAlarmHandlerHint`. Without this, removing
		// `alarm()` between reloads would leave `hasAlarmHandler()` reporting stale
		// `true` until the hint arrives — matching the doc comment on `hasAlarmHandler`.
		this._externalAlarmHandler = undefined
		this._env = env
		this._generationId = generationId
		this._restoreAlarms()
	}

	/** Set container config for this namespace (makes it a container namespace) */
	_setContainerConfig(config: ContainerConfig) {
		this._containerConfig = config
	}

	/**
	 * Hint for thread-mode namespaces: whether the (worker-side) DO class defines
	 * an `alarm()` handler. Called by `GenerationManager` after the worker's
	 * `'ready'` message lands. Idempotent — overwrites on each reload.
	 */
	_setAlarmHandlerHint(value: boolean) {
		this._externalAlarmHandler = value
	}

	/** @internal Restore all persisted alarms for this namespace */
	private _restoreAlarms() {
		const rows = this.db
			.query('SELECT id, alarm_time FROM do_alarms WHERE namespace = ?')
			.all(this.namespaceName) as { id: string; alarm_time: number }[]
		for (const row of rows) {
			// Its row stays until the attempt ends, which a reload does not interrupt.
			if (!this._isAlarmRunning(row.id, row.alarm_time)) this._scheduleAlarmTimer(row.id, row.alarm_time)
		}
	}

	/** @internal Schedule a timer for an alarm */
	private _scheduleAlarmTimer(idStr: string, scheduledTime: number) {
		// Clear any existing timer for this instance
		const existing = this.alarmTimers.get(idStr)
		if (existing) clearTimeout(existing)

		const delay = Math.max(0, scheduledTime - this.clock.now())
		// A far alarm waits in capped hops; each hop re-arms against the clock until the target is in range.
		if (delay > MAX_TIMER_DELAY) {
			this.alarmTimers.set(idStr, setTimeout(() => this._scheduleAlarmTimer(idStr, scheduledTime), MAX_TIMER_DELAY))
			return
		}
		this._armAlarmTimer(idStr, 0, delay)
	}

	/** @internal Fire the alarm handler on a DO instance */
	private async _fireAlarm(idStr: string, retryCount: number): Promise<void> {
		let executor: DOExecutor | null
		const attempt: AlarmAttempt = { time: null, started: false, changed: false }
		try {
			attempt.time = this._storedAlarm(idStr)
			this.runningAlarms.set(idStr, attempt)
			executor = this._getOrCreateExecutor(idStr)
			attempt.started = true
		} catch (e) {
			this.runningAlarms.delete(idStr)
			// Creating the executor writes to the database, and nobody else would fire this alarm again.
			if (!isDatabaseLocked(e)) throw e
			this._armAlarmTimer(idStr, retryCount, ALARM_LOCK_RETRY_MS)
			return
		}
		if (!executor) {
			this.runningAlarms.delete(idStr)
			return
		}

		this._lastActivity.set(idStr, this.clock.now())

		try {
			await startSpan({
				name: `do.alarm ${this.namespaceName}`,
				kind: 'server',
				attributes: {
					'do.namespace': this.namespaceName,
					'do.id': idStr,
					'do.alarm.retryCount': retryCount,
					...(this._generationId != null ? { 'lopata.generation_id': this._generationId } : {}),
				},
			}, () => executor.executeAlarm(retryCount, attempt.time))
		} catch (e) {
			// Teardown rejects the running attempt; a destroyed namespace must not reschedule it or touch the (possibly closed) db.
			if (this._destroyed) return
			persistError(e, 'alarm')
			// An alarm set or deleted during the attempt wins over its retry, unless a transaction took that back.
			const stored = this._storedAlarm(idStr)
			if (attempt.changed && (stored === null || stored !== attempt.time)) return
			if (executor.getAbortPolicy?.()?.retryAlarm === false || retryCount >= MAX_ALARM_RETRIES) {
				await deleteFiredAlarm(this.db, this.namespaceName, idStr, attempt.time, () => !this._destroyed)
				return
			}
			// Exponential backoff: 1s, 2s, 4s, 8s, 16s, 32s
			const backoffMs = Math.pow(2, retryCount) * 1000
			this._armAlarmTimer(idStr, retryCount + 1, backoffMs)
			try {
				this.db
					.query('INSERT OR REPLACE INTO do_alarms (namespace, id, alarm_time) VALUES (?, ?, ?)')
					.run(this.namespaceName, idStr, this.clock.now() + backoffMs)
			} catch (e) {
				// The timer is set and the stored alarm keeps its old time, so a restart fires it too.
				if (!isDatabaseLocked(e)) throw e
			}
		} finally {
			if (this.runningAlarms.get(idStr) === attempt) this.runningAlarms.delete(idStr)
		}
	}

	private _armAlarmTimer(idStr: string, retryCount: number, delayMs: number): void {
		clearTimeout(this.alarmTimers.get(idStr))
		const timer = setTimeout(() => {
			this.alarmTimers.delete(idStr)
			this._fireAlarm(idStr, retryCount)
		}, delayMs)
		this.alarmTimers.set(idStr, timer)
	}

	/** Whether the alarm stored for `time` is being handled right now. */
	private _isAlarmRunning(idStr: string, time: number): boolean {
		return this.runningAlarms.get(idStr)?.time === time
	}

	private _storedAlarm(idStr: string): number | null {
		const row = this.db
			.query<{ alarm_time: number }, [string, string]>('SELECT alarm_time FROM do_alarms WHERE namespace = ? AND id = ?')
			.get(this.namespaceName, idStr)
		return row ? row.alarm_time : null
	}

	private _markAlarmChanged(idStr: string): void {
		const attempt = this.runningAlarms.get(idStr)
		if (attempt) attempt.changed = true
	}

	/** @internal Get or create a DO executor by id string */
	private _getOrCreateExecutor(idStr: string, doId?: DurableObjectIdImpl): DOExecutor | null {
		const existing = this._executors.get(idStr)
		if (existing) {
			// A crashed or aborted instance is dropped so the access below
			// recreates a fresh one instead of posting to a dead executor.
			if (!existing.isDisposed?.() && !existing.isAborted()) return existing
			this._disposeExecutor(idStr, existing)
			this._executors.delete(idStr)
			this._lastActivity.delete(idStr)
		}
		if (!this._isWired()) return null

		// Use provided doId, or look up known id (preserves name after eviction), or create new
		const id = doId ?? this._knownIds.get(idStr) ?? new DurableObjectIdImpl(idStr)
		if (doId) this._knownIds.set(idStr, doId)

		// Register instance in do_instances table
		this.db
			.query('INSERT OR IGNORE INTO do_instances (namespace, id, name) VALUES (?, ?, ?)')
			.run(this.namespaceName, idStr, id.name ?? null)

		const attempt = this.runningAlarms.get(idStr)
		const executor = this._getFactory().create({
			compatibility: this._compatibility,
			id,
			db: this.db,
			namespaceName: this.namespaceName,
			className: this.className,
			cls: this._class ?? (_externalClassSentinel as any),
			env: this._env ?? {},
			dataDir: this.dataDir,
			limits: this.limits,
			containerConfig: this._containerConfig,
			// Serialize a respawn behind the prior executor's container teardown
			// (container DOs only — see `_disposing`).
			_priorDisposal: this._containerConfig ? this._disposing.get(idStr) : undefined,
			_runningAlarm: attempt?.started && attempt.time !== null ? attempt.time : undefined,
			onAlarmSet: (time) => {
				this._markAlarmChanged(idStr)
				if (time === null) {
					const t = this.alarmTimers.get(idStr)
					if (t) clearTimeout(t)
					this.alarmTimers.delete(idStr)
				} else {
					this._scheduleAlarmTimer(idStr, time)
				}
			},
		})

		this._executors.set(idStr, executor)
		this._lastActivity.set(idStr, this.clock.now())
		return executor
	}

	/**
	 * @internal Dispose an executor and, for container DOs, record the disposal so a
	 * respawn for the same id can wait for the old container's teardown (`docker rm`)
	 * to finish before its own `docker run` — otherwise the teardown can race and
	 * `docker rm -f` the freshly started replacement. Non-container DOs skip the
	 * tracking (dispose is fast and there's no shared Docker name to collide on).
	 */
	private _disposeExecutor(idStr: string, executor: DOExecutor): Promise<void> {
		const p = executor.dispose().catch(() => {})
		if (this._containerConfig) {
			this._disposing.set(idStr, p)
			void p.finally(() => {
				if (this._disposing.get(idStr) === p) this._disposing.delete(idStr)
			})
		}
		return p
	}

	/**
	 * @internal Dispose an executor detached from the namespace (during reload swap)
	 * once its in-flight command settles, so an old-generation request mid-DO-call
	 * isn't rejected with "Worker terminated". Polls `isActive()`; bounded (≈10s) so
	 * a hung command can't keep the old worker thread alive indefinitely.
	 */
	private _disposeExecutorWhenIdle(idStr: string, executor: DOExecutor, attemptsLeft = 200): void {
		// Container DOs: register the future teardown EAGERLY. The actual
		// `docker rm` only starts once the poll ends, but a respawn for this id
		// created mid-poll must already find a `_disposing` entry to serialize
		// behind (`_priorDisposal`) — otherwise the deferred teardown can
		// `docker rm` the very container the fresh executor adopted by name.
		if (this._containerConfig && !this._disposing.has(idStr)) {
			let settle: () => void = () => {}
			const gate = new Promise<void>(resolve => {
				settle = resolve
			})
			this._disposing.set(idStr, gate)
			void gate.then(() => {
				// `_disposeExecutor` replaces the entry with its own promise at poll
				// end; only clean up if ours is still the registered one.
				if (this._disposing.get(idStr) === gate) this._disposing.delete(idStr)
			})
			this._pollThenDispose(idStr, executor, attemptsLeft, settle)
			return
		}
		this._pollThenDispose(idStr, executor, attemptsLeft)
	}

	private _pollThenDispose(idStr: string, executor: DOExecutor, attemptsLeft: number, onSettled?: () => void): void {
		if (!executor.isActive() || attemptsLeft <= 0) {
			void this._disposeExecutor(idStr, executor).then(onSettled)
			return
		}
		setTimeout(() => this._pollThenDispose(idStr, executor, attemptsLeft - 1, onSettled), 50)
	}

	/** @internal Evict idle executors */
	private _evictIdle() {
		const now = this.clock.now()
		for (const [idStr, lastActivity] of this._lastActivity) {
			const executor = this._executors.get(idStr)
			if (!executor) continue
			// Drop dead executors (crashed Worker) immediately so they don't linger.
			if (executor.isDisposed?.()) {
				this._disposeExecutor(idStr, executor)
				this._executors.delete(idStr)
				this._lastActivity.delete(idStr)
				continue
			}
			// Evict aborted instances immediately (once they have no active requests)
			if (executor.isAborted() && !executor.isActive()) {
				this._disposeExecutor(idStr, executor)
				this._executors.delete(idStr)
				this._lastActivity.delete(idStr)
				continue
			}
			if (now - lastActivity < this._evictionTimeoutMs) continue
			if (executor.isBlocked()) continue
			if (executor.isActive()) continue
			if (executor.activeWebSocketCount() > 0) continue
			// Evict
			this._disposeExecutor(idStr, executor)
			this._executors.delete(idStr)
			this._lastActivity.delete(idStr)
			// _knownIds and alarmTimers survive eviction
		}
	}

	/** @internal Clear all in-memory alarm timers (alarms persist in DB for new generation to restore) */
	clearAlarmTimers(): void {
		for (const timer of this.alarmTimers.values()) clearTimeout(timer)
		this.alarmTimers.clear()
	}

	/**
	 * @internal Destroy this namespace: clear timers, evict executors without
	 * active WebSockets. Pass `{ force: true }` for final teardown (test dispose /
	 * shutdown) to dispose EVERY executor and never restart the eviction timer —
	 * there's no next generation to reap survivors, and a restarted 30s interval
	 * would outlive teardown (and the DB close that follows).
	 */
	destroy(options?: { force?: boolean }): void {
		this._destroyed = true
		if (this._evictionTimer) {
			clearInterval(this._evictionTimer)
			this._evictionTimer = null
		}
		this.clearAlarmTimers()
		// Dispose executors without active WebSockets; keep the rest alive (unless
		// forced).
		for (const [idStr, executor] of this._executors) {
			if (options?.force || executor.activeWebSocketCount() === 0) {
				executor.dispose().catch(() => {})
				this._executors.delete(idStr)
				this._lastActivity.delete(idStr)
			}
		}
		// If any WS-holding executor survived, keep its _lastActivity entry and
		// restart the eviction timer so it eventually gets reaped once the WS
		// half-closes (no FIN). Otherwise the executor would linger forever. Never
		// restart under `force` — teardown must leave no live timer.
		if (!options?.force && this._executors.size > 0 && this._evictionTimeoutMs > 0) {
			this._evictionTimer = setInterval(() => this._evictIdle(), 30_000)
		} else {
			this._lastActivity.clear()
		}
	}

	/** @internal Get a raw instance for testing (no proxy) */
	_getInstance(idStr: string): DurableObjectBase | null {
		const executor = this._executors.get(idStr)
		if (!executor) return null
		// InProcessExecutor exposes _rawInstance
		if ('_rawInstance' in executor) {
			return (executor as any)._rawInstance
		}
		return null
	}

	/** @internal Get the executor for a given id */
	_getExecutor(idStr: string): DOExecutor | null {
		return this._executors.get(idStr) ?? null
	}

	/** @internal List active executors with their WebSocket counts */
	_listActiveExecutors(): Array<{ id: string; wsCount: number }> {
		const result: Array<{ id: string; wsCount: number }> = []
		for (const [id, executor] of this._executors) {
			result.push({ id, wsCount: executor.activeWebSocketCount() })
		}
		return result
	}

	/** @internal Whether any executor in this namespace currently holds at least one accepted WebSocket. */
	hasActiveWebSockets(): boolean {
		for (const executor of this._executors.values()) {
			if (executor.activeWebSocketCount() > 0) return true
		}
		return false
	}

	/** @internal List all instance IDs in this namespace (from DB). */
	_listInstanceIds(): string[] {
		const rows = this.db
			.query('SELECT id FROM do_instances WHERE namespace = ? ORDER BY created_at ASC')
			.all(this.namespaceName) as { id: string }[]
		return rows.map(r => r.id)
	}

	/**
	 * Whether the DO class defines an alarm() handler. In thread mode the class
	 * lives on the worker, so main relies on the hint shipped through the
	 * worker's `'ready'` message (see `_setAlarmHandlerHint`). Returns `false`
	 * during the brief window between `_setExternalClass` and the hint arriving.
	 */
	hasAlarmHandler(): boolean {
		if (this._externalClassName !== undefined) {
			return this._externalAlarmHandler ?? false
		}
		return typeof this._class?.prototype?.alarm === 'function'
	}

	/** @internal Whether the namespace is wired (class set, in-process or external). */
	private _isWired(): boolean {
		return this._class !== undefined || this._externalClassName !== undefined
	}

	/** @internal Trigger the alarm handler immediately (used by dashboard) */
	triggerAlarm(idStr: string): Promise<void> {
		// Cancel any existing scheduled timer
		const existing = this.alarmTimers.get(idStr)
		if (existing) clearTimeout(existing)
		this.alarmTimers.delete(idStr)
		return this._fireAlarm(idStr, 0)
	}

	/** @internal Fire all alarms whose scheduled time is <= clock.now(). Returns an array of promises. */
	_fireReadyAlarms(): Promise<void>[] {
		const now = this.clock.now()
		const rows = this.db
			.query('SELECT id, alarm_time FROM do_alarms WHERE namespace = ?')
			.all(this.namespaceName) as { id: string; alarm_time: number }[]
		const results: Promise<void>[] = []
		for (const row of rows) {
			if (row.alarm_time <= now && !this._isAlarmRunning(row.id, row.alarm_time)) {
				// Cancel the existing setTimeout timer
				const existing = this.alarmTimers.get(row.id)
				if (existing) clearTimeout(existing)
				this.alarmTimers.delete(row.id)
				results.push(this._fireAlarm(row.id, 0))
			}
		}
		return results
	}

	/** @internal Cancel a scheduled alarm without firing it */
	cancelAlarm(idStr: string): void {
		this._markAlarmChanged(idStr)
		const timer = this.alarmTimers.get(idStr)
		if (timer) clearTimeout(timer)
		this.alarmTimers.delete(idStr)
		this.db
			.query('DELETE FROM do_alarms WHERE namespace = ? AND id = ?')
			.run(this.namespaceName, idStr)
	}

	/** @internal Delete a DO instance and all its data */
	deleteInstance(idStr: string): void {
		this.cancelAlarm(idStr)

		const executor = this._executors.get(idStr)
		if (executor) {
			executor.dispose().catch(() => {})
			this._executors.delete(idStr)
		}
		// Stub keys are `${idStr}:${name ?? ''}` — drop every variant for this id.
		const stubPrefix = `${idStr}:`
		for (const key of this._stubs.keys()) {
			if (key.startsWith(stubPrefix)) this._stubs.delete(key)
		}
		this._knownIds.delete(idStr)
		this._lastActivity.delete(idStr)

		this.db.run('BEGIN')
		try {
			this.db.query('DELETE FROM do_instances WHERE namespace = ? AND id = ?').run(this.namespaceName, idStr)
			this.db.query('DELETE FROM do_storage WHERE namespace = ? AND id = ?').run(this.namespaceName, idStr)
			this.db.query('DELETE FROM do_alarms WHERE namespace = ? AND id = ?').run(this.namespaceName, idStr)
			this.db.run('COMMIT')
		} catch (e) {
			this.db.run('ROLLBACK')
			throw e
		}

		// Delete SQL storage database files
		if (this.dataDir) removeSqliteFiles(join(this.dataDir, 'do-sql', this.namespaceName, `${idStr}.sqlite`))
	}

	newUniqueId(_options?: { jurisdiction?: string }): DurableObjectIdImpl {
		return new DurableObjectIdImpl(randomUniqueIdHex())
	}

	idFromName(name: string): DurableObjectIdImpl {
		return new DurableObjectIdImpl(hashIdFromName(name), name)
	}

	idFromString(id: string): DurableObjectIdImpl {
		return durableObjectIdFromString(id)
	}

	getByName(name: string): Record<string, unknown> {
		return this.get(this.idFromName(name))
	}

	get(id: DurableObjectIdImpl): Record<string, unknown> {
		// Every get() ends here, including ids that threads send over RPC as strings; the id becomes a `do-sql/` path.
		const idStr = durableObjectIdFromString(String(id)).toString()
		// Cache by `${idStr}:${name ?? ''}` so a nameless `idFromString(hash)` and a
		// named `idFromName(...)` resolving to the same hash get distinct stubs —
		// each preserving its caller's `id.name`. Same id-shape → same cached stub.
		const stubKey = `${idStr}:${id.name ?? ''}`

		// Return cached stub if available — stub survives eviction
		if (this._stubs.has(stubKey)) return this._stubs.get(stubKey)!

		if (!this._isWired()) throw new Error('DurableObject class not wired yet. Call _setClass() first.')

		// Store the known id (preserves name)
		this._knownIds.set(idStr, id)

		// Ensure executor exists
		this._getOrCreateExecutor(idStr, id)

		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this

		// Return a Proxy stub that lazily resolves executors (survives eviction)
		const stub = new Proxy({} as Record<string, unknown>, {
			get(_target, prop: string | symbol) {
				// Non-RPC props (Promise protocol, symbols, conversion)
				if (NON_RPC_PROPS.has(prop)) return undefined

				// stub.id — returns the DurableObjectId
				if (prop === 'id') return id
				// stub.name — returns the name if available
				if (prop === 'name') return id.name

				// stub.fetch() — calls the DO's fetch() handler
				if (prop === 'fetch') {
					return async (input: Request | string | URL, init?: RequestInit) => {
						const executor = self._getOrCreateExecutor(idStr, id)!
						self._lastActivity.set(idStr, self.clock.now())
						const request = input instanceof Request ? input : new Request(input instanceof URL ? input.href : input, init)
						return await executor.executeFetch(request)
					}
				}

				// RPC: return a callable that also acts as a thenable for property access
				const rpcCallable = (...args: unknown[]) => {
					const executor = self._getOrCreateExecutor(idStr, id)!
					self._lastActivity.set(idStr, self.clock.now())
					return executor.executeRpc(String(prop), args).then((r) => wrapRpcReturnValue(r, String(prop)))
				}

				// Make it thenable for property access: `await stub.myProp`
				rpcCallable.then = (
					onFulfilled?: ((value: unknown) => unknown) | null,
					onRejected?: ((reason: unknown) => unknown) | null,
				) => {
					const executor = self._getOrCreateExecutor(idStr, id)!
					self._lastActivity.set(idStr, self.clock.now())
					const promise = executor.executeRpcGet(String(prop)).then((r) => wrapRpcReturnValue(r, String(prop)))
					return promise.then(onFulfilled, onRejected)
				}

				return rpcCallable
			},
		})

		this._stubs.set(stubKey, stub)
		return stub
	}
}
