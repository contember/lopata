import type { Database } from 'bun:sqlite'

/** Opening quote → closing quote. SQLite accepts all four for literals/identifiers. */
const QUOTES: Record<string, string> = { "'": "'", '"': '"', '`': '`', '[': ']' }

const WORD = /[A-Za-z_][A-Za-z0-9_$]*/g

/**
 * A `CREATE TRIGGER … BEGIN …; …; END` body contains semicolons that don't end the
 * statement. The trigger is complete once its unquoted text ends with the END that
 * closes BEGIN, i.e. there is one more END than there are CASE expressions (each
 * `CASE … END` inside the body contributes its own END).
 *
 * `bare` is the statement with quoted spans and comments blanked out, so keywords
 * inside literals and identifiers don't count.
 */
function isOpenTrigger(bare: string): boolean {
	const words = (bare.match(WORD) ?? []).map((w) => w.toUpperCase())
	let start = 0
	if (words[start] !== 'CREATE') return false
	start++
	if (words[start] === 'TEMP' || words[start] === 'TEMPORARY') start++
	if (words[start] !== 'TRIGGER') return false

	let cases = 0
	let ends = 0
	for (const w of words) {
		if (w === 'CASE') cases++
		else if (w === 'END') ends++
	}
	return words.at(-1) !== 'END' || ends <= cases
}

/**
 * Split SQL text into individual statements, respecting string literals and quoted
 * identifiers (`'…'`, `"…"`, `` `…` ``, `[…]`), line comments (--), block comments,
 * and semicolons inside a trigger body.
 *
 * Comments stay in the statement text: SQLite stores a CREATE statement's text in
 * sqlite_schema as given, and workerd hands it the original text. Comment-only parts
 * yield no statement.
 */
export function splitStatements(sql: string): string[] {
	const statements: string[] = []
	let current = ''
	let bare = ''
	let i = 0
	const len = sql.length

	const flush = () => {
		if (bare.trim().length > 0) statements.push(current.trim())
		current = ''
		bare = ''
	}

	while (i < len) {
		const ch = sql[i]!

		const close = QUOTES[ch]
		if (close !== undefined) {
			current += ch
			i++
			while (i < len) {
				const c = sql[i]!
				current += c
				i++
				if (c !== close) continue
				// '' "" `` escape the quote; brackets have no escape
				if (close !== ']' && sql[i] === close) {
					current += close
					i++
					continue
				}
				break
			}
			bare += ' '
			continue
		}

		// Line comment --
		if (ch === '-' && sql[i + 1] === '-') {
			const start = i
			i += 2
			while (i < len && sql[i] !== '\n') i++
			current += sql.slice(start, i)
			bare += ' '
			continue
		}

		// Block comment /* ... */
		if (ch === '/' && sql[i + 1] === '*') {
			const start = i
			i += 2
			while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++
			i = i + 1 < len ? i + 2 : len // skip */, or the rest of an unterminated comment
			current += sql.slice(start, i)
			bare += ' '
			continue
		}

		if (ch === ';' && !isOpenTrigger(bare)) {
			flush()
			i++
			continue
		}

		current += ch
		bare += ch
		i++
	}

	flush()
	return statements
}

const LEADING_COMMENTS = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/

/** `sql` without the whitespace and comments before its first token, e.g. to read its leading keyword. */
export function stripLeadingComments(sql: string): string {
	return sql.replace(LEADING_COMMENTS, '')
}

/**
 * True when `sql` may hold more than one statement: it has a `;` anywhere but at
 * its very end. A cheap pre-check so the common single-statement query skips the
 * splitter entirely (a `;` inside a literal only costs a split that yields one).
 */
export function mayHaveMultipleStatements(sql: string): boolean {
	const idx = sql.indexOf(';')
	return idx !== -1 && sql.slice(idx + 1).replace(/;/g, '').trim().length > 0
}

const MULTI_STATEMENT_PARAMS_ERROR = 'When executing multiple SQL statements in a single call, only the last statement can have parameters.'

const FOREIGN_KEYS_PRAGMA = /^PRAGMA\s+["'`[]?foreign_keys\b/i
const READ_STATEMENT = /^(?:PRAGMA|SELECT)\b/i

/**
 * Runs every statement in `sql`, all or nothing, and returns what `runLast` makes of the last one, as workerd's
 * D1 and DO SQL do. bun:sqlite compiles only the first statement and silently drops the rest, so the leading
 * ones run here without parameters, each compiled after the previous one ran (it may depend on its DDL).
 * `ranLeading` tells `runLast` whether any statement ran before it.
 *
 * `PRAGMA foreign_keys` does nothing in a transaction. With `foreignKeysPragma: 'applies'` those ahead of the first
 * write run before it starts, as in a Durable Object, where workerd opens the transaction only at the first write.
 */
export function runStatements<T>(
	db: Database,
	sql: string,
	runLast: (lastSql: string, ranLeading: boolean) => T,
	foreignKeysPragma: 'applies' | 'ignored' = 'ignored',
): T {
	const statements = mayHaveMultipleStatements(sql) ? splitStatements(sql) : []
	const lastSql = statements.pop() ?? sql
	if (statements.length === 0) return runLast(lastSql, false)

	if (foreignKeysPragma === 'applies') {
		const firstWrite = [...statements, lastSql].findIndex(s => !READ_STATEMENT.test(stripLeadingComments(s)))
		if (firstWrite === -1) {
			for (const leadingSql of statements) runLeadingStatement(db, leadingSql)
			return runLast(lastSql, true)
		}
		const pragmas = statements.slice(0, firstWrite).filter(s => FOREIGN_KEYS_PRAGMA.test(stripLeadingComments(s)))
		for (const pragma of pragmas) runLeadingStatement(db, pragma)
	}
	return inSavepoint(db, () => {
		for (const leadingSql of statements) runLeadingStatement(db, leadingSql)
		return runLast(lastSql, true)
	})
}

function runLeadingStatement(db: Database, sql: string): void {
	const stmt = db.prepare(sql)
	try {
		if (stmt.paramsCount > 0) throw new Error(MULTI_STATEMENT_PARAMS_ERROR)
		stmt.run()
	} finally {
		stmt.finalize()
	}
}

/** Runs `fn` all or nothing. Savepoints nest, so this works inside an open transaction or another savepoint. */
export function inSavepoint<T>(db: Database, fn: () => T): T {
	db.run('SAVEPOINT lopata_statements')
	try {
		const result = fn()
		db.run('RELEASE lopata_statements')
		return result
	} catch (e) {
		try {
			db.run('ROLLBACK TO lopata_statements')
			db.run('RELEASE lopata_statements')
		} catch {
			// ON CONFLICT ROLLBACK and similar failures already unwound the whole transaction, savepoint included.
		}
		throw e
	}
}
