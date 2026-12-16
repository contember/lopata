/**
 * Raw TCP and UDP listeners from the wrangler `connect` config. Each accepted TCP connection, and each UDP flow (the
 * datagrams of one source IP and port), is served by the `connect()` handler of the worker's active generation. A
 * reload sends new connections and flows to the new generation; open ones keep the old one until its grace period ends
 * and its thread is terminated, which drops them.
 */

import { refuseConnection, relayTcpConnection, tcpListenerHandlers } from './bindings/sockets'
import { resolveCompatibility } from './compatibility'
import type { GenerationManager } from './generation-manager'
import { formatAddress, startUdpListener } from './udp-flows'

export async function startConnectListeners(manager: GenerationManager): Promise<{ stop(): void }> {
	const listeners: { stop(): void }[] = []
	const workerName = manager.workerName ?? manager.config.name
	const compatibility = resolveCompatibility({ date: manager.config.compatibility_date, flags: manager.config.compatibility_flags })
	for (const entry of manager.config.connect ?? []) {
		const hostname = entry.address ?? '127.0.0.1'
		if (entry.protocol === 'udp') {
			if (compatibility.udpIngress === 'disabled') {
				console.warn(
					`[lopata] Worker "${workerName}": UDP ingress needs compatibility date 2026-12-16 or the "udp_ingress" flag, port ${entry.port} is not opened`,
				)
				continue
			}
			const listener = await startUdpListener({
				hostname,
				port: entry.port,
				idleTimeoutMs: entry.idle_timeout_ms,
				maxPendingBytes: entry.max_pending_bytes,
				dispatch: (port, info) => {
					const generation = manager.active
					if (!generation) refuseConnection(port, `Worker "${workerName}" has no active generation`)
					else void generation.callConnect(port, info, 'udp')
				},
			})
			listeners.push(listener)
			console.log(`[lopata] Worker "${workerName}" accepts UDP datagrams on ${listener.localAddress}`)
			continue
		}
		let localAddress = ''
		const listener = Bun.listen({
			hostname,
			port: entry.port,
			allowHalfOpen: true,
			socket: tcpListenerHandlers(socket => {
				const { port1, port2 } = new MessageChannel()
				void relayTcpConnection(socket, port1)
				const info = { remoteAddress: formatAddress(socket.remoteAddress, socket.remotePort), localAddress }
				const generation = manager.active
				if (!generation) refuseConnection(port2, `Worker "${workerName}" has no active generation`)
				else void generation.callConnect(port2, info, 'tcp')
			}),
		})
		localAddress = formatAddress(hostname, listener.port)
		listeners.push({ stop: () => listener.stop(true) })
		console.log(`[lopata] Worker "${workerName}" accepts TCP connections on ${localAddress}`)
	}
	return {
		stop() {
			for (const listener of listeners) listener.stop()
		},
	}
}
