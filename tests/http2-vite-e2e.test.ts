import type { Subprocess } from 'bun'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { connect } from 'node:http2'
import { resolve } from 'node:path'

/** Requests over HTTP/2, which Vite speaks once it serves TLS. */

const VITE_BIN = resolve(import.meta.dir, '../node_modules/.bin/vite')
const FIXTURE = resolve(import.meta.dir, 'fixtures/service-binding-vite')
const PORT = 18892

let proc: Subprocess

function request(headers: Record<string, string>): Promise<{ status: number | undefined; body: string }> {
	return new Promise((done, fail) => {
		const session = connect(`https://localhost:${PORT}`, { rejectUnauthorized: false })
		session.on('error', fail)
		const stream = session.request(headers)
		let status: number | undefined
		let body = ''
		stream.on('response', response => status = response[':status'])
		stream.on('data', chunk => body += chunk)
		stream.on('error', fail)
		stream.on('end', () => {
			session.close()
			done({ status, body })
		})
		stream.end()
	})
}

beforeAll(async () => {
	proc = Bun.spawn(['bun', '--bun', VITE_BIN, 'dev', '--config', 'vite.tls.config.ts', '--port', String(PORT)], {
		cwd: FIXTURE,
		stdout: 'ignore',
		stderr: 'ignore',
	})
	const deadline = Date.now() + 60_000
	while (!(await fetch(`https://localhost:${PORT}/__dashboard`, { tls: { rejectUnauthorized: false } }).then(res => res.ok, () => false))) {
		if (proc.exitCode !== null) throw new Error(`Vite exited with ${proc.exitCode}`)
		if (Date.now() > deadline) throw new Error('Vite did not become ready')
		await Bun.sleep(200)
	}
}, 70_000)

afterAll(() => {
	proc?.kill()
	rmSync(resolve(FIXTURE, '.lopata'), { recursive: true, force: true })
})

test('the authority picks the worker, as the Host header does over HTTP/1.1', async () => {
	expect(await request({ ':path': '/', ':authority': `localhost:${PORT}` })).toEqual({ status: 200, body: 'main' })
	expect(await request({ ':path': '/', ':authority': `aux.localhost:${PORT}` })).toEqual({ status: 200, body: 'aux' })
})

test('a local endpoint refuses a foreign page', async () => {
	const path = '/__s3/NO_SUCH_BUCKET/key'
	expect((await request({ ':path': path, ':authority': `localhost:${PORT}` })).status).toBe(404)
	expect((await request({ ':path': path, ':authority': `localhost:${PORT}`, origin: 'https://example.com' })).status).toBe(403)
})
