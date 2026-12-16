// UDP ingress: a UDP listener groups each peer's datagrams into one flow served by one connect() handler call, as
// workerd's UDP socket does (src/workerd/server/tests/udp-connect).

import type { udp } from 'bun'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveConnection, type Socket } from '../src/bindings/sockets'
import { loadConfig } from '../src/config'
import { startUdpListener, type UdpListener, type UdpListenerOptions } from '../src/udp-flows'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

type Handler = (socket: Socket) => Promise<void>

const cleanup: (() => void)[] = []
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn()
})

/** A listener whose flows run `handler` in this thread, as a worker's connect() handler would. */
async function listen(handler: Handler, options: Partial<UdpListenerOptions> = {}): Promise<UdpListener> {
	const listener = await startUdpListener({
		hostname: '127.0.0.1',
		port: 0,
		...options,
		dispatch: (port, info) => {
			void serveConnection(port, info, async (socket, accept) => {
				accept()
				await handler(socket)
			}, 'udp').catch(() => {})
		},
	})
	cleanup.push(() => listener.stop())
	return listener
}

interface Client {
	readonly port: number
	send(data: string | Uint8Array): void
	/** The next reply datagram, or a rejection after `timeoutMs`. */
	next(timeoutMs?: number): Promise<string>
	/** Every reply that arrives within `ms`. */
	collect(ms: number): Promise<string[]>
}

async function client(target: UdpListener): Promise<Client> {
	const inbox: string[] = []
	let wake: (() => void) | null = null
	const socket: udp.Socket<'buffer'> = await Bun.udpSocket({
		hostname: '127.0.0.1',
		socket: {
			data(_socket, data) {
				inbox.push(decoder.decode(data))
				wake?.()
			},
		},
	})
	cleanup.push(() => socket.close())
	return {
		port: socket.port,
		send: data => {
			socket.send(data, target.port, '127.0.0.1')
		},
		async next(timeoutMs = 2000) {
			const deadline = Date.now() + timeoutMs
			while (inbox.length === 0) {
				if (Date.now() > deadline) throw new Error('timed out waiting for a reply datagram')
				await new Promise<void>(resolve => {
					wake = resolve
					setTimeout(resolve, 20)
				})
			}
			const reply = inbox.shift()
			if (reply === undefined) throw new Error('no reply')
			return reply
		},
		async collect(ms) {
			await Bun.sleep(ms)
			return inbox.splice(0)
		},
	}
}

/** Echoes every datagram prefixed with the flow's number, so a reply shows which connect() call served it. */
function echoHandler(): { handler: Handler; flows: () => number } {
	let flows = 0
	return {
		flows: () => flows,
		handler: async socket => {
			const flow = ++flows
			const writer = socket.writable.getWriter()
			for await (const datagram of socket.readable) {
				await writer.write(encoder.encode(`${flow}:${socket.protocol}:${decoder.decode(datagram)}`))
			}
		},
	}
}

describe('UDP ingress', () => {
	test('each chunk is one datagram and each write sends one back, empty ones too', async () => {
		const sizes: number[] = []
		const listener = await listen(async socket => {
			const writer = socket.writable.getWriter()
			for await (const datagram of socket.readable) {
				sizes.push(datagram.byteLength)
				await writer.write(datagram)
			}
		})
		const peer = await client(listener)
		const big = 'X'.repeat(9000)
		for (const payload of ['a', 'bb', '', 'ccc', big]) peer.send(payload)
		const replies = [await peer.next(), await peer.next(), await peer.next(), await peer.next(), await peer.next()]
		expect(replies).toEqual(['a', 'bb', '', 'ccc', big])
		expect(sizes).toEqual([1, 2, 0, 3, 9000])
	})

	test('the socket reports protocol "udp", the peer as remoteAddress and the listener as localAddress', async () => {
		const listener = await listen(async socket => {
			const info = await socket.opened
			const writer = socket.writable.getWriter()
			await writer.write(encoder.encode(JSON.stringify({ protocol: socket.protocol, ...info })))
			for await (const _ of socket.readable) break
		})
		const peer = await client(listener)
		peer.send('hello')
		expect(JSON.parse(await peer.next())).toEqual({
			protocol: 'udp',
			remoteAddress: `127.0.0.1:${peer.port}`,
			localAddress: `127.0.0.1:${listener.port}`,
		})
	})

	test('datagrams from one source port share a flow; another source port gets its own', async () => {
		const echo = echoHandler()
		const listener = await listen(echo.handler)
		const a = await client(listener)
		const b = await client(listener)
		a.send('a1')
		expect(await a.next()).toBe('1:udp:a1')
		b.send('b1')
		expect(await b.next()).toBe('2:udp:b1')
		a.send('a2')
		b.send('b2')
		expect(await a.next()).toBe('1:udp:a2')
		expect(await b.next()).toBe('2:udp:b2')
		expect(echo.flows()).toBe(2)
		// Neither peer saw the other's replies.
		expect(await a.collect(100)).toEqual([])
		expect(await b.collect(0)).toEqual([])
	})

	test('a timer can write to the peer without a new inbound datagram', async () => {
		const listener = await listen(async socket => {
			const writer = socket.writable.getWriter()
			const reader = socket.readable.getReader()
			await reader.read()
			for (let tick = 1; tick <= 3; tick++) {
				await Bun.sleep(30)
				await writer.write(encoder.encode(`tick ${tick}`))
			}
		})
		const peer = await client(listener)
		peer.send('start')
		expect([await peer.next(), await peer.next(), await peer.next()]).toEqual(['tick 1', 'tick 2', 'tick 3'])
	})

	test('the flow closes when the handler settles: late writes fail and the next datagram starts a new flow', async () => {
		let flows = 0
		let lateWrite: Promise<unknown> | null = null
		const listener = await listen(async socket => {
			const flow = ++flows
			const writer = socket.writable.getWriter()
			const reader = socket.readable.getReader()
			const { value } = await reader.read()
			await writer.write(encoder.encode(`${flow}:${decoder.decode(value)}`))
			if (flow === 1) {
				lateWrite = Bun.sleep(20).then(() => writer.write(encoder.encode('late')))
				lateWrite.catch(() => {})
			}
		})
		const peer = await client(listener)
		peer.send('x')
		expect(await peer.next()).toBe('1:x')
		await Bun.sleep(50)
		expect(lateWrite).not.toBeNull()
		await expect(lateWrite).rejects.toThrow(TypeError)
		peer.send('y')
		expect(await peer.next()).toBe('2:y')
		expect(await peer.collect(50)).toEqual([])
	})

	test('a read that waits past the idle timeout ends the flow; the peer then starts a new one', async () => {
		let ended = 0
		let closed = false
		const listener = await listen(async socket => {
			const writer = socket.writable.getWriter()
			for await (const datagram of socket.readable) await writer.write(datagram)
			ended++
			await socket.closed
			closed = true
			// The flow ended, but replies still reach the peer until the handler settles.
			await writer.write(encoder.encode('bye'))
		}, { idleTimeoutMs: 100 })
		const peer = await client(listener)
		peer.send('x')
		expect(await peer.next()).toBe('x')
		expect(await peer.next()).toBe('bye')
		expect(ended).toBe(1)
		expect(closed).toBe(true)
		peer.send('y')
		expect(await peer.next()).toBe('y')
	})

	test('a flow drops datagrams that would exceed maxPendingBytes', async () => {
		const listener = await listen(async socket => {
			const writer = socket.writable.getWriter()
			const reader = socket.readable.getReader()
			const { value: ping } = await reader.read()
			await writer.write(ping)
			await Bun.sleep(300)
			for (;;) {
				const { value, done } = await reader.read()
				if (done) break
				await writer.write(value)
			}
		}, { maxPendingBytes: 95 })
		const peer = await client(listener)
		peer.send('p')
		expect(await peer.next()).toBe('p')
		for (const byte of ['0', '1', '2', '3', '4', '5']) peer.send(byte)
		// As in workerd, a one-byte datagram counts 25 bytes, so three fit.
		expect(await peer.collect(600)).toEqual(['0', '1', '2'])
	})

	test('writes take ArrayBuffer and ArrayBufferView values and reject anything else', async () => {
		let error: unknown = null
		const listener = await listen(async socket => {
			// What user JavaScript may pass, whatever the declared chunk type.
			const writer: WritableStreamDefaultWriter<unknown> = socket.writable.getWriter()
			await socket.readable.getReader().read()
			await writer.write(encoder.encode('ab').buffer)
			await writer.write(new DataView(encoder.encode('cd').buffer))
			error = await writer.write('text').catch((e: unknown) => e)
		})
		const peer = await client(listener)
		peer.send('go')
		expect([await peer.next(), await peer.next()]).toEqual(['ab', 'cd'])
		await Bun.sleep(20)
		expect(error).toBeInstanceOf(TypeError)
		expect(String(error)).toContain('only accepts ArrayBuffer or ArrayBufferView values')
	})
})

describe('UDP listener config', () => {
	const root = mkdtempSync(join(tmpdir(), 'lopata-udp-config-'))
	afterAll(() => rmSync(root, { recursive: true, force: true }))

	function load(connect: unknown[]): Promise<unknown> {
		const path = join(root, 'wrangler.json')
		writeFileSync(path, JSON.stringify({ name: 'udp', connect }))
		return loadConfig(path)
	}

	test('accepts idle_timeout_ms and max_pending_bytes on udp listeners only', async () => {
		expect(await load([{ protocol: 'udp', port: 0, idle_timeout_ms: 1000, max_pending_bytes: 65536 }])).toMatchObject({
			connect: [{ protocol: 'udp', port: 0, idle_timeout_ms: 1000, max_pending_bytes: 65536 }],
		})
		await expect(load([{ protocol: 'tcp', port: 0, idle_timeout_ms: 1000 }])).rejects.toThrow(
			'connect[0].idle_timeout_ms is only supported on "udp" listeners',
		)
		await expect(load([{ protocol: 'udp', port: 0, max_pending_bytes: -1 }])).rejects.toThrow(
			'connect[0].max_pending_bytes must be an integer between 0 and 4294967295',
		)
	})
})
