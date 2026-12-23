import { existsSync, mkdtempSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * `bun test` runs no `exit` handler, and a file-level `afterAll` runs before later test files. So a background shell
 * blocks on a FIFO this process holds open; the kernel closes it on any exit, and the shell removes the directory.
 */
const REMOVE_AFTER_EXIT = `
exec 3<"$1/alive" || exit 1
{ trap '' HUP INT TERM; cat <&3; rm -rf -- "$1"; } </dev/null >/dev/null 2>&1 &
`

/** False when the system lacks the POSIX tools; then nothing removes the directory after the exit. */
function removeAfterExit(dir: string): boolean {
	if (!Bun.which('sh') || !Bun.which('mkfifo')) return false
	const fifo = join(dir, 'alive')
	if (!Bun.spawnSync(['mkfifo', fifo]).success) return false
	// Opened before the shell starts, so the shell's own open cannot block. The descriptor stays open on purpose.
	openSync(fifo, 'r+')
	return Bun.spawnSync(['sh', '-c', REMOVE_AFTER_EXIT, 'sh', dir], { stdio: ['ignore', 'ignore', 'ignore'] }).success
}

let processDir: string | undefined

/**
 * A new directory inside the one temporary directory of this process, which is removed after the process exits.
 * Where that is not possible it stands alone, so that disposing its environment still leaves nothing behind.
 */
export function createTestTmpDir(prefix: string): string {
	// A test may have deleted the directory, for example with a sandbox TMPDIR it was created in
	if (processDir === undefined || !existsSync(processDir)) {
		const dir = mkdtempSync(join(tmpdir(), 'lopata-test-'))
		if (!removeAfterExit(dir)) return dir
		processDir = dir
	}
	return mkdtempSync(join(processDir, prefix))
}
