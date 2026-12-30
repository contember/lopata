import type { Subprocess } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Which requests the dashboard API and the other local endpoints accept, on `lopata dev` and on the Vite plugin. */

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

interface Endpoint {
	method: string
	path: string
	body?: string
}

const HANDLERS: Endpoint[] = [
	{ method: 'GET', path: '/cdn-cgi/handler/scheduled' },
	{ method: 'POST', path: '/cdn-cgi/handler/email?from=a@example.com&to=b@example.com', body: 'Subject: x\r\n\r\nx' },
]

/** `endpoints`: the ones without authentication that belong to the page of their own origin only, as the API does. */
function accessCases(port: number, configuredHost: string, endpoints: Endpoint[]) {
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
		['a page on its own IPv6 host', { Host: `[::1]:${port}`, Origin: `http://[::1]:${port}` }],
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

	describe.each(endpoints)('$method $path', ({ method, path, body }) => {
		const status = async (headers: Record<string, string>) => {
			const res = await fetch(`http://${own}${path}`, { method, body, headers: { 'Content-Type': 'text/plain', ...headers } })
			await res.body?.cancel()
			return res.status
		}

		test.each(accepted)('accepts %s', async (_name, headers) => {
			expect(await status(headers)).not.toBe(403)
		})

		test.each(refused)('refuses %s', async (_name, headers) => {
			expect(await status(headers)).toBe(403)
		})
	})

	describe('the S3 endpoint', () => {
		const put = async (headers: Record<string, string>) => {
			const res = await fetch(`http://${own}/__s3/NO_SUCH_BUCKET/key`, { method: 'PUT', body: 'x', headers })
			return { status: res.status, body: await res.text() }
		}

		test.each<[string, Record<string, string>]>([
			...accepted,
			['a page on another local port', { Origin: 'http://localhost:3000' }],
			['a page on another local host', { Origin: 'https://shop.localhost' }],
			['a page on a loopback address', { Origin: 'http://127.0.0.1:3000' }],
			['a page on another port of the same address', { Host: `192.168.1.20:${port}`, Origin: 'http://192.168.1.20:3000' }],
			['a page on a configured host', { Origin: `https://${configuredHost}` }],
		])('accepts %s', async (_name, headers) => {
			const res = await put(headers)
			expect(res.status).toBe(404)
			expect(res.body).toContain('NoSuchBucket')
		})

		test.each<[string, Record<string, string>]>([
			['a page of another site', { Origin: 'https://example.com' }],
			['a page of another site on an IP address', { Origin: 'http://203.0.113.5' }],
			['a page of a site named like a loopback address', { Origin: 'http://127.example.com' }],
			['an opaque origin', { Origin: 'null' }],
			['an unknown host', { Host: `example.com:${port}` }],
			['an unknown host with a matching Origin', { Host: `example.com:${port}`, Origin: `http://example.com:${port}` }],
		])('refuses %s', async (_name, headers) => {
			expect((await put(headers)).status).toBe(403)
		})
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
		writeFileSync(join(dir, 'lopata.config.ts'), "export default { main: './wrangler.jsonc', hosts: ['*.Example.test', '192.168.1.30'] }")
		const env = { ...process.env, LOPATA_ARTIFACTS_BASE_URL: 'http://artifacts.example.org/__artifacts/git' }
		proc = Bun.spawn(['bun', CLI_PATH, 'dev', '--host', '--port', String(CLI_PORT)], { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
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

	accessCases(CLI_PORT, 'app.example.test', [
		...HANDLERS,
		{ method: 'POST', path: '/cdn-cgi/handler/queues/jobs/messages/pull', body: '{}' },
		{ method: 'POST', path: '/cdn-cgi/handler/queues/jobs/messages/ack', body: '{"acks":[]}' },
		{ method: 'GET', path: '/__artifacts/git/no-such-repo.git/info/refs?service=git-upload-pack' },
	])

	test('the S3 endpoint accepts a page on a configured IP address', async () => {
		const res = await fetch(`http://localhost:${CLI_PORT}/__s3/NO_SUCH_BUCKET/key`, { method: 'PUT', headers: { Origin: 'http://192.168.1.30:3000' } })
		expect(res.status).toBe(404)
	})

	test.each(['host.docker.internal', 'artifacts.example.org'])('a container calls through %s', async (host) => {
		const res = await fetch(`http://localhost:${CLI_PORT}/__artifacts/git/no-such-repo.git/info/refs`, { headers: { Host: `${host}:${CLI_PORT}` } })
		expect(res.status).toBe(404)
	})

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

	accessCases(VITE_PORT, 'app.example.test', HANDLERS)
})
