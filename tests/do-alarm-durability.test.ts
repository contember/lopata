import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openD1Database } from '../src/bindings/d1'
import { DurableObjectBase, DurableObjectNamespaceImpl, SqliteDurableObjectStorage } from '../src/bindings/durable-object'
import { isDatabaseLocked } from '../src/bindings/sqlite-transaction'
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
		if (!isDatabaseLocked(e)) throw e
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
	function openObject(alarm: (storage: SqliteDurableObjectStorage, retryCount: number) => Promise<void>) {
		const namespace = new DurableObjectNamespaceImpl(db, 'Alarms', dir, { evictionTimeoutMs: 0 })
		namespaces.push(namespace)
		class AlarmObject extends DurableObjectBase {
			async alarm(info?: { retryCount: number }) {
				await alarm(this.ctx.storage, info?.retryCount ?? 0)
			}
			async schedule(time: number) {
				await this.ctx.storage.setAlarm(time)
			}
		}
		namespace._setClass(AlarmObject, {})
		const id = namespace.idFromName('a')
		return {
			namespace,
			storedAlarm: () => new SqliteDurableObjectStorage(db, 'Alarms', id.toString()).getAlarm(),
			async schedule(time: number) {
				const schedule: unknown = Reflect.get(namespace.get(id), 'schedule')
				if (typeof schedule !== 'function') throw new Error('Missing RPC method')
				await schedule(time)
			},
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
		second.close()
	})
})
