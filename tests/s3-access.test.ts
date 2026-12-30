import { expect, test } from 'bun:test'
import { refuseS3Request } from '../src/api/access'

/** `any` is what `server.allowedHosts: true` of Vite sets. */
test('a server that answers on any host still takes S3 requests from pages of the project only', () => {
	const status = (origin: string) =>
		refuseS3Request(new Headers({ Host: 'dev.example.test', Origin: origin }), { any: true, patterns: ['app.example.test'] })?.status
	expect(status('https://example.com')).toBe(403)
	expect(status('https://app.example.test')).toBeUndefined()
	expect(status('http://dev.example.test:3000')).toBeUndefined()
})
