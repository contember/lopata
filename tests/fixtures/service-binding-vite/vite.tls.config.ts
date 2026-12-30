import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const tls = (file: string) => readFileSync(new URL(`../tls/${file}`, import.meta.url))

/** Over TLS Vite speaks HTTP/2, which has `:authority` in place of `Host`. */
export default defineConfig({
	server: { strictPort: true, https: { cert: tls('localhost.pem'), key: tls('localhost.key') } },
	plugins: [
		(await import('lopata/vite-plugin')).lopata({
			configPath: './wrangler.jsonc',
			auxiliaryWorkers: [{ configPath: './aux/wrangler.jsonc', hosts: ['aux.localhost'] }],
		}),
	],
})
