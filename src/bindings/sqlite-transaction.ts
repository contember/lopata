import { type Database, SQLiteError } from 'bun:sqlite'

export interface OpenTransaction {
	commit(): void
	rollback(): void
}

let nextSavepointId = 0

/** The transactions of a connection that wait for its first write, outermost first. */
const waitingTransactions = new WeakMap<Database, WaitingTransaction[]>()

/**
 * Opens a transaction on `db`, or a savepoint when one is already open. The transaction takes the write lock at once:
 * one that reads first and writes later fails with `database is locked` when another connection wrote in between, and
 * `busy_timeout` does not cover that.
 */
export function openTransaction(db: Database): OpenTransaction {
	beforeWrite(db)
	return begin(db)
}

/**
 * Like `openTransaction()`, but takes the lock only at the first write on `db`, so a transaction that has only read so far
 * does not block the other connections while it awaits something. Every write on `db` has to call `beforeWrite()`.
 */
export function openTransactionOnFirstWrite(db: Database): OpenTransaction {
	const waiting = waitingTransactions.get(db) ?? []
	waitingTransactions.set(db, waiting)
	const transaction = new WaitingTransaction(db, waiting)
	waiting.push(transaction)
	return transaction
}

/** Opens the transactions that wait for a write on `db`, in the order they nest. */
export function beforeWrite(db: Database): void {
	const waiting = waitingTransactions.get(db)
	while (waiting?.[0]) waiting[0].open()
}

export function isInTransaction(db: Database): boolean {
	return db.inTransaction || (waitingTransactions.get(db)?.length ?? 0) > 0
}

class WaitingTransaction implements OpenTransaction {
	private opened: OpenTransaction | null = null

	constructor(private readonly db: Database, private readonly waiting: WaitingTransaction[]) {}

	/** Stays in the queue when the lock is not available. */
	open(): void {
		this.opened = begin(this.db)
		this.stopWaiting()
	}

	commit(): void {
		this.stopWaiting()
		this.opened?.commit()
	}

	rollback(): void {
		this.stopWaiting()
		this.opened?.rollback()
	}

	private stopWaiting(): void {
		const index = this.waiting.indexOf(this)
		if (index !== -1) this.waiting.splice(index, 1)
	}
}

function begin(db: Database): OpenTransaction {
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
