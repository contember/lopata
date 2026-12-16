/**
 * A UDP listener for a worker's `connect()` handler, as workerd serves one (src/workerd/server/server/listen/udp.rs):
 * the datagrams of each peer (source IP and port) form one flow, dispatched as one `connect()` call whose socket reads
 * one datagram per chunk and sends one per write back to that peer. A flow ends when its handler settles, or when a
 * read has waited `idleTimeoutMs` since the peer's last datagram; the peer's next datagram starts a new flow.
 */

import type { PortMessage, SocketInfo } from './bindings/sockets'

export interface UdpListenerOptions {
	hostname: string
	port: number
	/** workerd's default: 30 s. */
	idleTimeoutMs?: number
	/** workerd's default: 256 KiB queued per flow; a datagram that does not fit is dropped. */
	maxPendingBytes?: number
	/** Hand the flow's port to a `connect()` handler (or refuse it); `info` carries the peer and listener addresses. */
	dispatch(port: MessagePort, info: SocketInfo): void
}

export interface UdpListener {
	/** `host:port` the listener is bound to, as the handler's `localAddress` reports it. */
	readonly localAddress: string
	readonly port: number
	stop(): void
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const DEFAULT_MAX_PENDING_BYTES = 262_144
/** What workerd counts per queued datagram besides its payload: the `Vec<u8>` that holds it. */
const DATAGRAM_OVERHEAD = 24
/** Longest delay a timer takes; a longer idle timeout re-arms until its deadline. */
const MAX_TIMER_DELAY_MS = 0x7fffffff

/** `host:port`, IPv6 in brackets, as workerd reports socket addresses. */
export function formatAddress(host: string, port: number): string {
	return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function queuedSize(datagram: Uint8Array): number {
	return datagram.byteLength + DATAGRAM_OVERHEAD
}

type Send = (datagram: Uint8Array) => void

interface FlowEvents {
	/** The flow idled out: the peer's next datagram starts a new flow, though the handler may still write. */
	unroute(): void
	/** The handler settled, or the listener stopped. */
	finished(): void
}

/** The listener's end of one flow: queues the peer's datagrams until the handler's socket asks for them. */
class UdpFlow {
	private readonly queue: Uint8Array[] = []
	private pendingBytes = 0
	/** Reads the handler's socket is waiting on; each takes one datagram. */
	private requested = 0
	private lastSeen = performance.now()
	private idleTimer: Timer | null = null
	private ended = false
	private finished = false

	constructor(
		private readonly port: MessagePort,
		private readonly send: Send,
		private readonly idleTimeoutMs: number,
		private readonly maxPendingBytes: number,
		private readonly events: FlowEvents,
	) {
		port.onmessage = event => this.onMessage(event.data)
		port.addEventListener('close', () => this.finish())
	}

	/** A datagram from the peer. */
	receive(datagram: Uint8Array): void {
		this.lastSeen = performance.now()
		const size = queuedSize(datagram)
		// An empty queue takes any datagram, so one always reaches a waiting read however small the limit is.
		if (this.pendingBytes !== 0 && this.pendingBytes + size > this.maxPendingBytes) return
		this.pendingBytes += size
		this.queue.push(datagram)
		this.deliver()
	}

	/** The listener stopped. */
	close(): void {
		this.post({ type: 'close' })
		this.finish()
	}

	private onMessage(message: PortMessage): void {
		switch (message.type) {
			case 'ack':
				this.requested++
				this.deliver()
				return
			case 'data':
				try {
					this.send(message.chunk)
				} catch (error) {
					// The write already resolved in the handler; a datagram the kernel refuses (EMSGSIZE) is lost like any other.
					console.warn('[lopata] UDP send failed:', error instanceof Error ? error.message : error)
				}
				// The handler's socket spends a credit per write; UDP sends never wait, so return it at once.
				this.post({ type: 'ack' })
				return
			case 'refuse':
			case 'close':
				this.finish()
				return
			case 'accept':
			case 'end':
				// UDP has no half-close: a closed writable sends nothing to the peer.
				return
		}
	}

	private deliver(): void {
		if (this.ended) return
		while (this.requested > 0 && this.queue.length > 0) {
			const datagram = this.queue.shift()
			if (datagram === undefined) break
			this.pendingBytes -= queuedSize(datagram)
			this.requested--
			this.post({ type: 'data', chunk: datagram })
		}
		this.armIdleTimer()
	}

	/** While a read waits, the flow ends once the peer has been quiet for the idle timeout. */
	private armIdleTimer(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer)
		this.idleTimer = null
		if (this.requested === 0 || this.queue.length > 0) return
		const remaining = this.lastSeen + this.idleTimeoutMs - performance.now()
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null
			if (performance.now() < this.lastSeen + this.idleTimeoutMs) this.armIdleTimer()
			else this.endFlow()
		}, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, remaining)))
	}

	/** The flow idled out: the handler's readable ends, its writes still reach the peer until it settles. */
	private endFlow(): void {
		this.ended = true
		this.post({ type: 'end' })
		this.events.unroute()
	}

	/** The handler settled or the port closed: the flow is over. */
	private finish(): void {
		if (this.finished) return
		this.finished = true
		if (this.idleTimer) clearTimeout(this.idleTimer)
		this.idleTimer = null
		this.ended = true
		this.queue.length = 0
		this.port.close()
		this.events.unroute()
		this.events.finished()
	}

	private post(message: PortMessage): void {
		try {
			this.port.postMessage(message)
		} catch {}
	}
}

export async function startUdpListener(options: UdpListenerOptions): Promise<UdpListener> {
	const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
	const maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
	/** Routing: the flow each peer's next datagram joins. */
	const flows = new Map<string, UdpFlow>()
	/** Every flow whose handler has not settled, including idled-out ones no longer routed. */
	const live = new Set<UdpFlow>()
	let localAddress = ''
	const socket = await Bun.udpSocket({
		hostname: options.hostname,
		port: options.port,
		socket: {
			data(socket, data, port, address) {
				const peer = formatAddress(address, port)
				const datagram = new Uint8Array(data)
				const flow = flows.get(peer)
				if (flow) {
					flow.receive(datagram)
					return
				}
				const channel = new MessageChannel()
				const next = new UdpFlow(channel.port1, reply => socket.send(reply, port, address), idleTimeoutMs, maxPendingBytes, {
					unroute: () => {
						// A flow that idled out may still be serving its handler while a newer one took the peer.
						if (flows.get(peer) === next) flows.delete(peer)
					},
					finished: () => live.delete(next),
				})
				flows.set(peer, next)
				live.add(next)
				next.receive(datagram)
				options.dispatch(channel.port2, { remoteAddress: peer, localAddress })
			},
			// A send the kernel refuses later (EMSGSIZE, ICMP port unreachable) comes back here; UDP drops it silently.
			// Bun 1.4 passes the error first, unlike its declared `(socket, error)`.
			error(...args: unknown[]) {
				const error = args.find(arg => arg instanceof Error)
				console.warn('[lopata] UDP socket error:', error instanceof Error ? error.message : 'unknown')
			},
		},
	})
	localAddress = formatAddress(options.hostname, socket.port)
	return {
		localAddress,
		port: socket.port,
		stop() {
			for (const flow of [...live]) flow.close()
			socket.close()
		},
	}
}
