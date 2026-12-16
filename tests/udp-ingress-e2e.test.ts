// UDP ingress in a worker run by `lopata dev`: a `connect` listener with `protocol: 'udp'` in the wrangler config hands
// each peer's flow to the worker's connect() handler in its worker thread.

import type { Subprocess, udp } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI = resolve(import.meta.dir, '../src/cli.ts')
const WORKER = resolve(import.meta.dir, 'fixtures/udp-worker.ts')
const decoder = new TextDecoder()

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const port = listener.port
	listener.stop(true)
	return port
}

/** A UDP port no socket holds right now. */
async function freeUdpPort(): Promise<number> {
	const socket = await Bun.udpSocket({ hostname: '127.0.0.1', port: 0 })
	const port = socket.port
	socket.close()
	return port
}

interface Peer {
	readonly port: number
	/** Send `data` and wait for the next reply datagram. */
	ask(data: string, timeoutMs?: number): Promise<string>
	next(timeoutMs?: number): Promise<string>
	close(): void
}

async function peer(target: number): Promise<Peer> {
	const inbox: string[] = []
	const socket: udp.Socket<'buffer'> = await Bun.udpSocket({
		hostname: '127.0.0.1',
		socket: {
			data(_socket, data) {
				inbox.push(decoder.decode(data))
			},
		},
	})
	async function next(timeoutMs = 3000): Promise<string> {
		const deadline = Date.now() + timeoutMs
		while (inbox.length === 0) {
			if (Date.now() > deadline) throw new Error('timed out waiting for a reply datagram')
			await Bun.sleep(10)
		}
		const reply = inbox.shift()
		if (reply === undefined) throw new Error('no reply')
		return reply
	}
	return {
		port: socket.port,
		next,
		ask(data, timeoutMs) {
			socket.send(data, target, '127.0.0.1')
			return next(timeoutMs)
		},
		close: () => socket.close(),
	}
}

describe('UDP ingress in a worker run by lopata dev', () => {
	let root: string
	let server: Subprocess
	let udpPort: number

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), 'lopata-udp-'))
		udpPort = await freeUdpPort()
		const httpPort = freePort()
		writeFileSync(
			join(root, 'wrangler.json'),
			JSON.stringify({
				name: 'udp',
				main: WORKER,
				// UDP ingress is on by default from this date.
				compatibility_date: '2026-12-16',
				connect: [{ protocol: 'udp', port: udpPort }],
			}),
		)
		server = Bun.spawn(['bun', CLI, 'dev', '--port', String(httpPort), '--listen', '127.0.0.1'], {
			cwd: root,
			stdout: Bun.file(join(root, 'out.log')),
			stderr: Bun.file(join(root, 'err.log')),
		})
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline) {
			if (server.exitCode !== null) throw new Error(`lopata dev exited: ${readFileSync(join(root, 'err.log'), 'utf8')}`)
			try {
				// The HTTP server starts after the connect listeners and the first generation.
				await fetch(`http://127.0.0.1:${httpPort}/`)
				return
			} catch {}
			await Bun.sleep(100)
		}
		throw new Error('lopata dev did not start')
	}, 40_000)

	afterAll(async () => {
		server?.kill()
		if (server) await server.exited
		if (root) rmSync(root, { recursive: true, force: true })
	})

	test('serves each source port as its own flow, one datagram per chunk, replies to the sender', async () => {
		const a = await peer(udpPort)
		const b = await peer(udpPort)
		try {
			const first = await a.ask('hello')
			const match = /^(\d+):127\.0\.0\.1:(\d+):5:hello$/.exec(first)
			expect(match?.[2]).toBe(String(a.port))
			const flowA = match?.[1]
			expect(await a.ask('')).toBe(`${flowA}:127.0.0.1:${a.port}:0:`)
			const reply = await b.ask('world')
			expect(reply).toMatch(new RegExp(`^\\d+:127\\.0\\.0\\.1:${b.port}:5:world$`))
			expect(reply.split(':')[0]).not.toBe(flowA)
			expect(await a.ask('again')).toBe(`${flowA}:127.0.0.1:${a.port}:5:again`)
		} finally {
			a.close()
			b.close()
		}
	})

	test('a timer-driven write reaches the peer, and returning from connect() ends the flow', async () => {
		const a = await peer(udpPort)
		try {
			const flow = (await a.ask('x')).split(':')[0]
			expect(await a.ask('ticks')).toBe('tick 1')
			expect(await a.next()).toBe('tick 2')
			expect(await a.ask('quit')).toBe(`${flow}:bye`)
			// The handler returned: the peer's next datagram starts a new flow. One that reaches the listener before the
			// return does joins the finished flow and is lost, as on Cloudflare, so the peer resends.
			let reply: string | null = null
			for (let attempt = 0; attempt < 5 && reply === null; attempt++) reply = await a.ask('y', 500).catch(() => null)
			expect(Number(reply?.split(':')[0])).toBeGreaterThan(Number(flow))
		} finally {
			a.close()
		}
	})
})
