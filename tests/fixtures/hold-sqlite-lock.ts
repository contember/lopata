import { Database } from 'bun:sqlite'

/** Holds the write lock of the database given as the argument until stdin closes. */
const db = new Database(process.argv[2])
db.run('PRAGMA busy_timeout=5000')
db.run('BEGIN IMMEDIATE')
console.log('locked')
await Bun.stdin.text()
db.run('ROLLBACK')
db.close()
