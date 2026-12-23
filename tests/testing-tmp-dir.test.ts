import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const testingModule = resolve(import.meta.dir, '../src/testing/index.ts')

/** A test file that writes an R2 object in one environment and checks in a second test that it is still there. */
function fixture(dispose: boolean): string {
	return `
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { createTestEnv } from ${JSON.stringify(testingModule)}

let t
beforeAll(async () => {
	t = await createTestEnv({ bindings: { BUCKET: 'r2' } })
})
test('write', async () => {
	await t.env.BUCKET.put('key', 'value')
	expect(readdirSync(process.env.TMPDIR).some(name => name.startsWith('lopata-test'))).toBe(true)
	Bun.gc(true)
})
test('read', async () => {
	expect(await (await t.env.BUCKET.get('key')).text()).toBe('value')
})
${dispose ? 'afterAll(() => t.dispose())' : ''}
`
}

describe('temporary directories of test environments', () => {
	let project: string
	let tmp: string

	beforeEach(() => {
		project = mkdtempSync(join(tmpdir(), 'tmp-dir-project-'))
		tmp = mkdtempSync(join(tmpdir(), 'tmp-dir-root-'))
	})

	afterEach(() => {
		rmSync(project, { recursive: true, force: true })
		rmSync(tmp, { recursive: true, force: true })
	})

	const leftovers = () => readdirSync(tmp).filter(name => name.startsWith('lopata-test'))

	async function run(args: string[], env: Record<string, string> = {}): Promise<void> {
		const proc = Bun.spawn([process.execPath, ...args], {
			cwd: project,
			env: { ...process.env, TMPDIR: tmp, ...env },
			stdout: 'ignore',
			stderr: 'pipe',
		})
		const stderr = await proc.stderr.text()
		expect(await proc.exited, stderr).toBe(0)
		// The removal starts when the process exits, so it can finish shortly after
		const deadline = Date.now() + 5_000
		while (leftovers().length > 0 && Date.now() < deadline) await Bun.sleep(10)
		expect(leftovers()).toEqual([])
	}

	for (const dispose of [true, false]) {
		for (const flags of [[], ['--isolate'], ['--parallel=2']]) {
			test(`${['bun test', ...flags].join(' ')} leaves none when environments are ${dispose ? 'disposed' : 'never disposed'}`, async () => {
				for (const name of ['a', 'b', 'c']) await Bun.write(join(project, `${name}.test.ts`), fixture(dispose))
				await run(['test', ...flags])
			}, 20_000)
		}
	}

	test('a plain script leaves none when its environment is never disposed', async () => {
		await Bun.write(
			join(project, 'script.ts'),
			`import { createTestEnv } from ${JSON.stringify(testingModule)}
const t = await createTestEnv({ bindings: { BUCKET: 'r2' } })
await t.env.BUCKET.put('key', 'value')`,
		)
		await run(['script.ts'])
	}, 20_000)

	test('without the POSIX tools a disposed environment leaves none', async () => {
		await Bun.write(join(project, 'a.test.ts'), fixture(true))
		await run(['test'], { PATH: project })
	}, 20_000)

	test('an environment works after the directory of an earlier one was deleted', async () => {
		await Bun.write(
			join(project, 'script.ts'),
			`import { mkdirSync, rmSync } from 'node:fs'
import { createTestEnv } from ${JSON.stringify(testingModule)}
const outer = process.env.TMPDIR
process.env.TMPDIR = outer + '/sandbox'
mkdirSync(process.env.TMPDIR)
await createTestEnv({ bindings: { BUCKET: 'r2' } })
rmSync(process.env.TMPDIR, { recursive: true })
process.env.TMPDIR = outer
const t = await createTestEnv({ bindings: { BUCKET: 'r2' } })
await t.env.BUCKET.put('key', 'value')`,
		)
		await run(['script.ts'])
	}, 20_000)
})
