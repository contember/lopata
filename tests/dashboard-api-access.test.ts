import type { Subprocess } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Which requests the dashboard API accepts, on `lopata dev` and on the Vite plugin. */

const CLI_PATH = resolve(import.meta.dir, '../src/cli.ts')
const VITE_BIN = resolve(import.meta.dir, '../node_modules/.bin/vite')
const VITE_FIXTURE = resolve(import.meta.dir, 'fixtures/class-entrypoint-vite-worker')
const CLI_PORT = 18890
const VITE_PORT = 18891

async function untilReady(port: number, proc: Subprocess): Promise<void> {
	const deadline = Date.now() + 60_000
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) throw new Error(`The server on :${port} exited with ${proc.exitCode}`)
		try {
			const res = await fetch(`http://localhost:${port}/__dashboard`)
			if (res.ok) return
		} catch {
			// not listening yet
		}
		await Bun.sleep(200)
	}
	throw new Error(`The server on :${port} did not become ready`)
}

function accessCases(port: number, configuredHost: string) {
	const own = `localhost:${port}`
	const call = (headers: Record<string, string>) =>
		fetch(`http://${own}/__api/rpc`, {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain', ...headers },
			body: JSON.stringify({ procedure: 'overview.get', input: {} }),
		})
	/** `open` once the first trace batch arrives, `refused` when the upgrade is. */
	const connect = (headers: Record<string, string>) =>
		new Promise<'open' | 'refused'>((done) => {
			const ws = new WebSocket(`ws://${own}/__api/traces/ws`, { headers })
			ws.onmessage = () => {
				done('open')
				ws.close()
			}
			ws.onerror = () => done('refused')
			ws.onclose = () => done('refused')
		})

	const accepted: [string, Record<string, string>][] = [
		['a client that sends no Origin', {}],
		['the dashboard itself', { 'Origin': `http://${own}`, 'Sec-Fetch-Site': 'same-origin' }],
		['the dashboard behind a TLS proxy', { Host: 'app.localhost', Origin: 'https://app.localhost' }],
		['a TLS proxy that names the default port', { Host: 'app.localhost:443', Origin: 'https://app.localhost' }],
		['an IPv4 host', { Host: `192.168.1.20:${port}`, Origin: `http://192.168.1.20:${port}` }],
		['an IPv6 host', { Host: `[::1]:${port}` }],
		['a configured host', { Host: `${configuredHost}:${port}`, Origin: `http://${configuredHost}:${port}` }],
	]
	const refused: [string, Record<string, string>][] = [
		['a page of another site', { Origin: 'https://example.com' }],
		['a page on another port of a TLS proxy', { Host: 'app.localhost:443', Origin: 'https://app.localhost:8443' }],
		['a page on another local port', { Origin: 'http://localhost:3000' }],
		['an opaque origin', { Origin: 'null' }],
		['an origin without a host', { Host: 'localhost', Origin: 'file://' }],
		['a cross-site request without an Origin', { 'Sec-Fetch-Site': 'cross-site' }],
		['an unknown host', { Host: `example.com:${port}` }],
		['an unknown host with a matching Origin', { Host: `example.com:${port}`, Origin: `http://example.com:${port}` }],
	]

	test.each(accepted)('accepts %s', async (_name, headers) => {
		const res = await call(headers)
		expect(res.status).toBe(200)
		await res.body?.cancel()
		expect(await connect(headers)).toBe('open')
	})

	test.each(refused)('refuses %s', async (_name, headers) => {
		const res = await call(headers)
		expect(res.status).toBe(403)
		await res.body?.cancel()
		expect(await connect(headers)).toBe('refused')
	})

	// Vite answers a preflight itself and names the origins of its own `server.cors`: by default the local ones.
	test('no response permits another origin', async () => {
		const headers = { Origin: 'https://example.com' }
		const preflight = await fetch(`http://${own}/__api/rpc`, { method: 'OPTIONS', headers })
		expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
		expect((await call(headers)).headers.get('access-control-allow-origin')).toBeNull()
		expect((await call({})).headers.get('access-control-allow-origin')).toBeNull()
	})

	test('an R2 download is refused to another site too', async () => {
		const res = await fetch(`http://${own}/__api/r2/download?bucket=b&key=k`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })
		expect(res.status).toBe(403)
	})
}

describe('lopata dev', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lopata-api-access-'))
	let proc: Subprocess<'ignore', 'pipe', 'pipe'>
	let output = ''

	beforeAll(async () => {
		writeFileSync(join(dir, 'index.ts'), 'export default { fetch: () => new Response("ok") }')
		writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify({ name: 'app', main: 'index.ts', compatibility_date: '2026-02-24' }))
		writeFileSync(join(dir, 'lopata.config.ts'), "export default { main: './wrangler.jsonc', hosts: ['*.Example.test'] }")
		proc = Bun.spawn(['bun', CLI_PATH, 'dev', '--host', '--port', String(CLI_PORT)], { cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
		for (const stream of [proc.stdout, proc.stderr]) {
			void (async () => {
				for await (const chunk of stream) output += new TextDecoder().decode(chunk)
			})()
		}
		await untilReady(CLI_PORT, proc)
	}, 70_000)

	afterAll(() => {
		proc?.kill()
		rmSync(dir, { recursive: true, force: true })
	})

	accessCases(CLI_PORT, 'app.example.test')

	test('--host warns that the dashboard API is reachable from the network', () => {
		expect(output).toMatch(/WARNING: .*dashboard API/)
	})
})

describe('Vite plugin', () => {
	let proc: Subprocess

	beforeAll(async () => {
		// Vite adds this host to `server.allowedHosts`, as a project's own config would.
		const env = { ...process.env, __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: '.example.test' }
		proc = Bun.spawn(['bun', '--bun', VITE_BIN, 'dev', '--port', String(VITE_PORT)], { cwd: VITE_FIXTURE, env, stdout: 'ignore', stderr: 'ignore' })
		await untilReady(VITE_PORT, proc)
	}, 70_000)

	afterAll(() => {
		proc?.kill()
		rmSync(resolve(VITE_FIXTURE, '.lopata'), { recursive: true, force: true })
	})

	accessCases(VITE_PORT, 'app.example.test')
})
