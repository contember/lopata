import { HTTP_METADATA_FIELDS, type R2HTTPMetadata, type R2Object, type R2Range } from '../bindings/r2'

export function extractPutOptions(req: Request): {
	httpMetadata: R2HTTPMetadata
	customMetadata: Record<string, string>
} {
	const h = req.headers
	const httpMetadata: R2HTTPMetadata = {}
	for (const [header, field] of HTTP_METADATA_FIELDS) {
		const v = h.get(header)
		if (!v) continue
		if (field === 'cacheExpiry') {
			const d = new Date(v)
			if (!Number.isNaN(d.getTime())) httpMetadata.cacheExpiry = d
		} else {
			;(httpMetadata[field] as string) = v
		}
	}

	const customMetadata: Record<string, string> = {}
	for (const [k, v] of h) {
		if (k.toLowerCase().startsWith('x-amz-meta-')) {
			customMetadata[k.slice('x-amz-meta-'.length)] = v
		}
	}
	return { httpMetadata, customMetadata }
}

export function applyObjectHeaders(obj: R2Object, headers = new Headers()): Headers {
	headers.set('ETag', `"${obj.etag}"`)
	headers.set('Last-Modified', obj.uploaded.toUTCString())
	headers.set('Content-Length', String(obj.size))
	obj.writeHttpMetadata(headers)
	for (const [k, v] of Object.entries(obj.customMetadata)) {
		headers.set(`x-amz-meta-${k}`, v)
	}
	return headers
}

/**
 * Parse a Range header: bytes=<start>-<end> | bytes=<start>- | bytes=-<suffix>.
 * Returns null if the header is absent or malformed.
 */
export function parseRange(header: string | null): R2Range | null {
	if (!header) return null
	const m = header.match(/^bytes=(\d*)-(\d*)$/)
	if (!m) return null
	const startStr = m[1]!
	const endStr = m[2]!
	if (startStr === '' && endStr === '') return null
	if (startStr === '') {
		return { suffix: Number(endStr) }
	}
	const offset = Number(startStr)
	if (endStr === '') return { offset }
	const end = Number(endStr)
	// End before start is not a valid range
	if (end < offset) return null
	return { offset, length: end - offset + 1 }
}

export interface Conditional {
	ifMatch?: string[]
	ifNoneMatch?: string[]
	ifModifiedSince?: Date
	ifUnmodifiedSince?: Date
}

export function parseConditional(headers: Headers): Conditional {
	const c: Conditional = {}
	const ifMatch = headers.get('if-match')
	if (ifMatch) c.ifMatch = ifMatch.split(',').map((s) => s.trim().replace(/^"|"$/g, ''))
	const ifNoneMatch = headers.get('if-none-match')
	if (ifNoneMatch) c.ifNoneMatch = ifNoneMatch.split(',').map((s) => s.trim().replace(/^"|"$/g, ''))
	const ims = headers.get('if-modified-since')
	if (ims) {
		const d = new Date(ims)
		if (!Number.isNaN(d.getTime())) c.ifModifiedSince = d
	}
	const iums = headers.get('if-unmodified-since')
	if (iums) {
		const d = new Date(iums)
		if (!Number.isNaN(d.getTime())) c.ifUnmodifiedSince = d
	}
	return c
}

/**
 * Evaluate a conditional against an existing object.
 * Returns 'match' (preconditions met, proceed), 'not-modified' (GET/HEAD 304),
 * or 'precondition-failed' (412).
 *
 * Per RFC 7232 & S3 semantics:
 *   If-Match fails → 412
 *   If-Unmodified-Since fails → 412
 *   If-None-Match matches → 304 for GET/HEAD, 412 for others
 *   If-Modified-Since not modified → 304 for GET/HEAD, ignored otherwise
 */
export type ConditionalResult = 'match' | 'not-modified' | 'precondition-failed'

export function evaluateConditional(
	cond: Conditional,
	obj: { etag: string; uploaded: Date },
	method: 'read' | 'write',
): ConditionalResult {
	const etag = obj.etag
	// Normalise "uploaded" to second precision — HTTP dates have 1-second resolution.
	const uploadedSec = Math.floor(obj.uploaded.getTime() / 1000) * 1000

	if (cond.ifMatch) {
		const matches = cond.ifMatch.some((t) => t === '*' || t === etag)
		if (!matches) return 'precondition-failed'
	}
	if (cond.ifUnmodifiedSince) {
		if (uploadedSec > cond.ifUnmodifiedSince.getTime()) return 'precondition-failed'
	}
	if (cond.ifNoneMatch) {
		const matches = cond.ifNoneMatch.some((t) => t === '*' || t === etag)
		if (matches) return method === 'read' ? 'not-modified' : 'precondition-failed'
	}
	if (cond.ifModifiedSince && method === 'read') {
		if (uploadedSec <= cond.ifModifiedSince.getTime()) return 'not-modified'
	}
	return 'match'
}

export function corsHeaders(origin: string | null): Headers {
	const h = new Headers()
	// Not sent without an Origin: the browser cache could hand such a response to a page the endpoint refuses.
	h.set('Vary', 'Origin')
	if (origin !== null) h.set('Access-Control-Allow-Origin', origin)
	h.set('Access-Control-Allow-Methods', 'GET, PUT, POST, HEAD, DELETE, OPTIONS')
	h.set('Access-Control-Allow-Headers', '*')
	h.set('Access-Control-Expose-Headers', '*')
	return h
}
