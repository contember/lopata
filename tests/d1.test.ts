import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runConsoleQuery } from '../src/api/handlers/d1'
import {
	d1DatabaseNameFromFile,
	d1DatabasePath,
	LocalD1Database,
	LocalD1DatabaseSession,
	LocalD1PreparedStatement,
	openD1Database,
} from '../src/bindings/d1'
import { applyMigrations } from '../src/cli/d1'

let db: Database
let d1: LocalD1Database

beforeEach(() => {
	db = new Database(':memory:')
	d1 = new LocalD1Database(db)
	// Create a test table
	db.run('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT)')
})

describe('D1Database', () => {
	describe('prepare + run', () => {
		test('insert and return meta with changes', async () => {
			const result = await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			expect(result.success).toBe(true)
			expect(result.meta.changes).toBe(1)
			expect(result.meta.last_row_id).toBe(1)
			expect(result.meta.served_by).toBe('lopata-d1')
			expect(result.meta.duration).toBeGreaterThanOrEqual(0)
		})

		test('update returns correct changes count', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob').run()
			const result = await d1.prepare('UPDATE users SET email = ?').bind('test@test.com').run()
			expect(result.meta.changes).toBe(2)
		})
	})

	describe('prepare + first', () => {
		test('returns first row as object', async () => {
			await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			const row = await d1.prepare('SELECT * FROM users WHERE name = ?').bind('Alice').first<{ id: number; name: string; email: string }>()
			expect(row).not.toBeNull()
			expect(row!.name).toBe('Alice')
			expect(row!.email).toBe('alice@example.com')
		})

		test('returns single column value', async () => {
			await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			const name = await d1.prepare('SELECT * FROM users WHERE id = ?').bind(1).first<string>('name')
			expect(name).toBe('Alice')
		})

		test('returns null for no results', async () => {
			const row = await d1.prepare('SELECT * FROM users WHERE id = ?').bind(999).first()
			expect(row).toBeNull()
		})

		test('returns null for missing column on empty result', async () => {
			const val = await d1.prepare('SELECT * FROM users WHERE id = ?').bind(999).first('name')
			expect(val).toBeNull()
		})

		test('throws D1_COLUMN_NOTFOUND for non-existent column when row exists', async () => {
			await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			await expect(
				d1.prepare('SELECT * FROM users WHERE id = ?').bind(1).first('nonexistent'),
			).rejects.toThrow('D1_COLUMN_NOTFOUND: Column not found (nonexistent)')
		})
	})

	describe('prepare + all', () => {
		test('returns all rows', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob').run()
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Charlie').run()

			const result = await d1.prepare('SELECT * FROM users ORDER BY name').all<{ id: number; name: string }>()
			expect(result.success).toBe(true)
			expect(result.results).toHaveLength(3)
			expect(result.results[0]!.name).toBe('Alice')
			expect(result.results[2]!.name).toBe('Charlie')
		})

		test('returns empty results for no matches', async () => {
			const result = await d1.prepare('SELECT * FROM users WHERE name = ?').bind('Nobody').all()
			expect(result.success).toBe(true)
			expect(result.results).toHaveLength(0)
		})
	})

	describe('errors', () => {
		test('a failed query throws D1_ERROR with the reason as cause', async () => {
			const error = await d1.prepare('SELECT * FROM nonexistent_table').all().catch((e: unknown) => e)
			expect(error).toBeInstanceOf(Error)
			expect(error).toHaveProperty('message', 'D1_ERROR: no such table: nonexistent_table')
			expect(error).toHaveProperty('cause.message', 'no such table: nonexistent_table')
		})

		test('a failed batch throws D1_ERROR with the reason as cause', async () => {
			const error = await d1.batch([d1.prepare('SELECT * FROM nonexistent_table')]).catch((e: unknown) => e)
			expect(error).toHaveProperty('message', 'D1_ERROR: no such table: nonexistent_table')
			expect(error).toHaveProperty('cause.message', 'no such table: nonexistent_table')
		})
	})

	describe('multi-statement query', () => {
		test('a failing statement rolls back the ones before it', async () => {
			await expect(
				d1.prepare("INSERT INTO users (name) VALUES ('Alice'); INSERT INTO nonexistent_table (x) VALUES (1)").run(),
			).rejects.toThrow(/nonexistent_table/)
			const result = await d1.prepare('SELECT * FROM users').all()
			expect(result.results).toHaveLength(0)
		})
	})

	describe('prepare + raw', () => {
		test('returns rows as arrays', async () => {
			await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			const rows = await d1.prepare('SELECT id, name, email FROM users').raw()
			expect(rows).toHaveLength(1)
			expect(rows[0]).toEqual([1, 'Alice', 'alice@example.com'])
		})

		test('returns column names as first element with columnNames option', async () => {
			await d1.prepare('INSERT INTO users (name, email) VALUES (?, ?)').bind('Alice', 'alice@example.com').run()
			const rows = await d1.prepare('SELECT id, name, email FROM users').raw({ columnNames: true })
			expect(rows).toHaveLength(2)
			expect(rows[0]).toEqual(['id', 'name', 'email'])
			expect(rows[1]).toEqual([1, 'Alice', 'alice@example.com'])
		})
	})

	describe('batch', () => {
		test('executes multiple statements in a transaction', async () => {
			const results = await d1.batch([
				d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice'),
				d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob'),
				d1.prepare('SELECT * FROM users ORDER BY name'),
			])
			expect(results).toHaveLength(3)
			expect(results[2]!.results).toHaveLength(2)
			expect((results[2]!.results[0] as { name: string }).name).toBe('Alice')
		})

		test('concurrent batches queue instead of nesting transactions', async () => {
			// Real D1 serves each batch as its own request, so worker code fires several at once quite
			// legitimately — a `Promise.all` over per-table writers, say. Locally they share one SQLite
			// connection, and before these were serialised the second `BEGIN` landed inside the first
			// transaction and the whole run died with `cannot start a transaction within a transaction`.
			const results = await Promise.all([
				d1.batch([d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice')]),
				d1.batch([d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob')]),
				d1.batch([d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Carol')]),
			])
			expect(results).toHaveLength(3)

			// Every batch committed, and none of them lost a write to another's rollback.
			const rows = await d1.prepare('SELECT name FROM users ORDER BY name').all()
			expect((rows.results as { name: string }[]).map(r => r.name)).toEqual(['Alice', 'Bob', 'Carol'])
		})

		test('a failing batch does not poison a concurrent one', async () => {
			const [failed, ok] = await Promise.allSettled([
				d1.batch([
					d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Doomed'),
					d1.prepare('INSERT INTO nonexistent_table (x) VALUES (?)').bind('fail'),
				]),
				d1.batch([d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Survivor')]),
			])
			expect(failed!.status).toBe('rejected')
			expect(ok!.status).toBe('fulfilled')

			// The rollback took only its own batch's insert with it.
			const rows = await d1.prepare('SELECT name FROM users ORDER BY name').all()
			expect((rows.results as { name: string }[]).map(r => r.name)).toEqual(['Survivor'])
		})

		test('a standalone write cannot land inside an open batch transaction', async () => {
			// The lock covers plain statements too, not only batch-vs-batch. A `run()` that landed inside
			// another batch's open transaction was discarded by that batch's rollback — after it had already
			// resolved reporting `changes: 1`, so the caller never learned the write was gone. The batch
			// really does stay open across an await in production: the tracing proxy makes every statement
			// inside it async. Gating on that await here instead of racing microtasks.
			let enteredTransaction!: () => void
			let releaseTransaction!: () => void
			const entered = new Promise<void>(resolve => {
				enteredTransaction = resolve
			})
			const held = new Promise<void>(resolve => {
				releaseTransaction = resolve
			})

			const slow = d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Doomed')
			const realAll = slow.allUnlocked.bind(slow)
			slow.allUnlocked = (async () => {
				enteredTransaction()
				await held
				return realAll()
				// Cast through `unknown`: `allUnlocked` is declared sync, and it is the tracing proxy that
				// hands `batch()` an async one. `batch()` awaits it either way.
			}) as unknown as typeof slow.allUnlocked

			const batched = d1.batch([slow, d1.prepare('INSERT INTO nonexistent_table (x) VALUES (?)').bind('fail')])
			await entered

			// Fired while the batch is provably mid-transaction.
			const standalone = d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Standalone').run()
			releaseTransaction()

			const [failed, ok] = await Promise.allSettled([batched, standalone])
			expect(failed!.status).toBe('rejected')
			expect(ok!.status).toBe('fulfilled')

			// It reported success, so the row has to still be there.
			const rows = await d1.prepare('SELECT name FROM users ORDER BY name').all()
			expect((rows.results as { name: string }[]).map(r => r.name)).toEqual(['Standalone'])
		})

		test('an auto-rollback failure keeps the original error', async () => {
			// SQLite unwinds the transaction itself for `ON CONFLICT ROLLBACK`, so the explicit ROLLBACK in
			// the catch then fails with `cannot rollback - no transaction is active`. That must not replace
			// the constraint error the developer actually needs to see.
			db.run('CREATE TABLE tags (name TEXT UNIQUE ON CONFLICT ROLLBACK)')
			await d1.prepare('INSERT INTO tags (name) VALUES (?)').bind('dup').run()

			let err: Error | undefined
			try {
				await d1.batch([d1.prepare('INSERT INTO tags (name) VALUES (?)').bind('dup')])
			} catch (e) {
				err = e as Error
			}
			expect(err).toBeInstanceOf(Error)
			expect(err!.message).toContain('UNIQUE constraint failed')
			expect(err!.message).not.toContain('no transaction is active')

			// The lock was released despite the failure, so the database is still usable.
			const after = await d1.prepare('SELECT name FROM tags').all()
			expect(after.results).toHaveLength(1)
		})

		test('rolls back on error', async () => {
			try {
				await d1.batch([
					d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice'),
					d1.prepare('INSERT INTO nonexistent_table (x) VALUES (?)').bind('fail'),
				])
			} catch {
				// expected
			}
			const result = await d1.prepare('SELECT * FROM users').all()
			expect(result.results).toHaveLength(0)
		})
	})

	describe('exec', () => {
		test('executes multiple SQL statements', async () => {
			const result = await d1.exec(`
        INSERT INTO users (name) VALUES ('Alice');
        INSERT INTO users (name) VALUES ('Bob');
        INSERT INTO users (name) VALUES ('Charlie');
      `)
			expect(result.count).toBe(3)
			expect(result.duration).toBeGreaterThanOrEqual(0)

			const all = await d1.prepare('SELECT * FROM users').all()
			expect(all.results).toHaveLength(3)
		})

		test('can create tables and insert data', async () => {
			await d1.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)')
			await d1.exec("INSERT INTO posts (title) VALUES ('Hello')")
			const result = await d1.prepare('SELECT * FROM posts').all<{ title: string }>()
			expect(result.results[0]!.title).toBe('Hello')
		})

		test('handles semicolons inside string literals', async () => {
			await d1.exec("INSERT INTO users (name) VALUES ('semi;colon')")
			const result = await d1.prepare('SELECT name FROM users').first<{ name: string }>()
			expect(result!.name).toBe('semi;colon')
		})

		test('handles line comments with semicolons', async () => {
			const result = await d1.exec(`
        INSERT INTO users (name) VALUES ('Alice'); -- this is a comment with ;
        INSERT INTO users (name) VALUES ('Bob');
      `)
			expect(result.count).toBe(2)
			const all = await d1.prepare('SELECT * FROM users ORDER BY name').all()
			expect(all.results).toHaveLength(2)
		})

		test('handles block comments with semicolons', async () => {
			const result = await d1.exec(`
        INSERT INTO users (name) VALUES ('Alice'); /* comment with ; inside */
        INSERT INTO users (name) VALUES ('Bob');
      `)
			expect(result.count).toBe(2)
			const all = await d1.prepare('SELECT * FROM users ORDER BY name').all()
			expect(all.results).toHaveLength(2)
		})

		test('handles escaped quotes in strings', async () => {
			await d1.exec("INSERT INTO users (name) VALUES ('it''s; ok')")
			const result = await d1.prepare('SELECT name FROM users').first<{ name: string }>()
			expect(result!.name).toBe("it's; ok")
		})

		test('runs each line as a query, so the error names the failing line', async () => {
			await expect(
				d1.exec("INSERT INTO users (name) VALUES ('Alice')\nINSERT INTO users (name)\nVALUES ('Bob')"),
			).rejects.toThrow('D1_EXEC_ERROR: Error in line 2: INSERT INTO users (name): incomplete input')
		})

		test('a failing line rolls back the lines before it', async () => {
			await expect(
				d1.exec(
					"INSERT INTO users (name) VALUES ('Alice')\nINSERT INTO users (name) VALUES ('Bob'); INSERT INTO users (name) VALUES ('Carol')\nINSERT INTO nonexistent_table (x) VALUES (1)",
				),
			).rejects.toThrow('D1_EXEC_ERROR: Error in line 3')
			const result = await d1.prepare('SELECT * FROM users').all()
			expect(result.results).toHaveLength(0)
		})

		test('error includes the failing SQL statement', async () => {
			await expect(
				d1.exec("INSERT INTO nonexistent_table (x) VALUES ('fail')"),
			).rejects.toThrow(/D1_EXEC_ERROR.*nonexistent_table/)
		})
	})

	describe('withSession', () => {
		test('returns a D1DatabaseSession instance', () => {
			const session = d1.withSession('some-bookmark')
			expect(session).toBeInstanceOf(LocalD1DatabaseSession)
		})

		test('returns a D1DatabaseSession without bookmark', () => {
			const session = d1.withSession()
			expect(session).toBeInstanceOf(LocalD1DatabaseSession)
		})

		test('session has prepare and batch but not exec/dump/withSession', () => {
			const session = d1.withSession()
			expect(typeof session.prepare).toBe('function')
			expect(typeof session.batch).toBe('function')
			expect(typeof session.getBookmark).toBe('function')
			expect('exec' in session).toBe(false)
			expect('dump' in session).toBe(false)
			expect('withSession' in session).toBe(false)
		})

		test('session.getBookmark() returns null', () => {
			const session = d1.withSession()
			expect(session.getBookmark()).toBeNull()
		})

		test('session.prepare works for queries', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			const session = d1.withSession()
			const row = await session.prepare('SELECT * FROM users WHERE name = ?').bind('Alice').first<{ name: string }>()
			expect(row!.name).toBe('Alice')
		})

		test('session.batch works', async () => {
			const session = d1.withSession()
			const results = await session.batch([
				session.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice'),
				session.prepare('SELECT * FROM users'),
			])
			expect(results).toHaveLength(2)
			expect(results[1]!.results).toHaveLength(1)
		})
	})

	describe('bind', () => {
		test('bind returns a new statement (immutable)', async () => {
			const stmt = d1.prepare('INSERT INTO users (name) VALUES (?)')
			const bound1 = stmt.bind('Alice')
			const bound2 = stmt.bind('Bob')

			await bound1.run()
			await bound2.run()

			const result = await d1.prepare('SELECT * FROM users ORDER BY name').all<{ name: string }>()
			expect(result.results).toHaveLength(2)
			expect(result.results[0]!.name).toBe('Alice')
			expect(result.results[1]!.name).toBe('Bob')
		})
	})

	describe('dump', () => {
		test('returns an ArrayBuffer of the database', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			const buffer = await d1.dump()
			expect(buffer).toBeInstanceOf(ArrayBuffer)
			expect(buffer.byteLength).toBeGreaterThan(0)

			// Verify it's a valid SQLite database by checking magic bytes
			const view = new Uint8Array(buffer)
			const magic = new TextDecoder().decode(view.slice(0, 15))
			expect(magic).toBe('SQLite format 3')
		})
	})

	describe('type conversion', () => {
		test('undefined as bind parameter throws D1_TYPE_ERROR', async () => {
			expect(() => {
				d1.prepare('INSERT INTO users (name) VALUES (?)').bind(undefined)
			}).toThrow('D1_TYPE_ERROR')
		})

		test('types D1 does not accept throw D1_TYPE_ERROR at bind time', () => {
			const stmt = d1.prepare('INSERT INTO users (name) VALUES (?)')
			expect(() => stmt.bind(1n)).toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'")
			expect(() => stmt.bind({ name: 'x' })).toThrow("D1_TYPE_ERROR: Type 'object' not supported")
			expect(() => stmt.bind([1, 256])).toThrow('D1_TYPE_ERROR')
		})

		test('boolean true is converted to 1', async () => {
			db.run('CREATE TABLE flags (id INTEGER PRIMARY KEY, active INTEGER)')
			await d1.prepare('INSERT INTO flags (active) VALUES (?)').bind(true).run()
			const row = await d1.prepare('SELECT active FROM flags').first<{ active: number }>()
			expect(row!.active).toBe(1)
		})

		test('boolean false is converted to 0', async () => {
			db.run('CREATE TABLE flags (id INTEGER PRIMARY KEY, active INTEGER)')
			await d1.prepare('INSERT INTO flags (active) VALUES (?)').bind(false).run()
			const row = await d1.prepare('SELECT active FROM flags').first<{ active: number }>()
			expect(row!.active).toBe(0)
		})

		test('ArrayBuffer is stored as BLOB', async () => {
			db.run('CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB)')
			const data = new Uint8Array([1, 2, 3, 4]).buffer
			await d1.prepare('INSERT INTO blobs (data) VALUES (?)').bind(data).run()
			const row = await d1.prepare('SELECT data FROM blobs').first<{ data: number[] }>()
			expect(row!.data).toEqual([1, 2, 3, 4])
		})
	})

	describe('meta accuracy', () => {
		test('rows_written reflects changes for INSERT', async () => {
			const result = await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			expect(result.meta.rows_written).toBe(1)
			expect(result.meta.rows_read).toBe(1)
		})

		test('rows_read reflects rows returned by SELECT', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob').run()
			const result = await d1.prepare('SELECT * FROM users').all()
			expect(result.meta.rows_read).toBe(2)
			expect(result.meta.rows_written).toBe(0)
		})

		test('rows_written reflects changes for UPDATE via all()', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Bob').run()
			const result = await d1.prepare("UPDATE users SET email = 'test@test.com'").all()
			expect(result.meta.rows_written).toBe(2)
			expect(result.meta.rows_read).toBe(2)
		})

		test('size_after is a positive number', async () => {
			const result = await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			expect(result.meta.size_after).toBeGreaterThan(0)
		})

		test('changed_db is true after write', async () => {
			const result = await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()
			expect(result.meta.changed_db).toBe(true)
		})

		test('changed_db is false after read', async () => {
			const result = await d1.prepare('SELECT * FROM users').all()
			expect(result.meta.changed_db).toBe(false)
		})
	})

	describe('persistence', () => {
		test('data persists across LocalD1Database instances sharing same Database', async () => {
			await d1.prepare('INSERT INTO users (name) VALUES (?)').bind('Alice').run()

			// Create a new D1 instance on the same underlying database
			const d1b = new LocalD1Database(db)
			const result = await d1b.prepare('SELECT * FROM users').all<{ name: string }>()
			expect(result.results).toHaveLength(1)
			expect(result.results[0]!.name).toBe('Alice')
		})
	})
})

describe('database files', () => {
	test('names with path separators and percent signs map to one file inside d1/ and back', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'd1-names-'))
		try {
			const names = ['my/ Database', '../escape', 'a\\b', '100%', 'plain-name']
			for (const name of names) {
				const db = openD1Database(dataDir, name)
				await db.exec(`CREATE TABLE t (name TEXT); INSERT INTO t VALUES ('${name.replace(/'/g, "''")}')`)
			}
			expect(readdirSync(dataDir)).toEqual(['d1'])
			const files = readdirSync(join(dataDir, 'd1')).filter(f => f.endsWith('.sqlite'))
			expect(files.map(d1DatabaseNameFromFile).sort()).toEqual([...names].sort())
			for (const name of names) {
				const row = await openD1Database(dataDir, name).prepare('SELECT name FROM t').first<{ name: string }>()
				expect(row).toEqual({ name })
			}
		} finally {
			rmSync(dataDir, { recursive: true, force: true })
		}
	})

	test('a database created under its verbatim name keeps its file', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'd1-legacy-'))
		try {
			mkdirSync(join(dataDir, 'd1'))
			for (const name of ['100%', 'a\\b']) {
				const legacy = new Database(join(dataDir, 'd1', `${name}.sqlite`))
				legacy.run(`CREATE TABLE t (name TEXT); INSERT INTO t VALUES ('${name}')`)
				legacy.close()
				const row = await openD1Database(dataDir, name).prepare('SELECT name FROM t').first<{ name: string }>()
				expect(row).toEqual({ name })
			}
			expect(readdirSync(join(dataDir, 'd1')).filter(f => f.endsWith('.sqlite')).sort()).toEqual(['100%.sqlite', 'a\\b.sqlite'])
		} finally {
			rmSync(dataDir, { recursive: true, force: true })
		}
	})

	test('a name that leaves d1/ never resolves to a file outside it', () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'd1-escape-'))
		try {
			writeFileSync(join(dataDir, 'escape.sqlite'), '')
			expect(dirname(d1DatabasePath(dataDir, '../escape'))).toBe(join(dataDir, 'd1'))
		} finally {
			rmSync(dataDir, { recursive: true, force: true })
		}
	})

	test('a file that is not a database has no name', () => {
		expect(d1DatabaseNameFromFile('db.sqlite-wal')).toBeNull()
	})
})

describe('dashboard console', () => {
	test('runs every statement and returns the result of the last', () => {
		const db = new Database(':memory:')
		const result = runConsoleQuery(db, "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a'), ('b'); SELECT v FROM t ORDER BY v")
		expect(result).toEqual({ columns: ['v'], rows: [{ v: 'a' }, { v: 'b' }], count: 2 })
	})

	test('reports the changes of a trailing write', () => {
		const db = new Database(':memory:')
		const result = runConsoleQuery(db, "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a'), ('b')")
		expect(result).toEqual({ columns: [], rows: [], count: 2, message: '2 row(s) affected' })
	})

	test('rolls back the leading statements when a later one fails', () => {
		const db = new Database(':memory:')
		db.run('CREATE TABLE t (v TEXT)')
		expect(() => runConsoleQuery(db, "INSERT INTO t VALUES ('a'); SELECT * FROM missing")).toThrow('no such table')
		expect(db.query('SELECT count(*) AS c FROM t').get()).toEqual({ c: 0 })
	})
})

describe('foreign keys', () => {
	const SCHEMA = `
		CREATE TABLE authors (id INTEGER PRIMARY KEY);
		CREATE TABLE books (id INTEGER PRIMARY KEY, author_id INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE);
		CREATE TABLE loans (id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL REFERENCES books(id));
	`
	const SEED = 'INSERT INTO authors VALUES (1), (2); INSERT INTO books VALUES (10, 1), (20, 2);'

	test('a row that references a missing parent is refused', async () => {
		await d1.prepare(SCHEMA).run()
		const orphan = d1.prepare('INSERT INTO books VALUES (30, 3)')
		await expect(orphan.run()).rejects.toThrow('D1_ERROR: FOREIGN KEY constraint failed')
		await expect(d1.batch([d1.prepare('INSERT INTO authors VALUES (1)'), orphan])).rejects.toThrow('FOREIGN KEY constraint failed')
		expect(await d1.prepare('SELECT count(*) AS c FROM authors').first<number>('c')).toBe(0)
	})

	test('deleting a parent cascades, or is refused while a child without a cascade references it', async () => {
		await d1.prepare(SCHEMA + SEED).run()
		await d1.prepare('INSERT INTO loans VALUES (100, 20)').run()
		await d1.prepare('DELETE FROM authors WHERE id = 1').run()
		expect((await d1.prepare('SELECT id FROM books').all()).results).toEqual([{ id: 20 }])
		await expect(d1.prepare('DELETE FROM authors WHERE id = 2').run()).rejects.toThrow('FOREIGN KEY constraint failed')
	})

	test('PRAGMA foreign_keys cannot turn enforcement off, defer_foreign_keys lasts for one query', async () => {
		await d1.prepare(SCHEMA).run()
		await d1.prepare('PRAGMA foreign_keys = OFF').run()
		await expect(d1.prepare('INSERT INTO books VALUES (30, 3)').run()).rejects.toThrow('FOREIGN KEY constraint failed')

		await d1.prepare('PRAGMA defer_foreign_keys = ON; INSERT INTO books VALUES (30, 3); INSERT INTO authors VALUES (3)').run()
		await d1.prepare('PRAGMA defer_foreign_keys = ON').run()
		await expect(d1.batch([d1.prepare('INSERT INTO books VALUES (40, 4)'), d1.prepare('INSERT INTO authors VALUES (4)')]))
			.rejects.toThrow('FOREIGN KEY constraint failed')
	})

	test('exec() reports a violation found at its commit as D1_EXEC_ERROR and writes nothing', async () => {
		await d1.prepare(SCHEMA).run()
		await expect(d1.exec('PRAGMA defer_foreign_keys = ON\nINSERT INTO books VALUES (30, 3)'))
			.rejects.toThrow('D1_EXEC_ERROR: FOREIGN KEY constraint failed')
		expect((await d1.prepare('SELECT id FROM books').all()).results).toEqual([])
	})

	test('the dashboard console enforces them too', () => {
		const db = new Database(':memory:')
		runConsoleQuery(db, SCHEMA)
		expect(() => runConsoleQuery(db, 'INSERT INTO books VALUES (30, 3)')).toThrow('FOREIGN KEY constraint failed')
		expect(() => runConsoleQuery(db, 'PRAGMA foreign_keys = OFF; INSERT INTO books VALUES (30, 3)')).toThrow('FOREIGN KEY constraint failed')
	})

	describe('in migrations', () => {
		async function migrate(migrations: Record<string, string>, check: (d1: LocalD1Database) => Promise<void>) {
			const dataDir = mkdtempSync(join(tmpdir(), 'd1-foreign-keys-'))
			try {
				const migrationsDir = join(dataDir, 'migrations')
				mkdirSync(migrationsDir)
				for (const [name, sql] of Object.entries(migrations)) writeFileSync(join(migrationsDir, name), sql)
				const exit = spyOn(process, 'exit').mockImplementation(code => {
					throw new Error(`exit ${code}`)
				})
				try {
					await applyMigrations([{ binding: 'DB', database_name: 'app', database_id: 'app', migrations_dir: migrationsDir }], dataDir)
						.catch(() => {})
				} finally {
					exit.mockRestore()
				}
				await check(openD1Database(dataDir, 'app'))
			} finally {
				rmSync(dataDir, { recursive: true, force: true })
			}
		}
		const applied = async (d1: LocalD1Database) => (await d1.prepare('SELECT name FROM d1_migrations ORDER BY id').raw()).flat()

		test('rebuilding a parent table through DROP TABLE cascades to its children', async () => {
			const rebuild = `
				PRAGMA foreign_keys = OFF;
				CREATE TABLE authors_new (id INTEGER PRIMARY KEY, name TEXT);
				INSERT INTO authors_new (id) SELECT id FROM authors;
				DROP TABLE authors;
				ALTER TABLE authors_new RENAME TO authors;
			`
			await migrate({ '0001.sql': SCHEMA + SEED, '0002.sql': rebuild }, async d1 => {
				expect(await applied(d1)).toEqual(['0001.sql', '0002.sql'])
				expect(await d1.prepare('SELECT count(*) AS c FROM authors').first<number>('c')).toBe(2)
				expect(await d1.prepare('SELECT count(*) AS c FROM books').first<number>('c')).toBe(0)
			})
		})

		test('a migration that leaves a broken reference is rolled back', async () => {
			const orphan = 'PRAGMA defer_foreign_keys = ON; INSERT INTO books VALUES (30, 3);'
			await migrate({ '0001.sql': SCHEMA + SEED, '0002.sql': orphan }, async d1 => {
				expect(await applied(d1)).toEqual(['0001.sql'])
				expect(await d1.prepare('SELECT count(*) AS c FROM books').first<number>('c')).toBe(2)
			})
		})
	})
})

describe('locked by another process', () => {
	const HOLD_MS = 1000
	const LOCK_AND_HOLD = `
		import { Database } from 'bun:sqlite'
		const [path, journalMode] = process.argv.slice(-2)
		const db = new Database(path, { create: true })
		db.run('PRAGMA journal_mode=' + journalMode)
		db.run('BEGIN EXCLUSIVE')
		db.run('CREATE TABLE holder (id INTEGER)')
		console.log(Date.now())
		await Bun.sleep(${HOLD_MS})
		db.run('COMMIT')
		db.close()
	`

	let dataDir: string
	let migrationsDir: string

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), 'd1-locked-'))
		migrationsDir = join(dataDir, 'migrations')
		mkdirSync(migrationsDir)
		mkdirSync(join(dataDir, 'd1'))
	})

	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true })
	})

	/** Runs `action` while another process holds the write lock, and checks that it waited for the release. */
	async function whileLocked(journalMode: 'WAL' | 'DELETE', action: () => Promise<unknown>) {
		const holder = Bun.spawn([process.execPath, '-e', LOCK_AND_HOLD, d1DatabasePath(dataDir, 'app'), journalMode], {
			stdout: 'pipe',
			stderr: 'inherit',
		})
		try {
			const { value } = await holder.stdout.getReader().read()
			const lockedAt = Number(new TextDecoder().decode(value))
			expect(lockedAt).toBeGreaterThan(0)
			await action()
			expect(Date.now() - lockedAt).toBeGreaterThan(HOLD_MS / 2)
			expect(await holder.exited).toBe(0)
		} finally {
			holder.kill()
			await holder.exited
		}
	}

	async function migrate() {
		const exit = spyOn(process, 'exit').mockImplementation(code => {
			throw new Error(`exit ${code}`)
		})
		try {
			return await applyMigrations([{ binding: 'DB', database_name: 'app', database_id: 'app', migrations_dir: migrationsDir }], dataDir)
		} finally {
			exit.mockRestore()
		}
	}

	test('applyMigrations waits before its first migration', async () => {
		writeFileSync(join(migrationsDir, '0001.sql'), 'CREATE TABLE t (id INTEGER)')
		await whileLocked('WAL', async () => expect(await migrate()).toBe(1))
	})

	test('applyMigrations waits inside a migration', async () => {
		writeFileSync(join(migrationsDir, '0001.sql'), 'CREATE TABLE t (id INTEGER)')
		await migrate()
		writeFileSync(join(migrationsDir, '0002.sql'), 'INSERT INTO t VALUES (1)')
		await whileLocked('WAL', async () => expect(await migrate()).toBe(1))
		expect(await openD1Database(dataDir, 'app').prepare('SELECT id FROM t').first<number>('id')).toBe(1)
	})

	test('applyMigrations waits to switch the file to WAL', async () => {
		writeFileSync(join(migrationsDir, '0001.sql'), 'CREATE TABLE t (id INTEGER)')
		await whileLocked('DELETE', async () => expect(await migrate()).toBe(1))
	})

	test('openD1Database waits to switch the file to WAL', async () => {
		await whileLocked('DELETE', async () => openD1Database(dataDir, 'app'))
	})
})

test('a migration with broken SQL ends the command with exit code 1 and leaves nothing applied from its file', async () => {
	const project = mkdtempSync(join(tmpdir(), 'd1-broken-'))
	try {
		mkdirSync(join(project, 'migrations'))
		writeFileSync(
			join(project, 'wrangler.json'),
			JSON.stringify({ name: 'app', d1_databases: [{ binding: 'DB', database_name: 'app', database_id: 'app', migrations_dir: 'migrations' }] }),
		)
		writeFileSync(join(project, 'migrations/0001.sql'), 'CREATE TABLE kept (id INTEGER)')
		writeFileSync(join(project, 'migrations/0002.sql'), 'CREATE TABLE dropped (id INTEGER); INSERT INTO missing VALUES (1);')
		const command = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/cli.ts'), 'd1', 'migrations', 'apply'], {
			cwd: project,
			stdout: 'ignore',
			stderr: 'pipe',
		})
		const stderr = await new Response(command.stderr).text()
		expect(await command.exited).toBe(1)
		expect(stderr).toContain('0002.sql: SQLiteError: no such table: missing')

		const d1 = openD1Database(join(project, '.lopata'), 'app')
		expect((await d1.prepare('SELECT name FROM d1_migrations').raw()).flat()).toEqual(['0001.sql'])
		expect((await d1.prepare("SELECT name FROM sqlite_master WHERE name IN ('kept', 'dropped')").raw()).flat()).toEqual(['kept'])
	} finally {
		rmSync(project, { recursive: true, force: true })
	}
})
