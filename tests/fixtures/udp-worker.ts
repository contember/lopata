// One connect() handler for TCP and UDP, branching on socket.protocol as the Cloudflare connect handler docs show.

interface Socket {
	readonly readable: ReadableStream<Uint8Array>
	readonly writable: WritableStream<Uint8Array>
	readonly opened: Promise<{ remoteAddress?: string; localAddress?: string }>
	readonly protocol: 'tcp' | 'udp'
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let flows = 0

export default {
	async connect(socket: Socket): Promise<void> {
		if (socket.protocol !== 'udp') {
			await socket.readable.pipeTo(socket.writable)
			return
		}
		const flow = ++flows
		const { remoteAddress } = await socket.opened
		const writer = socket.writable.getWriter()
		try {
			for await (const datagram of socket.readable) {
				const text = decoder.decode(datagram)
				if (text === 'ticks') {
					// Replies driven by a timer, with no further datagram from the peer.
					for (let tick = 1; tick <= 2; tick++) {
						await new Promise(resolve => setTimeout(resolve, 20))
						await writer.write(encoder.encode(`tick ${tick}`))
					}
					continue
				}
				if (text === 'quit') {
					await writer.write(encoder.encode(`${flow}:bye`))
					return
				}
				await writer.write(encoder.encode(`${flow}:${remoteAddress}:${datagram.byteLength}:${text}`))
			}
		} finally {
			writer.releaseLock()
		}
	},
}
