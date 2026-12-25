import { type Database, SQLiteError } from 'bun:sqlite'

export interface OpenTransaction {
	commit(): void
	rollback(): void
}

let nextSavepointId = 0

/**
 * Opens a transaction on `db`, or a savepoint when one is already open. The transaction takes the write lock at once:
 * one that reads first and writes later fails with `database is locked` when another connection wrote in between, and
 * `busy_timeout` does not cover that.
 */
export function openTransaction(db: Database): OpenTransaction {
	if (!db.inTransaction) {
		db.run('BEGIN IMMEDIATE')
		return {
			commit: () => db.run('COMMIT'),
			rollback: () => {
				// SQLite ends the transaction by itself on some failures, such as ON CONFLICT ROLLBACK or a full disk.
				if (db.inTransaction) db.run('ROLLBACK')
			},
		}
	}
	const name = `lopata_${nextSavepointId++}`
	db.run(`SAVEPOINT ${name}`)
	return {
		commit: () => db.run(`RELEASE ${name}`),
		rollback: () => {
			if (!db.inTransaction) return
			db.run(`ROLLBACK TO ${name}`)
			db.run(`RELEASE ${name}`)
		},
	}
}

/** Runs `fn` all or nothing, also inside an open transaction. */
export function runInTransaction<T>(db: Database, fn: () => T): T {
	const transaction = openTransaction(db)
	try {
		const result = fn()
		transaction.commit()
		return result
	} catch (e) {
		transaction.rollback()
		throw e
	}
}

export function isDatabaseLocked(e: unknown): boolean {
	return e instanceof SQLiteError && (e.code?.startsWith('SQLITE_BUSY') ?? false)
}
