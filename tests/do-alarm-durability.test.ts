import { Database, SQLiteError } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalD1Database, openD1Database } from '../src/bindings/d1'
import { WorkerExecutorFactory } from '../src/bindings/do-executor-worker'
import {
	DurableObjectBase,
	DurableObjectNamespaceImpl,
	type DurableObjectStateImpl,
	type DurableObjectTransaction,
	SqliteDurableObjectStorage,
} from '../src/bindings/durable-object'
import { runMigrations } from '../src/db'

/** Alarms and transactions on a database that a second connection writes to, as the threads of `lopata dev` do. */

let dir: string
let db: Database
/** The second connection. Without a `busy_timeout`, so a test sees at once that it does not get the lock. */
let other: Database

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'lopata-alarm-durability-'))
	db = openData()
	runMigrations(db)
	other = openData()
	other.run('CREATE TABLE other_writes (n INTEGER)')
})

afterEach(() => {
	other.close()
	db.close()
	rmSync(dir, { recursive: true, force: true })
})

function openData(): Database {
	const database = new Database(join(dir, 'data.sqlite'))
	database.run('PRAGMA journal_mode=WAL')
	return database
}

/** A write of the second connection; returns false when the database is locked. */
function writeFromOther(): boolean {
	try {
		other.run('INSERT INTO other_writes VALUES (1)')
		return true
	} catch (e) {
		if (!(e instanceof SQLiteError) || e.code !== 'SQLITE_BUSY') throw e
		return false
	}
}

async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!check()) {
		if (Date.now() > deadline) throw new Error('Timed out')
		await Bun.sleep(5)
	}
}

describe('alarms', () => {
	const namespaces: DurableObjectNamespaceImpl[] = []

	afterEach(() => {
		for (const namespace of namespaces.splice(0)) namespace.destroy({ force: true })
	})

	/** The object `a` with the given `alarm()`; it restores a stored alarm, as a start of the process does. */
	function openObject(
		alarm: (storage: SqliteDurableObjectStorage, retryCount: number, ctx: DurableObjectStateImpl) => Promise<void>,
		start: (ctx: DurableObjectStateImpl) => void = () => {},
	) {
		const namespace = new DurableObjectNamespaceImpl(db, 'Alarms', dir, { evictionTimeoutMs: 0 })
		namespaces.push(namespace)
		const storages: SqliteDurableObjectStorage[] = []
		const load = () => {
			class AlarmObject extends DurableObjectBase {
				constructor(ctx: DurableObjectStateImpl, env: unknown) {
					super(ctx, env)
					storages.push(ctx.storage)
					start(ctx)
				}
				async alarm(info?: { retryCount: number }) {
					await alarm(this.ctx.storage, info?.retryCount ?? 0, this.ctx)
				}
				async schedule(time: number) {
					await this.ctx.storage.setAlarm(time)
				}
				async touch() {}
			}
			namespace._setClass(AlarmObject, {})
		}
		load()
		const id = namespace.idFromName('a')
		const call = async (method: string, ...args: unknown[]) => {
			const fn: unknown = Reflect.get(namespace.get(id), method)
			if (typeof fn !== 'function') throw new Error('Missing RPC method')
			await fn(...args)
		}
		return {
			namespace,
			/** The storages of the instances created so far. */
			storages,
			reload: load,
			storedAlarm: () => new SqliteDurableObjectStorage(db, 'Alarms', id.toString()).getAlarm(),
			schedule: (time: number) => call('schedule', time),
			touch: () => call('touch'),
			trigger: () => namespace.triggerAlarm(id.toString()),
		}
	}

	test('an alarm whose handler did not finish runs again after a restart', async () => {
		const seen: (number | null)[] = []
		const first = openObject(async storage => {
			seen.push(await storage.getAlarm())
			await new Promise(() => {})
		})
		await first.schedule(Date.now() + 10)
		await until(() => seen.length === 1)
		expect(seen).toEqual([null])
		first.namespace.destroy({ force: true })

		let runs = 0
		const second = openObject(async () => {
			runs++
		})
		await until(() => runs === 1)
		await Bun.sleep(20)
		expect(await second.storedAlarm()).toBeNull()
	})

	test('an alarm set by the handler is kept when the handler succeeds', async () => {
		const later = Date.now() + 60_000
		let runs = 0
		const object = openObject(async storage => {
			await storage.setAlarm(later)
			expect(await storage.getAlarm()).toBe(later)
			runs++
		})
		await object.schedule(Date.now() + 10)
		await until(() => runs === 1)
		await Bun.sleep(20)
		expect(await object.storedAlarm()).toBe(later)
	})

	test('an alarm due while the database is locked runs once, after the lock is gone', async () => {
		let runs = 0
		const object = openObject(async () => {
			runs++
		})
		await object.schedule(Date.now() + 50)
		// Evicted, so the alarm has to write the instance record first.
		object.namespace.destroy({ force: true })
		openObject(async () => {
			runs++
		})
		other.run('BEGIN IMMEDIATE')
		await Bun.sleep(150)
		expect(runs).toBe(0)
		other.run('COMMIT')
		await until(() => runs > 0)
		await Bun.sleep(1200)
		expect(runs).toBe(1)
	})

	test('a handler that succeeds while the database is locked is not repeated', async () => {
		let runs = 0
		const object = openObject(async () => {
			runs++
			other.run('BEGIN IMMEDIATE')
		})
		await object.schedule(Date.now() + 10)
		await until(() => runs === 1)
		await Bun.sleep(50)
		other.run('COMMIT')
		await Bun.sleep(1500)
		expect(runs).toBe(1)
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an alarm write that was rolled back does not cancel the retry of a failed handler', async () => {
		const attempts: number[] = []
		const object = openObject(async (storage, retryCount) => {
			attempts.push(retryCount)
			if (retryCount > 0) return
			await storage.transaction(async txn => {
				await txn.deleteAlarm()
				txn.rollback()
			})
			throw new Error('attempt failed')
		})
		await object.schedule(Date.now() + 10)
		await until(() => attempts.length === 2)
		expect(attempts).toEqual([0, 1])
	})

	test('an alarm set between the firing and the handler is kept', async () => {
		const later = Date.now() + 60_000
		let runs = 0
		const first = openObject(async () => {})
		await first.schedule(Date.now() + 30)
		first.namespace.destroy({ force: true })
		const object = openObject(
			async () => {
				runs++
			},
			ctx =>
				void ctx.blockConcurrencyWhile(async () => {
					await Bun.sleep(20)
					await ctx.storage.setAlarm(later)
				}),
		)
		await until(() => runs === 1)
		await Bun.sleep(20)
		expect(await object.storedAlarm()).toBe(later)
	})

	test('a constructor sees the alarm that wakes the object, so it does not replace it', async () => {
		const due = Date.now() + 30
		const first = openObject(async () => {})
		await first.schedule(due)
		first.namespace.destroy({ force: true })
		const seen: (number | null)[] = []
		const attempts: number[] = []
		const object = openObject(
			async (_storage, retryCount) => {
				attempts.push(retryCount)
				if (retryCount === 0) throw new Error('attempt failed')
			},
			ctx =>
				void ctx.blockConcurrencyWhile(async () => {
					await Bun.sleep(5)
					seen.push(await ctx.storage.getAlarm())
					if (seen[0] === null) await ctx.storage.setAlarm(Date.now() + 60_000)
				}),
		)
		await until(() => attempts.length === 2)
		await Bun.sleep(20)
		expect(seen).toEqual([due])
		expect(attempts).toEqual([0, 1])
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an alarm that set its next one does not wait for an unrelated open transaction', async () => {
		const later = Date.now() + 60_000
		const release = Promise.withResolvers<void>()
		const object = openObject(storage => storage.setAlarm(later))
		await object.schedule(Date.now() + 60_000)
		const transaction = object.storages[0]?.transaction(() => release.promise)
		await object.trigger()
		release.resolve()
		await transaction
		expect(await object.storedAlarm()).toBe(later)
	})

	test('an alarm write of an unrelated transaction that rolls back does not run the handled alarm twice', async () => {
		let runs = 0
		const release = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()
		const object = openObject(async () => {
			runs++
			started.resolve()
			await Bun.sleep(60)
		})
		await object.schedule(Date.now() + 30)
		const transaction = object.storages[0]?.transaction(async txn => {
			await release.promise
			await txn.setAlarm(Date.now() + 60_000)
			throw new Error('undo')
		})
		await started.promise
		release.resolve()
		await expect(transaction).rejects.toThrow('undo')
		await Bun.sleep(150)
		expect(runs).toBe(1)
		expect(await object.storedAlarm()).toBeNull()
	})

	/** The alarm is handled while a transaction of another request holds a changed alarm; then the transaction rolls back. */
	test.each<[string, (txn: DurableObjectTransaction) => Promise<void>]>([
		['sets', txn => txn.setAlarm(Date.now() + 60_000)],
		['deletes', txn => txn.deleteAlarm()],
	])('an alarm handled while a transaction that %s it is open does not run again after the rollback', async (_name, change) => {
		let runs = 0
		const started = Promise.withResolvers<void>()
		const changed = Promise.withResolvers<void>()
		const finished = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const object = openObject(async () => {
			runs++
			started.resolve()
			await changed.promise
			finished.resolve()
		})
		await object.schedule(Date.now() + 10)
		await started.promise
		const transaction = object.storages[0]?.transaction(async txn => {
			await change(txn)
			changed.resolve()
			await release.promise
			throw new Error('undo')
		})
		await finished.promise
		await Bun.sleep(20)
		release.resolve()
		await expect(transaction).rejects.toThrow('undo')
		await Bun.sleep(150)
		expect(runs).toBe(1)
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an alarm whose handler failed while a transaction that changed it was open is retried after the rollback', async () => {
		let runs = 0
		const started = Promise.withResolvers<void>()
		const changed = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const object = openObject(async () => {
			if (++runs > 1) return
			started.resolve()
			await changed.promise
			throw new Error('fail once')
		})
		await object.schedule(Date.now() + 10)
		await started.promise
		const transaction = object.storages[0]?.transaction(async txn => {
			await txn.deleteAlarm()
			changed.resolve()
			await release.promise
			throw new Error('undo')
		})
		await changed.promise
		await Bun.sleep(20)
		release.resolve()
		await expect(transaction).rejects.toThrow('undo')
		await until(() => runs === 2)
	})

	test('an alarm set for the very time of the handled one survives a rolled-back alarm write', async () => {
		const due = Date.now() + 10
		let runs = 0
		const object = openObject(async storage => {
			if (++runs > 1) return
			await storage.setAlarm(due)
			await storage.transaction(async txn => {
				await txn.deleteAlarm()
				txn.rollback()
			})
		})
		await object.schedule(due)
		await until(() => runs === 2)
	})

	test('a handled alarm does not come back when an unrelated open transaction rolls back', async () => {
		let runs = 0
		const release = Promise.withResolvers<void>()
		const object = openObject(async () => {
			runs++
		})
		await object.schedule(Date.now() + 30)
		const [storage] = object.storages
		if (!storage) throw new Error('Missing storage')
		const transaction = storage.transaction(async txn => {
			await txn.put('a', 1)
			await release.promise
			throw new Error('undo')
		})
		await until(() => runs === 1)
		release.resolve()
		await expect(transaction).rejects.toThrow('undo')
		await Bun.sleep(100)
		expect(runs).toBe(1)
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an alarm triggered again while it runs is deleted after the runs', async () => {
		const object = openObject(() => Bun.sleep(40))
		await object.schedule(Date.now() + 60_000)
		await Promise.all([object.trigger(), Bun.sleep(10).then(object.trigger)])
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an instance created by a reload does not see the alarm the previous one still handles', async () => {
		const release = Promise.withResolvers<void>()
		let runs = 0
		const object = openObject(async () => {
			runs++
			await release.promise
		})
		await object.schedule(Date.now() + 10)
		await until(() => runs === 1)
		object.reload()
		await object.touch()
		expect(object.storages).toHaveLength(2)
		expect(await object.storages[1]?.getAlarm()).toBeNull()
		release.resolve()
		await Bun.sleep(20)
		expect(runs).toBe(1)
		expect(await object.storedAlarm()).toBeNull()
	})

	test('an alarm aborted without a retry is deleted even when the database is locked', async () => {
		const object = openObject(async (_storage, _retryCount, ctx) => {
			other.run('BEGIN IMMEDIATE')
			ctx.abort('stop', { retryAlarm: false })
		})
		await object.schedule(Date.now() + 60_000)
		const triggered = object.trigger()
		await Bun.sleep(50)
		other.run('COMMIT')
		await triggered
		expect(await object.storedAlarm()).toBeNull()
	})
})

describe('an alarm of an object in its own thread, due while a second process holds the write lock', () => {
	let namespace: DurableObjectNamespaceImpl
	let release: () => Promise<void>

	beforeEach(() => {
		release = async () => {}
		// Shorter than the 5 seconds of `lopata dev`: the wait blocks this thread, and it has to run out.
		db.run('PRAGMA busy_timeout=100')
		const factory = new WorkerExecutorFactory()
		factory.configure(join(import.meta.dir, 'fixtures/do-alarm-lock-worker.ts'), join(dir, 'wrangler.json'), {
			name: 'alarm-lock',
			compatibility_date: '2026-02-24',
		})
		namespace = new DurableObjectNamespaceImpl(db, 'AlarmLock', dir, { evictionTimeoutMs: 0 }, factory)
	})

	afterEach(async () => {
		await release()
		namespace.destroy({ force: true })
	})

	/** Stores an alarm due at `time`; `start()` starts the namespace, which restores it. */
	async function storeAlarm(time: number) {
		const id = namespace.idFromName('a')
		const storage = new SqliteDurableObjectStorage(db, 'AlarmLock', id.toString())
		await storage.setAlarm(time)
		return {
			storage,
			start: () => namespace._setExternalClass('AlarmLock', {}),
			trigger: () => namespace.triggerAlarm(id.toString()),
			events: async (): Promise<unknown[]> => {
				const events: unknown = Reflect.get(namespace.get(id), 'events')
				if (typeof events !== 'function') throw new Error('Missing RPC method')
				const result: unknown = await events()
				if (!Array.isArray(result)) throw new Error('Expected a list of events')
				return result
			},
		}
	}

	/** Takes the write lock in another process, until `release()`. */
	async function lockFromSecondProcess(): Promise<void> {
		const holder = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/hold-sqlite-lock.ts'), join(dir, 'data.sqlite')], {
			stdin: 'pipe',
			stdout: 'pipe',
		})
		release = async () => {
			await holder.stdin.end()
			expect(await holder.exited).toBe(0)
		}
		const { value } = await holder.stdout.getReader().read()
		expect(new TextDecoder().decode(value)).toBe('locked\n')
	}

	async function waitForEvent(events: () => Promise<unknown[]>, event: string): Promise<void> {
		const deadline = Date.now() + 10_000
		while (!(await events()).includes(event)) {
			if (Date.now() > deadline) throw new Error(`Timed out waiting for "${event}"`)
			await Bun.sleep(10)
		}
	}

	test('runs once, after the lock is gone, when the object is not loaded', async () => {
		const due = Date.now()
		const object = await storeAlarm(due)
		await lockFromSecondProcess()
		object.start()
		await Bun.sleep(300)
		expect(await object.storage.getAlarm()).toBe(due)
		await release()
		// Asking for the events would load the object, so watch the database first.
		await until(() => db.query("SELECT 1 FROM do_storage WHERE namespace = 'AlarmLock' AND key = 'handled'").get() !== null, 10_000)
		await waitForEvent(object.events, 'done 0')
		await Bun.sleep(1200)
		expect(await object.events()).toEqual(['start 0', 'done 0'])
		expect(await object.storage.getAlarm()).toBeNull()
	}, 20_000)

	test('is retried when its handler failed on the lock', async () => {
		const object = await storeAlarm(Date.now() + 60_000)
		object.start()
		expect(await object.events()).toEqual([])
		await lockFromSecondProcess()
		const firstAttempt = object.trigger()
		await waitForEvent(object.events, 'locked 0')
		await release()
		await firstAttempt
		await waitForEvent(object.events, 'done 1')
		await Bun.sleep(100)
		expect(await object.events()).toEqual(['start 0', 'locked 0', 'start 1', 'done 1'])
		expect(await object.storage.getAlarm()).toBeNull()
	}, 20_000)
})

describe('a transaction that reads first and writes after another connection wrote', () => {
	let storage: SqliteDurableObjectStorage

	beforeEach(async () => {
		storage = new SqliteDurableObjectStorage(db, 'Transactions', 'a', dir)
		await storage.put('n', 1)
	})

	test('storage.transactionSync() holds the write lock from its start', () => {
		storage.transactionSync(() => {
			storage.kv.get('n')
			expect(writeFromOther()).toBe(false)
			storage.kv.put('n', 2)
		})
		expect(storage.kv.get('n')).toBe(2)
		expect(writeFromOther()).toBe(true)
	})

	test('storage.transaction() takes the write lock at its first write', async () => {
		await storage.transaction(async txn => {
			await txn.get('n')
			expect(writeFromOther()).toBe(true)
			await txn.put('n', 2)
			expect(writeFromOther()).toBe(false)
		})
		expect(await storage.get<number>('n')).toBe(2)

		await expect(storage.transaction(async txn => {
			await txn.put('n', 3)
			throw new Error('undo')
		})).rejects.toThrow('undo')
		expect(await storage.get<number>('n')).toBe(2)
		expect(writeFromOther()).toBe(true)
	})

	test('a write after txn.rollback() is committed and leaves nothing open', async () => {
		await storage.transaction(async txn => {
			await txn.get('n')
			txn.rollback()
			await storage.put('n', 2)
		})
		expect(db.inTransaction).toBe(false)
		expect(writeFromOther()).toBe(true)
		expect(await new SqliteDurableObjectStorage(other, 'Transactions', 'a').get<number>('n')).toBe(2)
		await storage.transaction(async txn => {
			txn.rollback()
			await storage.deleteAll()
		})
		expect(await storage.get('n')).toBeUndefined()
	})

	test('a nested transaction of another object belongs to the outer one', async () => {
		const inner = new SqliteDurableObjectStorage(db, 'Transactions', 'b', dir)
		const nested = () => inner.transaction(txn => txn.put('n', 1))
		await storage.transaction(async txn => {
			await inner.transaction(async nestedTxn => {
				await nestedTxn.get('n')
			})
			expect(writeFromOther()).toBe(true)
			await nested()
			await txn.put('n', 2)
			txn.rollback()
		})
		expect(await inner.get('n')).toBeUndefined()
		expect(await storage.get<number>('n')).toBe(1)

		await storage.transaction(async txn => {
			await nested()
			await txn.put('n', 2)
		})
		expect(await inner.get<number>('n')).toBe(1)
		expect(await storage.get<number>('n')).toBe(2)
		expect(db.inTransaction).toBe(false)
	})

	test('storage.transaction() locks the SQL database of the object at its first SQL write', async () => {
		storage.sql.exec('CREATE TABLE t (n INTEGER)')
		const second = new SqliteDurableObjectStorage(other, 'Transactions', 'a', dir)
		await storage.transaction(async txn => {
			await txn.put('n', 2)
			second.sql.exec('INSERT INTO t VALUES (1)')
			storage.sql.exec('INSERT INTO t VALUES (2)')
		})
		await expect(storage.transaction(async () => {
			storage.sql.exec('INSERT INTO t VALUES (3)')
			throw new Error('undo')
		})).rejects.toThrow('undo')
		expect(storage.sql.exec('SELECT n FROM t').toArray()).toEqual([{ n: 1 }, { n: 2 }])
	})

	test('D1 batch() holds the write lock from its start', async () => {
		const d1 = openD1Database(dir, 'app')
		await d1.prepare('CREATE TABLE t (n INTEGER)').run()
		const second = new Database(join(dir, 'd1', 'app.sqlite'))
		const write = d1.prepare('INSERT INTO t VALUES (1)')
		const run = write.allUnlocked.bind(write)
		spyOn(write, 'allUnlocked').mockImplementation(() => {
			expect(() => second.run('INSERT INTO t VALUES (2)')).toThrow('database is locked')
			return run()
		})
		await d1.batch([d1.prepare('SELECT * FROM t'), write])
		expect((await d1.prepare('SELECT n FROM t').all()).results).toEqual([{ n: 1 }])

		const impatient = new LocalD1Database(db)
		other.run('BEGIN IMMEDIATE')
		await expect(impatient.batch([impatient.prepare('SELECT 1')])).rejects.toThrow('D1_ERROR: database is locked')
		other.run('COMMIT')
		second.close()
	})
})
