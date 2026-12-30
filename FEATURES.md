# Cloudflare Workers Compatibility Matrix — Feature List

> Comprehensive list of Cloudflare Workers features and APIs for Lopata compatibility tracking.
> Each item is a short description of a feature / flag / config option / class / method.
>
> **Legend:** ✅ implemented — ⚠️ partial / stub — ❌ not implemented — 🟰 native (provided by Bun runtime)

---

## Summary

| Area                      | Coverage  | Notes                                                                         |
| ------------------------- | --------- | ----------------------------------------------------------------------------- |
| **Workers Core API**      | ~90%      | Native Web APIs via Bun; HTMLRewriter, WebSocketPair, streams; see gaps below |
| **KV**                    | 100%      | All methods, bulk ops, limits, validation                                     |
| **D1**                    | ~90%      | Missing named params, some meta fields, session is stub                       |
| **R2**                    | ~95%      | Missing SSE-C, storageClass only "Standard"                                   |
| **Durable Objects**       | ~95%      | Sync KV + transactionSync; state.abort supported; no point-in-time recovery   |
| **Queues**                | ~95%      | Full push + pull consumers; max_concurrency + retry_delay supported           |
| **Workflows**             | 100%      | Full lifecycle, checkpointing, concurrency                                    |
| **Cache API**             | ~95%      | put/match/delete, TTL, conditional + range match, cf.cacheKey                 |
| **Static Assets**         | ~98%      | Full _redirects + _headers with !Header removal                               |
| **Service Bindings**      | ~95%      | Full RPC stubs, using/dup; instance property filtering relaxed                |
| **Scheduled (Cron)**      | 100%      | Full cron parser with L/W/# support, aliases, manual trigger                  |
| **Images**                | ~90%      | Sharp-based transforms; gravity, border, saturation, gamma, compression       |
| **Environment Variables** | 100%      | [vars], .dev.vars, .env, cloudflare:workers env import                        |
| **Overall**               | **~95%+** | All major bindings fully implemented                                          |

### Top Missing Features

| Priority | Feature       | Notes                                  |
| -------- | ------------- | -------------------------------------- |
| Very low | Tail handler  | Hard to simulate locally               |
| Very low | Secrets Store | `[[secrets_store_secrets]]`, open beta |

### Measured conformance

The [conformance harness](tests/conformance/README.md) runs two corpora:

- 49 modules of workerd's own API tests, each as a worker inside `lopata dev`: fetch, streams, encoding and URL, crypto, HTMLRewriter, events, globals, WebSocket, TCP sockets and Durable Object storage.
- Ports of Miniflare's KV, R2, D1, Cache and Queues binding tests, run against lopata's binding classes.

Run it with `bun scripts/conformance-report.ts`. Each failing case is listed with its error in `tests/conformance/known-failures/`.

The pass rates are of these selected suites, not of Cloudflare's whole API. The workerd tests concentrate on runtime edge cases, most of which lopata takes from Bun. The Miniflare ports were the target of the binding fixes, so their pass rate shows what is fixed, not an independent sample.

| Corpus           | Area            |                Before |                 After |
| ---------------- | --------------- | --------------------: | --------------------: |
| miniflare-cache  | cache           |               15 / 22 |               22 / 22 |
| miniflare-d1     | d1              |                 2 / 9 |                 9 / 9 |
| miniflare-kv     | kv              |               18 / 44 |               44 / 44 |
| miniflare-queues | queues          |                4 / 10 |                9 / 10 |
| miniflare-queues | queues delay    |                 3 / 5 |                 5 / 5 |
| miniflare-queues | Queues: retry   |                 0 / 2 |                 2 / 2 |
| miniflare-r2     | r2              |               17 / 49 |               49 / 49 |
| workerd          | crypto          |                7 / 15 |               11 / 15 |
| workerd          | durable-objects |                4 / 11 |                4 / 11 |
| workerd          | encoding-url    |               33 / 39 |               33 / 39 |
| workerd          | events          |               12 / 57 |               26 / 57 |
| workerd          | fetch           |               15 / 43 |               20 / 43 |
| workerd          | globals         |               10 / 31 |               22 / 31 |
| workerd          | htmlrewriter    |               21 / 33 |               25 / 33 |
| workerd          | sockets         |                     — |                 5 / 6 |
| workerd          | streams         |             141 / 269 |             203 / 269 |
| workerd          | websocket       |               11 / 18 |               14 / 18 |
| **all**          |                 | **313 / 657 (47.6%)** | **503 / 663 (75.9%)** |

Before: when the harness was added; 3 of the 18 KV passes asserted nothing. After: the KV, D1, R2, Queues, Cache, `Response` and worker-thread fixes, then the follow-up round (R2 `bytes()`, D1 names and multi-statement console, `cf.cacheKey`, `reportError()`, `DigestStream`, streamed HTMLRewriter content, BYOB readers), R2 blob storage, and TCP sockets (the `sockets` area, added with them). The remaining failures:

- **Bindings (1):** Queues `v8` bodies lose `Error.cause` (Bun's `v8.serialize`).
- **workerd (159):** mostly Bun's native streams (byte-stream controller details, `new ReadableStreamBYOBReader()` on a body), `AbortSignal` over RPC, `MessagePort` and `Event` details, V8 error positions in `reportError()`, Durable Object point-in-time recovery, workerd-only test hooks (`gc()`, `setMaxPageCountForTest()`), and `socket.proxyTo()`.

---

## Recently added Cloudflare features

Short overview of Cloudflare Workers features added in 2026. Each entry lists what works locally, how to enable it, and notable local limitations.

### Compatibility dates and flags

- Lopata reads `compatibility_date` and `compatibility_flags` from the Wrangler config and validates them (date format, duplicate and conflicting flags).
- Only the behaviors listed below depend on them. An explicit flag wins over the date. Without a date, each behavior keeps its previous local default. Other flags are accepted and ignored.

### UDP ingress

- A wrangler `connect` listener with `"protocol": "udp"` hands each flow (client IP and source port) to the worker's `connect()` handler; `socket.protocol` is `'udp'`.
- One chunk is one datagram, one write sends one datagram back to the same client. The flow ends when the handler's promise settles; a read still waiting `idle_timeout_ms` after the client's last datagram ends `readable`. `max_pending_bytes` drops datagrams that do not fit (an empty queue takes one of any size, as in workerd).
- On from compatibility date `2026-12-16` or with `udp_ingress`; `no_udp_ingress` turns it off. Without it the listener is not opened; without a compatibility date it opens.
- Local differences: `socket.protocol` is present on every socket, also without the flag. `socket.close()` ends the flow (workerd currently throws an internal error, workerd issue 9048). A datagram the kernel refuses (EMSGSIZE) is logged and dropped while its write resolves (workerd rejects the write). No fragmentation or MTU limit; no outbound UDP.

### Workflow rollbacks

- Register compensation per step: `step.do(name, callback, { rollback, rollbackConfig })` (or with a step config before the callback). The rollback receives `{ ctx, error, output }`.
- On terminal failure, started steps are compensated in reverse start order. `instance.terminate({ rollback: true })` compensates before termination. `instance.status().rollback` reports `complete` or `failed`.
- Limitation: a step timeout cannot stop JavaScript that is still running; compensation waits for the forward callback to settle.

### Workflow steps: repeated names, restart from a step, streams

- Steps with the same name are separate occurrences; the step callback context exposes `ctx.step.name` and `ctx.step.count`.
- `instance.restart({ from: { name, count?, type? } })` restarts from that occurrence and keeps the earlier checkpoints. `restart({ fromStep })` still works.
- A `step.do` callback can return a `ReadableStream`. Lopata reads it fully into memory, stores the bytes in the checkpoint and returns a new stream on replay.

### Workflow instance deletion

- `instance.delete()` and `env.MY_WORKFLOW.deleteBatch(ids)` (1–100 IDs) remove the instance and its state. A running instance is aborted as with `terminate()`; no compensation runs.
- `deleteBatch` reports missing IDs as `instance.not_found`.

### Workers Cache

- `cache` (top level and on `exports.<Name>` of type `worker`) and `exports` declarations of type `worker`, `durable-object` and `workflow` are validated at config load.
- Lopata never caches entrypoint responses; every request reaches the Worker. `ctx.cache.purge()` and `cache.invalidate()` from `cloudflare:workers` resolve `{ success: true, errors: [] }` and do nothing.
- Declarative Durable Object and Workflow lifecycle from `exports` is not implemented. `ctx.exports` is listed under [ExecutionContext](#15-executioncontext).

### Workers AI and AI Gateway

- `env.AI.run(model, inputs, { gateway: { id, ... } })` routes through AI Gateway. Model names that do not start with `@` use the unified third-party model API.
- `env.AI.gateway(id)` provides `run()` (universal requests, single or fallback array), `getUrl()`, `getLog()` and `patchLog()`.
- `run()` accepts `{ rejectIfBusy }` and a streamed `{ multipart: { body, contentType } }` input for native models.
- Requires `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`; inference stays remote. Multipart is not supported with Gateway, third-party models or `rejectIfBusy`.

### Modern Web Crypto

- Lopata exposes Bun's native Web Crypto. On Bun 1.4.2 and later, ML-KEM, ML-DSA, the encapsulation methods, `crypto.subtle.getPublicKey()` and `SubtleCrypto.supports()` are available.
- On older Bun versions they are absent. The `webcrypto_modern_algorithms` flag has no effect.

### Custom tracing spans

- `tracing` from `cloudflare:workers` and `ctx.tracing` provide `enterSpan`, `startActiveSpan`, `startSpan` and `getActiveSpan`. Handles support `setAttribute`, `setAttributes`, `recordException` and `end()`.
- `enterSpan` ends its span when the callback settles. Spans from `startSpan`/`startActiveSpan` stay open until `end()`. Spans are not held open for response bodies or `waitUntil` work.

### Durable Objects: `deleteAll()` and `ctx.abort()`

- `storage.deleteAll()` deletes the KV data and the object's SQL database, tables included, as on Cloudflare. It also deletes the alarm from compatibility date `2026-02-24` or with `delete_all_deletes_alarm` (`delete_all_preserves_alarm` disables it).
- `deleteAll()` throws inside a transaction. Objects in the same process can share a SQLite connection, so a call can also throw while another object has a transaction open.
- `ctx.abort(reason, { retryAlarm })` throws `reason`, rejects pending calls and replaces the instance on the next request. An aborted alarm is retried unless `retryAlarm: false` or the alarm changed during the attempt.
- Limitation: an in-process object (testing helpers and the main worker under the Vite plugin) keeps running detached from its callers, and a `storage.transaction()` it has open is not rolled back. Container-backed objects do not throw.

### WebSockets

- Close reasons longer than 123 UTF-8 bytes throw `SyntaxError` from compatibility date `2026-03-03` or with `websocket_close_reason_byte_limit`.
- `binaryType` defaults to `'blob'` from `2026-03-17` or with `websocket_standard_binary_type`, otherwise `'arraybuffer'`. Without a date the property is absent and messages are `ArrayBuffer`. Hibernation handlers always receive `ArrayBuffer`.
- From `2026-04-07` or with `web_socket_auto_reply_to_close`, `readyState` is `CLOSED` when close listeners run.
- Not supported: `accept({ allowHalfOpen })`, manual close replies, network message-size limits.

### Email, Hyperdrive and Images

- `env.EMAIL.send()` returns `{ messageId }`. `to`, `cc` and `bcc` accept `{ name, email }` objects. String attachment content is treated as base64.
- Hyperdrive reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` before `localConnectionString`. MySQL URLs default to port 3306.
- Images output results provide `.response({ headers })`; Lopata sets `content-type` from the output format.

---

## 1. Workers Core API

### 1.1 Request

- 🟰 `new Request(input, init?)` — constructor
- 🟰 `request.method` — HTTP method string
- 🟰 `request.url` — request URL string
- 🟰 `request.headers` — Headers object
- 🟰 `request.body` — ReadableStream | null
- 🟰 `request.bodyUsed` — boolean
- 🟰 `request.redirect` — "follow" | "error" | "manual"
- 🟰 `request.signal` — AbortSignal
- 🟰 `request.clone()` — copy the Request
- 🟰 `request.arrayBuffer()` — read body as ArrayBuffer
- 🟰 `request.formData()` — read body as FormData
- 🟰 `request.json()` — read body as JSON
- 🟰 `request.text()` — read body as string
- 🟰 `request.blob()` — read body as Blob
- ✅ `instanceof Request` — true for native Requests too (the global `Request` is a lopata subclass)

### 1.2 Request `cf` Object (IncomingRequestCfProperties)

- ✅ `cf.asn` — autonomous system number
- ✅ `cf.asOrganization` — AS organization name
- ✅ `cf.colo` — IATA data center code
- ✅ `cf.httpProtocol` — e.g. "HTTP/2"
- ✅ `cf.tlsCipher` — TLS cipher suite
- ✅ `cf.tlsVersion` — e.g. "TLSv1.3"
- ❌ `cf.tlsClientCiphersSha1` — Base64-encoded
- ❌ `cf.tlsClientExtensionsSha1` — Base64-encoded
- ❌ `cf.tlsClientHelloLength` — ClientHello length
- ❌ `cf.tlsClientRandom` — Base64 random bytes
- ❌ `cf.tlsExportedAuthenticator` — exported authenticator data
- ✅ `cf.country` — ISO 3166-1 alpha-2
- ✅ `cf.isEUCountry` — "1" if in EU (default "0")
- ✅ `cf.city` — city name
- ✅ `cf.continent` — continent code
- ✅ `cf.latitude` — latitude string
- ✅ `cf.longitude` — longitude string
- ✅ `cf.postalCode` — postal code
- ✅ `cf.metroCode` — metro code
- ✅ `cf.region` — ISO 3166-2 name
- ✅ `cf.regionCode` — ISO 3166-2 code
- ✅ `cf.timezone` — IANA timezone
- ✅ `cf.clientAcceptEncoding` — original Accept-Encoding (default "gzip, deflate, br")
- ❌ `cf.botManagement.score` — bot score 1-99 (enterprise)
- ❌ `cf.botManagement.verifiedBot` — known good bot
- ❌ `cf.botManagement.staticResource` — static resource request
- ❌ `cf.botManagement.ja3Hash` — JA3 fingerprint
- ❌ `cf.botManagement.ja4` — JA4 fingerprint
- ❌ `cf.botManagement.detectionIds` — detection IDs
- ❌ `cf.tlsClientAuth.*` — mTLS client certificate properties (certIssuerDN, certSubjectDN, certFingerprintSHA1, certFingerprintSHA256, certNotBefore, certNotAfter, certSerial, certPresented, certVerified, certRevoked, etc.)

> **Note:** cf object uses mock values (San Francisco / SFO). Advanced properties like botManagement and tlsClientAuth require real Cloudflare infrastructure.

### 1.3 RequestInit `cf` Options (outbound subrequests)

- ❌ `cf.cacheEverything` — force cache all content types
- ❌ `cf.cacheKey` — custom cache key (Enterprise)
- ❌ `cf.cacheTags` — cache tags for purge
- ❌ `cf.cacheTtl` — override edge cache TTL
- ❌ `cf.cacheTtlByStatus` — per-status TTL overrides
- ✅ `cf.image` — Image Resizing options (transforms response via Sharp)
- ❌ `cf.polish` — "lossy" | "lossless" | "off"
- ❌ `cf.resolveOverride` — override DNS resolution
- ❌ `cf.scrapeShield` — enable Scrape Shield
- ❌ `cf.webp` — convert images to WebP
- ❌ `cf.minify` — { javascript, css, html } Auto Minify
- ❌ `cf.mirage` — Mirage image optimization
- ❌ `cf.apps` — run Cloudflare Apps

> **Note:** Outbound cf options are Cloudflare edge features that cannot be simulated locally. Passed through as no-ops.

### 1.4 Response

- 🟰 `new Response(body?, init?)` — constructor
- 🟰 `response.status` — HTTP status code
- 🟰 `response.statusText` — status message
- 🟰 `response.headers` — Headers object
- 🟰 `response.ok` — true if 200-299
- 🟰 `response.redirected` — boolean
- 🟰 `response.url` — response URL
- 🟰 `response.body` — ReadableStream | null
- 🟰 `response.bodyUsed` — boolean
- ⚠️ `response.webSocket` — `new Response(null, { status: 101, webSocket })` keeps the socket; `undefined` rather than `null` when none was set
- 🟰 `response.clone()` — copy the Response
- 🟰 `response.arrayBuffer()` — read body
- 🟰 `response.formData()` — read body
- 🟰 `response.json()` — read body
- 🟰 `response.text()` — read body
- 🟰 `response.blob()` — read body
- ✅ `Response.json(data, init?)` — static, create JSON response; `Content-Type: application/json` without a charset, as in workerd
- 🟰 `Response.redirect(url, status?)` — static, create redirect
- ✅ `instanceof Response` — true for responses from `fetch()`, `Response.json()`, `Response.error()` and `Response.redirect()` (the global `Response` is a lopata subclass)
- ❌ `encodeBody` option — "manual" | "automatic" for Content-Encoding

### 1.5 ExecutionContext

- ✅ `ctx.waitUntil(promise)` — extend Worker lifetime past response
- ✅ `ctx.passThroughOnException()` — fail open to origin on error (no-op in dev)
- ✅ `ctx.props` — arbitrary JSON from Service Bindings
- ✅ `ctx.exports` / `import { exports } from "cloudflare:workers"` — loopbacks for the default export and named `WorkerEntrypoint`s (`exports.Name({ props })`), plus namespaces of configured Durable Object classes; also on a DO's `ctx`. Not gated on `enable_ctx_exports`; DO facet classes are not provided
- ✅ `waitUntil()` standalone import from `cloudflare:workers`
- ✅ `ctx.tracing` / `import { tracing } from "cloudflare:workers"` — custom trace spans (`enterSpan`, `startActiveSpan`, `startSpan`, `getActiveSpan`)

### 1.6 Fetch Handler

- ✅ `export default { fetch }` — module worker handler
- ✅ Class-based `WorkerEntrypoint` with `fetch()` method
- ✅ `addEventListener("fetch", ...)` — legacy service worker syntax
- ✅ Handler receives `(request, env, ctx)`

### 1.7 Headers

- 🟰 `headers.get(name)` — get header value
- 🟰 `headers.set(name, value)` — set header
- 🟰 `headers.append(name, value)` — append value
- 🟰 `headers.delete(name)` — remove header
- 🟰 `headers.has(name)` — check existence
- 🟰 `headers.entries()` / `keys()` / `values()` — iterators
- 🟰 `headers.forEach(callback)` — iterate
- 🟰 `headers.getAll(name)` — non-standard, only for Set-Cookie
- 🟰 `headers.getSetCookie()` — standard Set-Cookie accessor

### 1.8 URL / URLSearchParams / URLPattern

- 🟰 Standard WHATWG URL API (url_standard flag)
- 🟰 URLSearchParams standard methods (append, delete, get, getAll, has, set, sort, etc.)
- 🟰 `urlsearchparams_delete_has_value_arg` flag — delete/has with value argument
- 🟰 URLPattern — route matching with named groups, wildcards, regex
- 🟰 `fetch_standard_url` flag — WHATWG URL parsing in fetch()

### 1.9 Streams API

- 🟰 `new ReadableStream(underlyingSource?, strategy?)` — constructor (streams_enable_constructors flag)
- 🟰 `ReadableStream.pipeTo(destination, options?)` — pipe to WritableStream
- 🟰 `ReadableStream.pipeThrough(transformStream)` — pipe through TransformStream
- 🟰 `ReadableStream.getReader(options?)` — default or BYOB reader
- 🟰 `ReadableStream.tee()` — split into two streams
- 🟰 `ReadableStream.cancel(reason?)` — cancel
- 🟰 `ReadableStream.values()` — async iterator
- 🟰 `ReadableStreamDefaultReader` — read(), cancel(), releaseLock()
- ⚠️ `ReadableStreamBYOBReader` — read(view), cancel(), releaseLock(); on `type: 'bytes'` streams and on native streams (Request/Response bodies, binding bodies, IdentityTransformStream and FixedLengthStream readables, their tee branches), which are read through an adapter that stays locked to them. A stream constructed in JS without a byte source refuses one, as in workerd; the readable side of a plain `new TransformStream()` accepts one, which workerd refuses under the standard constructor. `new ReadableStreamBYOBReader(stream)` works only on `type: 'bytes'` streams
- ✅ `ReadableStreamBYOBReader.readAtLeast(min, view)` — CF extension
- 🟰 `WritableStream` — accessed via TransformStream.writable
- 🟰 `WritableStreamDefaultWriter` — write(), close(), abort(), releaseLock()
- 🟰 `new TransformStream()` — identity transform (CF default)
- 🟰 `transformstream_enable_standard_constructor` flag — spec-compliant constructor
- ✅ `new IdentityTransformStream()` — forwards bytes; its readable side gives a BYOB reader
- ✅ `new FixedLengthStream(length)` — limits total bytes, sets Content-Length
- 🟰 PipeToOptions: preventClose, preventAbort, preventCancel, signal

### 1.10 Encoding

- 🟰 `TextEncoder` — encode(), encodeInto()
- 🟰 `TextDecoder` — decode(), supports all WHATWG encodings
- 🟰 `TextEncoderStream` / `TextDecoderStream` — streaming encode/decode

### 1.11 Web Crypto

- 🟰 `crypto.getRandomValues(buffer)` — fill with random bytes
- 🟰 `crypto.randomUUID()` — RFC 4122 v4 UUID
- 🟰 `crypto.subtle.encrypt()` — encrypt data
- 🟰 `crypto.subtle.decrypt()` — decrypt data
- 🟰 `crypto.subtle.sign()` — sign data
- 🟰 `crypto.subtle.verify()` — verify signature
- ✅ `crypto.subtle.digest()` — compute hash; also MD5, as in workerd
- 🟰 `crypto.subtle.generateKey()` — generate key/pair
- 🟰 `crypto.subtle.deriveKey()` — derive key
- 🟰 `crypto.subtle.deriveBits()` — derive bits
- 🟰 `crypto.subtle.importKey()` — import key
- 🟰 `crypto.subtle.exportKey()` — export key
- 🟰 `crypto.subtle.wrapKey()` — wrap key
- 🟰 `crypto.subtle.unwrapKey()` — unwrap key
- ✅ `crypto.subtle.timingSafeEqual(a, b)` — non-standard, timing-safe compare
- ✅ `crypto.DigestStream` — WritableStream that computes a digest (MD5, SHA-1/256/384/512, CRC32, CRC32C, CRC64/NVME) of the written bytes or strings; `bytesWritten`, `Symbol.dispose`; aborting rejects `digest`
- 🟰 Algorithms: RSASSA-PKCS1-v1_5, RSA-PSS, RSA-OAEP, ECDSA, ECDH, Ed25519, X25519, AES-CTR/CBC/GCM/KW, SHA-1/256/384/512, MD5, HKDF, PBKDF2, HMAC

### 1.12 HTMLRewriter

- ✅ `new HTMLRewriter()` — constructor
- ✅ `.on(selector, handler)` — element handler
- ✅ `.onDocument(handler)` — document handler
- ✅ `.transform(response)` — transform response
- ✅ CSS selectors: _, E, E:nth-child(n), E:first-child, E:nth-of-type(n), E:first-of-type, E:not(s), E.class, E#id, E[attr], E[attr="val"], E[attr~="val"], E[attr^="val"], E[attr$="val"], E[attr_="val"], E[attr|="val"], E F, E > F
- ✅ Element: tagName, attributes, removed, namespaceURI, getAttribute, hasAttribute, setAttribute, removeAttribute, before, after, prepend, append, replace, setInnerContent, remove, removeAndKeepContent, onEndTag
- ✅ EndTag: name, before, after, remove
- ✅ Text: text, lastInTextNode, removed, before, after, replace, remove
- ✅ Comment: text, removed, before, after, replace, remove
- ✅ Document: doctype, comments, text, end
- ⚠️ Streamed content: a `ReadableStream` or `Response` as the content of before/after/prepend/append/replace/setInnerContent; it is read to the end (UTF-8) before the rewriter continues, not streamed through

> **Note:** HTMLRewriter runs on `html-rewriter-wasm` (the lol-html engine that Cloudflare uses, built to WASM), which lopata installs as a regular dependency. The output streams, and async handlers can await any binding, including Durable Object calls.

### 1.13 WebSocket

- ✅ `new WebSocketPair()` — create client/server pair; `const [client, server] = …` and `Object.values()` both work, and both sockets are `instanceof WebSocket`
- ✅ `ws.accept()` — begin handling (CF-specific)
- 🟰 `ws.send(message)` — send data
- 🟰 `ws.close(code?, reason?)` — close connection
- 🟰 `ws.addEventListener(type, listener)` — register handler
- 🟰 `ws.readyState` — 0/1/2/3
- 🟰 Events: open, message, close, error
- 🟰 Max message size: 1 MiB
- ⚠️ WebSocket upgrade: `new Response(null, { status: 101, webSocket: client })` — works via manual webSocket property attachment
- ❌ `web_socket_compression` flag — RFC 7692 per-message deflate
- ⚠️ `websocket_standard_binary_type` flag — honoured by WebSocketPair sockets; an outbound `new WebSocket(url)` keeps Bun's `binaryType` default and `close()` code checks

> **Note:** WebSocketPair and the WebSocket hibernation API in Durable Objects are both implemented.

### 1.14 Global fetch()

- 🟰 `fetch(input, init?)` — make HTTP subrequest
- 🟰 Automatic gzip/brotli decompression
- 🟰 `brotli_content_encoding` flag — Brotli support
- 🟰 `cache: "no-store"` — bypass CF cache
- 🟰 `cache: "no-cache"` — force revalidation
- 🟰 `allow_custom_ports` flag — non-standard ports
- ❌ Subrequest limits: 50 (free), 10,000 (paid) — not enforced
- ❌ Simultaneous connections: 6 — not enforced
- ❌ Loop limit: 16 Worker invocations in chain — not enforced

### 1.15 Scheduled Handler

- ✅ `export default { scheduled }` — cron handler
- ✅ `controller.scheduledTime` — epoch ms
- ✅ `controller.cron` — cron expression string
- ✅ `controller.noRetry()` — prevent retries
- ✅ Automatic retries on failure (~3 attempts)
- ✅ Max 5 cron triggers per Worker (free), 250 (paid) — not enforced but parsed
- ✅ `controller.type` — "scheduled"
- ✅ Special cron aliases: @daily, @hourly, @weekly, @monthly, @yearly
- ✅ Day/month names: MON-SUN, JAN-DEC
- ✅ Ranges that wrap around (`SAT-SUN`, `22-2`); a day of month and a day of week together match either of them
- ✅ Manual trigger: `GET /cdn-cgi/handler/scheduled?cron=<expr>`

### 1.16 Tail Handler

- ❌ `export default { tail }` — tail worker handler
- ❌ `TailItem`: scriptName, event, eventTimestamp, logs, exceptions, outcome
- ❌ `TailLog`: timestamp, level, message
- ❌ `TailException`: timestamp, name, message
- ❌ `TailRequest`: cf, headers, method, url, getUnredacted()

### 1.17 Email Handler

- ✅ `export default { email }` — email handler
- ✅ `message.from` — envelope From
- ✅ `message.to` — envelope To
- ✅ `message.headers` — Headers (parsed from raw bytes)
- ✅ `message.raw` — ReadableStream
- ✅ `message.rawSize` — size in bytes
- ✅ `message.setReject(reason)` — reject message
- ✅ `message.forward(rcptTo, headers?)` — forward (persisted to DB)
- ✅ `message.reply(message)` — reply (persisted to DB)

### 1.18 Navigator & Performance

- ✅ `navigator.userAgent` — "Cloudflare-Workers" (global_navigator flag)
- ✅ `navigator.language` — "en" (enable_navigator_language flag)
- 🟰 `performance.now()` — ms since timeOrigin (Bun native, not CF semantics)
- ✅ `performance.timeOrigin` — always 0, as on Cloudflare

### 1.19 Timers & Standard APIs

- 🟰 `setTimeout(fn, delay)` / `clearTimeout(id)`
- 🟰 `setInterval(fn, delay)` / `clearInterval(id)`
- ✅ `scheduler.wait(ms, { signal })` — await-able setTimeout alternative; an aborted `signal` rejects with its reason and clears the timer
- 🟰 `atob()` / `btoa()` — Base64 encode/decode
- 🟰 `AbortController` / `AbortSignal` — standard
- 🟰 `AbortSignal.timeout(delay)`, `AbortSignal.abort()`, `AbortSignal.any(signals)`
- 🟰 `CompressionStream` / `DecompressionStream` — gzip, deflate, deflate-raw
- 🟰 `structuredClone(value)` — deep copy
- ✅ `queueMicrotask(fn)` — a callback that throws dispatches an `ErrorEvent` named `error` on the global scope, then is logged unless a listener calls `preventDefault()`
- ⚠️ `reportError(error)` — dispatches an `ErrorEvent` named `error` and logs the error unless cancelled; `filename`, `lineno` and `colno` are left empty
- ❌ Known limit: the workerd `reportErrorTest` case expects `filename` `worker` and V8's line and column numbers; lopata leaves these empty and could not match them, as it runs on JavaScriptCore and loads modules from their real paths
- ⚠️ `Cloudflare.compatibilityFlags` — read-only map of enable flags: those lopata models, resolved from the compatibility date and flags, plus every flag the config lists as `true`; flags lopata does not model that only the date would enable are absent
- 🟰 `console.log/debug/info/warn/error/trace/dir/table`
- 🟰 `EventTarget`, `Event`, `CustomEvent`
- ✅ Global `addEventListener` for `error` (from `reportError()` and `queueMicrotask()`), `unhandledrejection`, `rejectionhandled` and custom events; an uncaught exception from a timer or listener is not dispatched as `error`
- ✅ Unhandled rejection: logged and dispatched as `unhandledrejection`; the worker thread (user worker, Durable Object or Worker Loader) keeps serving
- ✅ Uncaught exception (e.g. thrown from a timer): logged; the request, RPC call or Durable Object call that scheduled it fails with the error, others are not affected. A Durable Object alarm only logs it. Worker-loader threads behave the same
- 🟰 `Blob`, `File`, `FormData`
- 🟰 `MessageChannel`, `MessagePort` (expose_global_message_channel flag)
- 🟰 `AsyncLocalStorage` (nodejs_als / nodejs_compat flag)
- 🟰 `WeakRef`, `FinalizationRegistry` (enable_weak_ref flag)
- 🟰 Full `Intl` API

### 1.20 Worker Limits

- ❌ CPU time: 10ms (free), 30s default / 5 min max (paid) — not enforced
- ❌ Memory: 128 MB per isolate — not enforced
- ❌ Worker size: 3 MB compressed (free), 10 MB (paid) — not enforced
- ❌ Env variables: 64 (free), 128 (paid), 5 KB each — not enforced
- ❌ Number of Workers: 100 (free), 500 (paid) — not enforced
- ❌ Requests/day: 100,000 (free), unlimited (paid) — not enforced
- ❌ URL length: 16 KB — not enforced
- ❌ Request/response headers: 128 KB — not enforced
- ❌ Request body: 100 MB (free/pro), 500 MB (enterprise) — not enforced
- ❌ Console output: 256 KB per request — not enforced
- ❌ Routes per zone: 1,000 — not enforced
- 🟰 WebSocket message: 1 MiB

> **Note:** Worker limits are production deployment constraints. Not enforced in local dev (matching wrangler dev behavior).

### 1.21 Module Rules (wrangler `rules`)

- ✅ `Text` → string, `Data` → ArrayBuffer, `CompiledWasm` → WebAssembly.Module (default export)
- ✅ Default rules: `**/*.txt`, `**/*.html`, `**/*.sql` (Text), `**/*.bin` (Data), `**/*.wasm`, `**/*.wasm?module` (CompiledWasm)
- ✅ `fallthrough` — a rule replaces later rules of its type unless `fallthrough: true`; an import only a replaced rule matches fails
- ✅ Globs as wrangler compiles them (`*` crosses `/`), matched against the imported file's absolute path
- ✅ Workers lopata loads itself (CLI workers, Vite auxiliary workers) and their Durable Objects
- ⚠️ Vite plugin main worker — imports go through Vite, not the rules
- 🟰 `ESModule`, `CommonJS` — loaded by Bun
- ❌ `PythonModule`, `PythonRequirement`

---

## 2. KV (Key-Value Storage)

### 2.1 KVNamespace Methods

- ✅ `kv.get(key, options?)` — read single value (text/json/arrayBuffer/stream)
- ✅ `kv.get(keys, options?)` — bulk read up to 100 keys (returns Map; a missing key maps to `null`)
- ✅ `kv.getWithMetadata(key, options?)` — read value + metadata
- ✅ `kv.getWithMetadata(keys, options?)` — bulk read with metadata (a missing key maps to `null`)
- ✅ `kv.put(key, value, options?)` — write key-value pair
- ✅ `kv.delete(key)` — delete single key
- ✅ `kv.list(options?)` — list keys with pagination

### 2.2 get() Options

- ✅ `type: "text"` — return string (default)
- ✅ `type: "json"` — return parsed JSON
- ✅ `type: "arrayBuffer"` — return ArrayBuffer
- ✅ `type: "stream"` — return ReadableStream
- ✅ `cacheTtl` — edge cache TTL in seconds (validated: at least 30; no caching in dev)

### 2.3 put() Options

- ✅ `expiration` — absolute UNIX epoch timestamp (seconds)
- ✅ `expirationTtl` — seconds from now (minimum 60); wins over `expiration` when both are given
- ✅ Expiration values converted as workerd does (NaN → 0, fractions truncated); a key expires at its expiration second
- ✅ `metadata` — JSON-serializable object (max 1024 bytes)

### 2.4 list() Options & Result

- ✅ `limit` — max keys (default 1000; 0 or below means the default; above 1000 throws)
- ✅ `prefix` — filter by prefix
- ✅ `cursor` — pagination cursor
- ✅ Result: `{ keys: [{ name, expiration?, metadata? }], list_complete, cursor?, cacheStatus: null }`; `cursor` only when `list_complete` is false
- ✅ Keys returned in lexicographic order (UTF-8 bytes)

### 2.5 getWithMetadata() Result

- ✅ `{ value, metadata, cacheStatus }` — cacheStatus always null in dev

### 2.6 Consistency & Limits

- ✅ Key max size: 512 bytes — validated
- ✅ Value max size: 25 MiB — validated
- ✅ Metadata max size: 1024 bytes — validated
- ✅ Key cannot be empty, ".", or ".." — validated, on delete too
- ✅ Errors use Cloudflare's types and messages (e.g. `KV GET failed: 414 …`, `TypeError: Key name cannot be empty.`)
- ✅ Bulk get: max 100 keys — validated
- ✅ All limits configurable via KVLimits
- ⚠️ Eventually consistent — N/A locally (immediate consistency)
- ❌ Max 1 write/second to same key — not enforced
- ❌ Namespaces per account: 1,000 — not enforced
- ❌ Operations per Worker invocation: 1,000 — not enforced

---

## 3. D1 (SQL Database)

### 3.1 D1Database Methods

- ✅ `db.prepare(query)` — prepare SQL statement with ? placeholders; a multi-statement query runs every statement, all or nothing
- ✅ `db.batch(statements)` — execute multiple statements as transaction
- ✅ `db.exec(query)` — execute raw SQL, one query per line (a statement spanning lines throws `D1_EXEC_ERROR`, as on Cloudflare); all lines run in one transaction
- ✅ `db.dump()` — export database as ArrayBuffer
- ⚠️ `db.withSession(option?)` — returns session object (stub, no real replication)
- ✅ Foreign keys are enforced in queries, batches and migrations, as on D1. `PRAGMA foreign_keys` has no effect; `PRAGMA defer_foreign_keys = ON` defers the check to the end of the query, batch or migration

### 3.2 D1PreparedStatement Methods

- ✅ `stmt.bind(...values)` — bind values to ? placeholders (immutable, returns new statement)
- ✅ `stmt.first(column?)` — first row or column value, null if none; a missing column throws `D1_COLUMN_NOTFOUND`
- ✅ `stmt.all()` — all rows as D1Result { success, results, meta }
- ✅ `stmt.run()` — execute; returns the same D1Result as `all()`, rows included
- ✅ Errors use workerd's `D1_ERROR` / `D1_TYPE_ERROR` / `D1_EXEC_ERROR` / `D1_COLUMN_NOTFOUND` prefixes, with a `cause`
- ✅ `stmt.raw(options?)` — results as arrays; { columnNames: true } for header row

### 3.3 D1Meta Fields

- ✅ `duration` — query execution ms
- ⚠️ `rows_read` — rows scanned (approximated: rows returned plus rows changed)
- ✅ `rows_written` — rows modified
- ✅ `last_row_id` — last inserted rowid
- ✅ `changed_db` — whether DB was modified
- ✅ `changes` — number of rows changed by this query (a read reports 0)
- ✅ `size_after` — DB size in bytes after query
- ✅ `served_by` — "lopata-d1"
- ❌ `served_by_region` — execution region
- ❌ `served_by_primary` — whether primary handled query
- ❌ `timings.sql_duration_ms` — pure SQL time
- ❌ `total_attempts` — query attempts including retries

### 3.4 Parameter Binding

- ✅ Anonymous `?` placeholders
- ✅ Ordered `?NNN` placeholders (via bun:sqlite)
- 🟰 Named parameters (`:name`, `@name`, `$name`) — not supported by CF D1 either (planned)
- ❌ Max 100 bound parameters per query — not enforced

### 3.5 Type Mapping

- ✅ null → NULL → null
- ✅ Number (int) → INTEGER → Number
- ✅ Number (float) → REAL → Number
- ✅ String → TEXT → String
- ✅ Boolean → INTEGER (0/1) → Number
- ✅ ArrayBuffer/ArrayBufferView → BLOB → Array (of bytes)
- ✅ undefined, bigint and other unsupported types → throw D1_TYPE_ERROR

### 3.6 Session API (Read Replication)

- ⚠️ `db.withSession()` — returns session (no real replication)
- ⚠️ `db.withSession("first-primary")` — accepted, same behavior
- ⚠️ `db.withSession(bookmark)` — accepted, bookmark ignored
- ⚠️ `session.getBookmark()` — always returns null
- ⚠️ Sequential consistency within session — N/A (single local DB)

### 3.7 Time Travel

- ❌ Always on, 30 days (paid) / 7 days (free) retention
- ❌ Bookmark-based restore
- ❌ Max 10 restores per 10 minutes

### 3.8 Location Hints & Jurisdictions

- ❌ Location hints: wnam, enam, weur, eeur, apac, oc — N/A locally
- ❌ Jurisdictions: eu, fedramp (immutable) — N/A locally

### 3.9 D1 Limits

- ❌ Max DB size: 500 MB (free), 10 GB (paid) — not enforced
- ✅ Database names: any name; `%`, `/` and `\` are percent-encoded in the file name, and a database created before under its verbatim name keeps its file
- ❌ Queries per invocation: 50 (free), 1,000 (paid) — not enforced
- ❌ SQL statement length: 100 KB — not enforced
- ❌ Max bound parameters: 100 — not enforced
- ❌ Max columns per table: 100 — not enforced
- ❌ Max string/BLOB/row size: 2 MB — not enforced
- ❌ Max query duration: 30 seconds — not enforced

---

## 4. R2 (Object Storage)

### 4.1 R2Bucket Methods

- ✅ `bucket.head(key)` — metadata only, returns R2Object | null
- ✅ `bucket.get(key, options?)` — returns R2ObjectBody | null
- ✅ `bucket.get(key, { onlyIf })` — conditional get, may return R2Object without body
- ✅ `bucket.put(key, value, options?)` — store value
- ✅ `bucket.put(key, value, { onlyIf })` — conditional put, returns null on failure (also when the key is missing and the condition requires it)
- ✅ `bucket.delete(keys)` — delete one or multiple keys (up to 1,000)
- ✅ `bucket.list(options?)` — list objects
- ✅ `bucket.createMultipartUpload(key, options?)` — initiate multipart
- ✅ `bucket.resumeMultipartUpload(key, uploadId)` — resume multipart (synchronous)

### 4.2 R2Object Properties

- ✅ `key` — object key
- ✅ `version` — unique version string (32 hex characters; versions stored as UUIDs by older lopata are kept)
- ✅ `size` — size in bytes
- ✅ `etag` — ETag without quotes (MD5)
- ✅ `httpEtag` — ETag with quotes
- ✅ `checksums` — R2Checksums (md5 auto-generated)
- ✅ `uploaded` — Date timestamp
- ✅ `httpMetadata` — R2HTTPMetadata | undefined
- ✅ `customMetadata` — Record<string, string> | undefined
- ✅ `range` — R2Range on get()/head() results (the whole object when no range was requested)
- ⚠️ `storageClass` — always "Standard" (no InfrequentAccess)
- ✅ `writeHttpMetadata(headers)` — copy metadata to Headers

### 4.3 R2ObjectBody (extends R2Object)

- ✅ `body` — ReadableStream
- ✅ `bodyUsed` — boolean
- ✅ `arrayBuffer()` / `bytes()` / `text()` / `json()` / `blob()`
- ✅ A body is a snapshot: the blob of a deleted or overwritten object is kept for 60 s, so a body fetched before the change still reads the old bytes (a stream already reading it is unaffected after that too)

### 4.4 R2GetOptions

- ✅ `onlyIf` — R2Conditional | Headers (conditional headers); `get(key, { range: request.headers, onlyIf: request.headers })` serves range and conditional requests
- ✅ `range` — R2Range | Headers (byte range); an unsatisfiable R2Range throws; an unsatisfiable or multi-range Range header returns the whole object
- ❌ `ssecKey` — SSE-C encryption key

### 4.5 R2PutOptions

- ✅ `onlyIf` — conditional write
- ✅ `httpMetadata` — contentType, contentLanguage, contentDisposition, contentEncoding, cacheControl, cacheExpiry
- ✅ `customMetadata` — arbitrary key-value pairs
- ✅ `md5` / `sha1` / `sha256` / `sha384` / `sha512` — integrity checksums (validated)
- ⚠️ `storageClass` — accepted, always stored as "Standard"
- ❌ `ssecKey` — SSE-C encryption key

### 4.6 R2ListOptions

- ✅ `limit` — max 1000 (default 1000)
- ✅ `prefix` — filter by prefix
- ✅ `cursor` — pagination token (key-based)
- ✅ `delimiter` — grouping character (e.g. "/"); `limit` counts delimited prefixes too
- ✅ `startAfter` — lexicographic start (exclusive)
- ✅ `include` — ["httpMetadata", "customMetadata"]; metadata is returned only when included from compatibility date 2022-08-04 or with `r2_list_honor_include`; before that list returns both

### 4.7 R2 List Result

- ✅ `objects` — R2Object[]
- ✅ `delimitedPrefixes` — string[]
- ✅ `truncated` — boolean
- ✅ `cursor` — present when truncated

### 4.8 R2Conditional

- ✅ `etagMatches` — If-Match (supports string or string[], wildcards)
- ✅ `etagDoesNotMatch` — If-None-Match
- ✅ `uploadedBefore` — If-Unmodified-Since
- ✅ `uploadedAfter` — If-Modified-Since
- ~~`secondsGranularity`~~ — does not exist in CF R2 API

### 4.9 R2Range

- ✅ `{ offset, length? }` — from offset
- ✅ `{ offset?, length }` — for length bytes
- ✅ `{ suffix }` — last N bytes

### 4.10 Multipart Upload

- ✅ `createMultipartUpload(key, options?)` — returns R2MultipartUpload
- ✅ `resumeMultipartUpload(key, uploadId)` — returns handle (synchronous)
- ✅ `upload.uploadPart(partNumber, value)` — upload part (temp files)
- ✅ `upload.abort()` — abort upload
- ✅ `upload.complete(uploadedParts)` — finalize (concatenates parts)
- ✅ Part sizes: every part but the last at least 5 MiB (configurable via `minMultipartPartSize`) and of equal size, the last no larger — validated on `complete()` with R2's error codes
- ❌ Max part size 5 GiB, max 10,000 parts — not enforced
- ✅ Concurrent `complete()` calls: only one finishes the upload
- ❌ Uncompleted uploads auto-abort after 7 days — not enforced

### 4.11 R2 Limits

- ✅ Max key length: 1,024 bytes — validated
- ✅ Key layout: keys are opaque strings in SQLite and bodies are blobs in `.lopata/r2/.blobs/`, so an empty key, long key segments, `a` next to `a/b` and keys containing `..` all work. Objects stored by earlier versions at `.lopata/r2/<bucket>/<key>` move to blobs when the bucket opens
- ✅ Max metadata size: 2,048 bytes (custom) — validated
- ✅ Max keys per delete(): 1,000 — validated
- ✅ All limits configurable via R2Limits
- ❌ Max object size: 5 GiB (single put), 5 TiB (multipart) — not enforced
- ❌ Max buckets per account: 1,000,000 — not enforced
- ❌ Jurisdictions: eu, fedramp — N/A locally

---

## 5. Durable Objects

### 5.1 DurableObject Base Class

- ✅ `constructor(ctx: DurableObjectState, env: Env)` — receives state and bindings
- ✅ `fetch(request)` — HTTP request handler (legacy)
- ✅ `alarm(alarmInfo?)` — alarm handler; AlarmInvocationInfo: { retryCount, isRetry }
- ✅ `webSocketMessage(ws, message)` — WebSocket Hibernation handler
- ✅ `webSocketClose(ws, code, reason, wasClean)` — WebSocket close handler
- ✅ `webSocketError(ws, error)` — WebSocket error handler
- ✅ Public methods exposed as RPC

### 5.2 DurableObjectState

- ✅ `state.id` — DurableObjectId (readonly)
- ✅ `state.storage` — DurableObjectStorage (readonly)
- ✅ `state.blockConcurrencyWhile(callback)` — block events during async init
- ✅ `state.waitUntil(promise)` — no-op in DOs (API compat)
- ✅ `state.acceptWebSocket(ws, tags?)` — accept WebSocket for hibernation (max 32,768)
- ✅ `state.getWebSockets(tag?)` — get attached WebSockets
- ✅ `state.setWebSocketAutoResponse(pair?)` — auto-respond without waking DO
- ✅ `state.getWebSocketAutoResponse()` — get current auto-response
- ✅ `state.getWebSocketAutoResponseTimestamp(ws)` — last auto-response time
- ✅ `state.setHibernatableWebSocketEventTimeout(ms?)` — max WS event handler runtime
- ✅ `state.getHibernatableWebSocketEventTimeout()` — get timeout
- ✅ `state.getTags(ws)` — get WebSocket tags
- ✅ `state.abort(message?)` — force reset DO

### 5.3 DurableObjectStorage — SQL API

- ✅ `storage.sql.exec(query, ...bindings)` — execute SQL, returns SqlStorageCursor (synchronous)
- ✅ `storage.sql.databaseSize` — current DB size in bytes
- ✅ Foreign keys are enforced from the start, as in workerd; `PRAGMA foreign_keys` and `PRAGMA defer_foreign_keys` work
- ⚠️ No implicit transaction spans separate `exec()` calls, so `PRAGMA defer_foreign_keys = ON` defers the check only within one `exec()`, `transactionSync()` or `transaction()`. A violation found at the end throws there and rolls that transaction back; Cloudflare checks at the end of the event, rolls back its uncommitted writes and resets the object
- ✅ SqlStorageCursor: columnNames, rowsRead, rowsWritten, [Symbol.iterator], next(), toArray(), one(), raw() — all read from one position, so each row is read once, as in workerd; `raw()` returns a lazy iterator
- ❌ Point-in-time recovery: `storage.getCurrentBookmark()`, `getBookmarkForTime()`, `onNextSessionRestoreBookmark()`
- ❌ Known limit: 6 workerd conformance cases depend on what lopata does not provide. The 5 SQLITE_FULL critical-error and automatic-rollback cases in `sql-test` and `sync-kv-test` need workerd's test-only `setMaxPageCountForTest()` hook, and `testSessionsAPIBookmark` needs point-in-time recovery. The remaining failing case, `sql-test/default`, is one test of the whole SQL API; it stops at workerd's experimental-only `sql.ingest()` and, past that, at SQLite error messages, to which workerd appends the error offset and code (`syntax error at offset 7`).

> **Note:** Each DO instance gets its own SQLite file at `.lopata/do-sql/<namespace>/<id>.sqlite`

### 5.4 DurableObjectStorage — Synchronous KV API

- ✅ `storage.kv.get(key)` — synchronous get
- ✅ `storage.kv.put(key, value)` — synchronous put
- ✅ `storage.kv.delete(key)` — synchronous delete, returns boolean
- ✅ `storage.kv.list(options?)` — returns Iterable<[string, any]>
- ✅ List options: start, startAfter, end, prefix, reverse, limit

### 5.5 DurableObjectStorage — Async KV API

- ✅ `storage.get(key, options?)` — single key get
- ✅ `storage.get(keys, options?)` — batch get (max 128 keys)
- ✅ `storage.put(key, value, options?)` — single key put
- ✅ `storage.put(entries, options?)` — batch put (max 128 pairs)
- ✅ `storage.delete(key, options?)` — single delete
- ✅ `storage.delete(keys, options?)` — batch delete (max 128 keys)
- ✅ `storage.deleteAll(options?)` — delete all storage: KV data and the object's SQL database with every table in it
- ✅ `storage.list(options?)` — list all pairs
- ✅ List options: start, startAfter, end, prefix, reverse, limit

### 5.6 Storage Options

- ⚠️ `allowConcurrency` — accepted, no-op in dev
- ⚠️ `allowUnconfirmed` — accepted, no-op in dev
- ⚠️ `noCache` — accepted, no-op in dev

### 5.7 Alarms

- ✅ `storage.getAlarm(options?)` — get alarm time (ms epoch) or null
- ✅ `storage.setAlarm(time, options?)` — set alarm (Date or number); overrides previous
- ✅ `storage.deleteAlarm(options?)` — delete pending alarm
- ✅ One alarm per DO; times in past trigger immediately
- ✅ At-least-once delivery; exponential backoff retry (2s initial, max 6 retries)
- ✅ Alarms persisted to SQLite and restored on startup; the stored alarm is deleted only after the handler succeeds, so one interrupted by the end of the process runs again. `getAlarm()` returns null while the handler runs, as in workerd
- ✅ An alarm that meets a locked local database waits and runs once the lock is gone

### 5.8 Transactions

- ✅ `storage.transactionSync(callback)` — savepoint over the DO's KV and SQL data; nests; a throw rolls back
- ✅ `storage.transaction(callback)` — savepoint over KV and SQL data; nests; a throw or `txn.rollback()` rolls back
- ✅ A transaction (also D1 `batch()` and `exec()`) takes the write lock before it reads, so a write from another thread waits instead of failing it with `database is locked`; `storage.transaction()` takes it at its first write, so one that only reads and awaits blocks nobody
- ✅ Transaction object: get, put, delete, list, getAlarm, setAlarm, deleteAlarm, rollback; deleteAll throws (as in workerd)
- ✅ Implicit transactions: multiple writes without await are auto-coalesced

### 5.9 storage.sync()

- ✅ `storage.sync()` — no-op, returns resolved promise (writes are synchronous in SQLite)

### 5.10 DurableObjectId

- ✅ `id.toString()` — 64-digit hex string
- ✅ `id.equals(other)` — compare two IDs
- ✅ `id.name` — name if created via idFromName(), undefined otherwise

### 5.11 DurableObjectNamespace

- ✅ `namespace.idFromName(name)` — deterministic ID from SHA256
- ✅ `namespace.newUniqueId(options?)` — random 64-hex-digit ID; jurisdiction option ignored
- ✅ `namespace.idFromString(hexId)` — reconstruct from 64 hex digits (case-insensitive, normalized to lowercase); anything else throws `TypeError: Invalid Durable Object ID: must be 64 hex digits`. The 32-digit IDs minted by Lopata 0.31 and older are still accepted. The namespace MAC that workerd checks is not emulated.
- ✅ `namespace.get(id, options?)` — get stub; locationHint ignored
- ✅ `namespace.getByName(name)` — convenience: idFromName + get
- ❌ `namespace.jurisdiction(jurisdiction)` — sub-namespace scoped to jurisdiction

### 5.12 DurableObjectStub

- ✅ `stub.id` — DurableObjectId
- ✅ `stub.name` — name if applicable
- ✅ `stub.fetch(request)` — send HTTP request (legacy)
- ~~`stub.connect(options?)`~~ — does not exist in CF Workers API (use `stub.fetch()` with Upgrade header)
- ✅ `stub.<rpcMethod>(...args)` — RPC calls (all async, E-order guarantee via request queue)

### 5.13 WebSocket Hibernation

- ✅ Max 32,768 connections per DO — configurable, validated
- ✅ Tags: up to 10 per socket, max 256 chars each — configurable, validated
- ✅ Auto-response: max 2,048 chars for request/response — configurable, validated
- ✅ Event handlers: webSocketMessage, webSocketClose, webSocketError
- ✅ `WebSocketRequestResponsePair` class exported from cloudflare:workers
- ❌ Max message size: 32 MiB — not enforced
- ❌ Hibernation after ~10 seconds idle — not simulated (in-process)

### 5.14 Input/Output Gates

- ✅ Input gate: request queue serializes all requests (E-order)
- ✅ blockConcurrencyWhile defers all requests until complete
- ⚠️ allowConcurrency — accepted but not enforced (all requests serialized)
- ⚠️ Output gate — N/A (writes are synchronous in SQLite)
- ✅ Write coalescing: multiple writes without await → single atomic transaction

### 5.15 Jurisdictions & Location Hints

- ⚠️ Jurisdictions: eu, fedramp — accepted, ignored (N/A locally)
- ⚠️ Location hints: wnam, enam, sam, weur, eeur, apac, oc, afr, me — accepted, ignored

### 5.16 Eviction Behavior

- ✅ Configurable eviction timeout (default 120s, 0 to disable)
- ✅ Eviction skipped when: blockConcurrencyWhile active, active requests, WebSockets accepted
- ✅ Stubs survive eviction (cached separately)
- ✅ Alarms survive eviction
- ✅ Instances re-created on access after eviction

### 5.17 Configuration (wrangler.toml)

- ✅ `[durable_objects].bindings` — name, class_name
- ✅ `[[migrations]]` — tag, new_sqlite_classes, new_classes
- ✅ script_name — a class another worker in `lopata.config.ts` (or a Vite auxiliary worker) hosts; same instances
  from every worker, RPC and `fetch()` in both directions, cycles; the hosting worker must also bind the class
- ❌ environment — ignored; every worker runs with the `--env` lopata was started with
- ✅ renamed_classes, deleted_classes — migration ops (renames storage rows + do-sql dirs)
- ✅ Same class name in two workers — each worker keeps its own data: the main worker under the class name, an auxiliary worker under `<worker>/<class>` (do_* rows, `do-sql/` directory, migration tags)
- ❌ transferred_classes — cross-Worker DO transfer not supported

### 5.18 DO Limits

- ✅ WebSocket connections: 32,768 — configurable, validated
- ✅ WebSocket tags: 10 per socket, 256 chars — configurable, validated
- ❌ CPU per request: 30s — not enforced
- ❌ Storage per DO (SQLite): 10 GB — not enforced
- ❌ KV key+value: 2 MB combined — not enforced
- ❌ Keys per batch: 128 — not enforced
- ❌ Soft request limit: 1,000 req/s — not enforced

---

## 6. Queues

### 6.1 Queue Producer

- ✅ `queue.send(body, options?)` — send single message
- ✅ `queue.sendBatch(messages, options?)` — send batch (max 100 messages, 256 KB total)

### 6.2 send() Options

- ✅ `contentType` — "json" | "text" | "bytes" | "v8"; the default follows the `queues_json_messages` flag (`json` from compatibility date 2024-03-18, `v8` before; `json` without a date)
- ⚠️ `v8` bodies use structured clone (`Map`, `Set`, `Date`, `BigInt`, cycles survive), but `Error.cause` is lost (Bun's `v8.serialize`)
- ✅ `delaySeconds` — delivery delay 0-43,200 (12 hours) — validated

### 6.3 sendBatch() Message Format

- ✅ `body` — message payload (max 128,000 bytes per message) — validated
- ✅ `contentType` — per-message override
- ✅ `delaySeconds` — per-message delay

### 6.4 Queue Consumer Handler

- ✅ `export default { queue(batch, env, ctx) }` — consumer handler

### 6.5 MessageBatch

- ✅ `batch.queue` — queue name
- ✅ `batch.messages` — Message[]
- ✅ `batch.ackAll()` — acknowledge all messages
- ✅ `batch.retryAll(options?)` — retry all; options: { delaySeconds }

### 6.6 Message

- ✅ `message.id` — unique identifier (32 hex characters)
- ✅ `message.timestamp` — Date when published
- ✅ `message.body` — deserialized payload
- ✅ `message.attempts` — delivery attempt count (starts at 1; restarts at 1 in the dead letter queue)
- ✅ `message.ack()` — acknowledge this message
- ✅ `message.retry(options?)` — retry this message; options: { delaySeconds }
- ✅ Individual ack/retry overrides batch-level; last invocation wins

### 6.7 Consumer Configuration

- ✅ `max_batch_size` — 1-100 (default 10)
- ✅ `max_batch_timeout` — 0-60 seconds (default 5); a full batch is delivered at once, a partial batch after the timeout (so a single `send()` arrives after about 5 s by default)
- ✅ `max_retries` — 0-100 (default 3); a message is delivered `max_retries + 1` times
- ✅ `dead_letter_queue` — DLQ name
- ✅ `max_concurrency` — 1-250 (default auto) — concurrency gate in consumer
- ✅ `retry_delay` — default delay for retried messages

### 6.8 Dead Letter Queues

- ✅ Messages routed to DLQ after exhausting max_retries
- ✅ DLQ is a normal queue (can have its own consumer/DLQ)
- ✅ Without DLQ: messages permanently deleted after max_retries

### 6.9 Pull-Based (HTTP) Consumers

- ✅ `POST .../messages/pull` — pull messages; params: batch_size, visibility_timeout_ms
- ✅ `POST .../messages/ack` — ack/retry; body: { acks, retries }
- ✅ v8 content type NOT supported by pull consumers — validated

### 6.10 Queue Limits

- ✅ Message size: 128,000 bytes — validated, with Cloudflare's error text
- ✅ Messages per sendBatch: 100 / 256 KB total — validated
- ✅ delaySeconds max: 43,200 (12 hours) — validated
- ✅ All limits configurable via QueueLimits
- ✅ Message retention: configurable (default 4 days)
- ❌ Queues per account: 10,000 — not enforced
- ❌ Per-queue throughput: 5,000 msg/s — not enforced
- ❌ Max concurrent consumers: 250 — not enforced

---

## 7. Workflows

### 7.1 WorkflowEntrypoint

- ✅ `import { WorkflowEntrypoint } from 'cloudflare:workflows'`
- ✅ `async run(event: WorkflowEvent<T>, step: WorkflowStep): Promise<T>` — required method
- ✅ `this.ctx` — ExecutionContext
- ✅ `this.env` — Env bindings

### 7.2 WorkflowEvent

- ✅ `event.payload` — user-provided data (immutable)
- ✅ `event.timestamp` — instance creation time (Date)
- ✅ `event.instanceId` — instance identifier

### 7.3 WorkflowStep Methods

- ✅ `step.do(name, callback)` — execute durable step (checkpointed)
- ✅ `step.do(name, config, callback)` — with retry/timeout config
- ✅ `step.sleep(name, duration)` — sleep (ms or human-readable, up to 365 days)
- ✅ `step.sleepUntil(name, timestamp)` — sleep until Date or epoch ms
- ✅ `step.waitForEvent(name, { type, timeout? })` — wait for external event

### 7.4 WorkflowStepConfig

- ✅ `retries.limit` — total retry attempts (accepts Infinity; default 5)
- ✅ `retries.delay` — base delay (ms or human-readable; default 10s)
- ✅ `retries.backoff` — "constant" | "linear" | "exponential" (default exponential)
- ✅ `timeout` — per-attempt timeout (ms or human-readable; default 10 min)

### 7.5 NonRetryableError

- ✅ `import { NonRetryableError } from 'cloudflare:workflows'`
- ✅ `throw new NonRetryableError(message, name?)` — force immediate failure

### 7.6 Workflow Binding

- ✅ `env.MY_WORKFLOW.create(options?)` — create instance; options: { id?, params? }
- ✅ `env.MY_WORKFLOW.createBatch(batch)` — create up to 100 instances
- ✅ `env.MY_WORKFLOW.get(id)` — get instance by ID
- ✅ `env.MY_WORKFLOW.deleteBatch(ids)` — delete up to 100 instances

### 7.7 WorkflowInstance

- ✅ `instance.id` — instance identifier
- ✅ `instance.pause()` — suspend instance
- ✅ `instance.resume()` — resume paused instance
- ✅ `instance.terminate(options?)` — permanently stop (via AbortController); `{ rollback: true }` compensates first
- ✅ `instance.restart(options?)` — cancel and re-run from the beginning or from a step (`{ from: { name, count?, type? } }`)
- ✅ `instance.delete()` — stop and remove the instance
- ✅ `instance.status()` — returns InstanceStatus
- ✅ `instance.sendEvent({ type, payload })` — deliver event to waitForEvent

### 7.8 InstanceStatus

- ✅ Status values: queued, running, paused, errored, terminated, complete, waiting
- ⚠️ waitingForPause, unknown — not implemented
- ✅ `error?` — { name, message }
- ✅ `output?` — return value from run()

### 7.9 Workflow Limits

- ✅ Max steps: 1,024 — validated
- ✅ Persisted state per step: 1 MiB — validated
- ✅ Instance ID max: 100 chars — validated
- ✅ Step name max: 256 chars — validated
- ✅ createBatch max: 100 — validated
- ✅ sleep max: 365 days — validated
- ✅ Concurrent running instances: configurable via maxConcurrentInstances
- ✅ State retention: configurable via maxRetentionMs
- ✅ All limits configurable via WorkflowLimits
- ❌ Event payload: 1 MiB — not enforced
- ❌ Event type max: 100 chars — not enforced
- ❌ Workflow name max: 64 chars — not enforced

---

## 8. Cache API

### 8.1 Cache Objects

- ✅ `caches.default` — default cache (global, registered on globalThis)
- ✅ `caches.open(name)` — named cache (isolated namespace)

### 8.2 Cache Methods

- ✅ `cache.put(request, response)` — store response (GET only, no 206, no Vary:*)
- ✅ `cache.match(request, options?)` — retrieve response; options: { ignoreMethod }
- ✅ `match()` conditional requests: `If-None-Match` / `If-Modified-Since` → 304
- ✅ `match()` range requests: 206 for one range, `multipart/byteranges` for several, 416 when unsatisfiable
- ✅ `cf.cacheKey` on the request — put/match/delete key the entry by it instead of the URL (`new Request(url, { cf })` keeps `init.cf` as `request.cf`)
- ✅ `cache.delete(request, options?)` — remove response; options: { ignoreMethod }

### 8.3 Cache Constraints

- ⚠️ Only functional on custom domains — N/A locally (always works)
- ⚠️ Per-data-center locality — N/A locally (single instance)
- ✅ Max object size: 512 MB — validated via CacheLimits
- ❌ Calls share subrequest quota — not enforced
- ✅ `Cache-Control: private` / `no-cache` / `no-store` responses not stored — silently skipped
- ✅ Responses with Set-Cookie stored only with `Cache-Control: private=set-cookie`, which strips the cookie
- ✅ A 304 response passed to `put()` is discarded
- ✅ Rejects 206 Partial Content responses
- ✅ Rejects Vary: * responses
- ✅ Parses Cache-Control (s-maxage, max-age, no-store, no-cache, private) and Expires headers
- ✅ Adds `cf-cache-status: HIT` header on cache hits
- ✅ Lazy-deletes expired entries

### 8.4 Fetch Cache Options (cf.*)

- ❌ `cf.cacheTtl` — override edge cache TTL — not intercepted
- ❌ `cf.cacheEverything` — cache all content types — not intercepted
- ❌ `cf.cacheTtlByStatus` — per-status TTL — not intercepted
- ❌ `cf.cacheKey` — custom cache key (Enterprise) — not intercepted
- ❌ `cf.cacheTags` — tags for selective purge — not intercepted

> **Note:** Fetch cf cache options are edge features. Use the Cache API directly for local caching.

### 8.5 CF-Cache-Status Header Values

- ✅ HIT — returned on cache match
- ⚠️ MISS, EXPIRED, STALE, BYPASS, REVALIDATED, UPDATING, DYNAMIC, NONE/UNKNOWN — not distinguished

---

## 9. Static Assets

### 9.1 ASSETS Binding

- ✅ `env.ASSETS.fetch(request)` — serve static asset by pathname
- ✅ Fetcher interface, hostname irrelevant
- ✅ Respects html_handling and not_found_handling config

### 9.2 Assets-Only Workers (no `main`)

- ✅ A config with `assets` and no `main` runs as a static-site worker — no module is
  imported, no worker thread is spawned, and no import-graph watcher is started
- ✅ Works as the single worker, and as a `main`/auxiliary worker in `lopata.config.ts`
  (including host- and route-based dispatch)
- ✅ `html_handling` / `not_found_handling` / `_headers` / `_redirects` apply as usual
- ✅ A service binding into one resolves to its asset layer (`binding.fetch()`); an RPC
  call throws, since there is no script to expose methods
- ✅ Asset edits are picked up per request — including `_headers` / `_redirects`, whose
  rules are re-read when the file changes. There is nothing to hot-reload
- ✅ A worker with neither `main` nor `assets` is rejected when it starts, with a clear
  error (loading a bindings-only config for `lopata kv|r2|d1` or tests still works)

### 9.3 Configuration

- ✅ `assets.directory` — path to static files folder
- ✅ `assets.binding` — binding name in Worker code
- ✅ `assets.html_handling` — "auto-trailing-slash" (default) | "force-trailing-slash" | "drop-trailing-slash" | "none"
- ✅ `assets.not_found_handling` — "none" (default) | "single-page-application" | "404-page"
- ✅ `assets.run_worker_first` — false (default) | true | string[] (`*` globs, `!/` rules exclude paths). A worker that runs first owns the response, 404 included

### 9.4 HTML Handling Modes

- ✅ `auto-trailing-slash` — .html stripped, index.html with slash, redirects for canonical URLs
- ✅ `force-trailing-slash` — all URLs require trailing slash (307 redirect)
- ✅ `drop-trailing-slash` — no trailing slashes (307 redirect)
- ✅ `none` — only exact file paths with extensions resolve

### 9.5 `_headers` File

- ✅ Custom headers per URL path/pattern
- ✅ Splats (*) and placeholders (:name)
- ✅ `!Header-Name` to remove headers
- ✅ Max 100 rules, 2,000 chars per line — configurable via StaticAssetsLimits
- ✅ Only applies to static asset responses

### 9.6 `_redirects` File

- ✅ Static and dynamic redirects
- ✅ Status codes: 301, 302, 303, 307, 308; 200 for proxying
- ✅ Splats and placeholders supported
- ✅ Max 2,000 static + 100 dynamic redirects
- ✅ Applied before headers, before asset matching

### 9.7 Default Headers on Assets

- ✅ Content-Type — detected by file extension (via Bun.file().type)
- ✅ Cache-Control — `public, max-age=0, must-revalidate`
- ✅ ETag — based on mtime+size (fast)
- ✅ If-None-Match — returns 304 when ETag matches
- ❌ CF-Cache-Status — HIT or MISS — not added

### 9.8 Static Assets Limits

- ❌ Files per version: 20,000 (free), 100,000 (paid) — not enforced
- ❌ Max file size: 25 MiB per file — not enforced

---

## 10. Service Bindings

### 10.1 Fetcher Interface (HTTP Mode)

- ✅ `binding.fetch(input, init?)` — forward HTTP request to bound Worker
- ✅ `binding.connect(address, options?)` — TCP socket to the target's `connect()` handler; no TLS or `startTls()` over the binding
- ~~`binding.queue(queueName, messages)`~~ — does not exist in CF Workers API
- ~~`binding.scheduled(options?)`~~ — does not exist in CF Workers API

### 10.2 WorkerEntrypoint (RPC Mode)

- ✅ `import { WorkerEntrypoint } from 'cloudflare:workers'`
- ✅ Any public method becomes callable via RPC
- ✅ `this.env` — access bindings; `this.ctx` — ExecutionContext
- ❌ protected/private methods not exposed — no visibility enforcement
- ✅ New instance per invocation (stateless)
- ✅ Handler-object exports (`export default { method(arg, env, ctx) {} }`): only the object's own methods are callable over RPC (an inherited one fails with workerd's "does not implement the method" TypeError), each called as `(arg, env, ctx)`; the caller must send exactly one argument and the method may declare at most those three parameters, otherwise a `TypeError` with workerd's text. A function read as a property (`await env.SVC.fn`) keeps the caller's arguments

### 10.3 Named Entrypoints

- ✅ Multiple WorkerEntrypoint classes per Worker
- ✅ Bind to specific entrypoint via `entrypoint` field in config

### 10.4 RpcTarget

- ✅ `import { RpcTarget } from 'cloudflare:workers'` — class with brand symbol
- ✅ Objects extending RpcTarget sent as stubs (not serialized) — via `createRpcStub()`
- ✅ `_`-prefixed properties filtered (returns undefined)
- ⚠️ Instance properties accessible over RPC — no strict filtering (CF blocks them)

### 10.5 RPC Serializable Types

- ✅ Structured cloneable: objects, arrays, strings, numbers, etc. — structured-cloned when the call crosses a worker thread (service binding to another worker, Durable Object, Worker Loader); passed by reference within one thread
- ⚠️ ReadableStream / WritableStream — passed by reference within one thread; across a worker thread the call fails with a `DataCloneError` (Bun's structured clone)
- ⚠️ Request, Response, Headers — as streams: same thread only
- ⚠️ Functions → stubs; RpcTarget subclasses → stubs (`createRpcFunctionStub()` / `createRpcStub()`) — same thread only; across a worker thread lopata warns and the call fails with a `DataCloneError`
- ❌ AbortSignal — passing one to an RPC method fails (the worker thread's `postMessage` cannot clone it)
- ⚠️ Max serialized payload: 32 MiB — limit defined but not enforced

### 10.6 Promise Pipelining

- ✅ RPC returns custom thenables for speculative chaining
- ✅ `await env.SERVICE.getCounter().increment()` — works (in-process)

### 10.7 Stub Lifecycle

- ✅ `using` keyword for automatic disposal — `Symbol.dispose` no-op on all stubs
- ✅ `stub.dup()` — duplicate handle (creates fresh stub wrapping same target)
- ⚠️ Auto-disposed when execution context ends — no-op (in-process, no real disposal needed)

### 10.8 RPC Error Handling

- ✅ Exceptions propagate; message and name retained
- ⚠️ Stack trace — preserved (in-process), CF strips it

### 10.9 Configuration (wrangler.toml)

- ✅ `[[services]]` — binding, service, entrypoint?
- ⚠️ Same-account only — N/A locally (single worker module)

### 10.10 Service Bindings Limits

- ✅ Max subrequests: configurable (default 1000) — tracked and enforced
- ❌ Max 32 Worker invocations per chain — not enforced

---

## 11. Scheduled (Cron Triggers)

### 11.1 Handler

- ✅ `export default { scheduled(controller, env, ctx) }` — cron handler

### 11.2 ScheduledController

- ✅ `controller.scheduledTime` — Unix timestamp in ms
- ✅ `controller.cron` — cron pattern string
- ✅ `controller.noRetry()` — prevent retries
- ✅ `controller.type` — "scheduled"

### 11.3 Cron Syntax

- ✅ 5 fields: minute, hour, day-of-month, month, day-of-week
- ✅ Special chars: *, comma, dash, /
- ✅ Special chars: L, W, # — last day/weekday, nearest weekday, Nth occurrence
- ✅ All schedules in UTC, whatever the time zone of the machine
- ✅ Days of the week: 1 = Sunday to 7 = Saturday, as on Cloudflare (crontab counts from 0); `0` is refused
- ✅ Day names: SUN-SAT (case-insensitive)
- ✅ Month names: JAN-DEC (case-insensitive)
- ✅ Special aliases: @daily, @midnight, @hourly, @weekly, @monthly, @yearly, @annually

### 11.4 Configuration

- ✅ `[triggers].crons` — array of cron patterns in wrangler.toml
- ❌ Max 5 triggers per Worker (free), 250 (paid) — not enforced
- ✅ Minimum interval: 1 minute (60-second check interval)

### 11.5 Retry Behavior

- ⚠️ Automatic retries — not implemented in dev (noRetry is no-op)
- ✅ `noRetry()` — accepted

### 11.6 Testing

- ✅ `/cdn-cgi/handler/scheduled?cron=...` endpoint in dev server
- ❌ createScheduledController in vitest — not provided

---

## 12. Images Binding

### 12.1 Binding Methods

- ✅ `env.IMAGES.input(stream)` — create ImageTransformer from ReadableStream
- ✅ `env.IMAGES.info(stream)` — get image info: format, fileSize, width, height

### 12.2 ImageTransformer Methods

- ✅ `.transform(options)` — apply transform (chainable)
- ✅ `.draw(image, options?)` — overlay another image (chainable)
- ✅ `.output(options)` — encode and output (required)

### 12.3 Transform Options — Sizing

- ✅ `width` — max width
- ✅ `height` — max height
- ✅ `fit` — "scale-down" | "contain" | "cover" | "crop" | "pad" | "squeeze" (mapped to Sharp equivalents)
- ✅ `dpr` — device pixel ratio multiplier (scales width/height)

### 12.4 Transform Options — Gravity / Cropping

- ✅ `gravity` — "auto" | "left" | "right" | "top" | "bottom" | "center" (mapped to Sharp gravity)
- ❌ `gravity` — "face" | { x, y } — face detection / coordinate-based not supported
- ❌ `zoom` — 0-1, crop closeness for face detection
- ✅ `trim` — trim threshold (number or boolean)

### 12.5 Transform Options — Color / Tone

- ✅ `brightness` — 1.0 = no change
- ✅ `contrast` — 1.0 = no change (via Sharp linear)
- ✅ `gamma` — exposure adjustment (via Sharp gamma)
- ✅ `saturation` — 0 = grayscale (via Sharp modulate)
- ✅ `background` — CSS4 color for padding/transparency

### 12.6 Transform Options — Sharpness / Blur

- ✅ `blur` — radius 1-250
- ✅ `sharpen` — 0-10

### 12.7 Transform Options — Rotation / Flip

- ✅ `rotate` — 90, 180, 270 degrees clockwise
- ✅ `flip` — "h" | "v" | "hv" (mapped to Sharp flip/flop)

### 12.8 Transform Options — Format / Encoding

- ✅ `format` — "avif" | "webp" | "jpeg" | "png" | "gif" — via Sharp
- ✅ `format` — "auto" (picks format from source, defaults to webp)
- ❌ `format` — "baseline-jpeg" | "json" — not supported
- ✅ `quality` — 1-100
- ✅ `quality` — "high" (85) | "medium-high" (72) | "medium-low" (50) | "low" (30) presets
- ✅ `compression` — "fast" (reduces effort for PNG/WebP/AVIF)
- ❌ `anim` — boolean (preserve animation frames)
- ✅ `metadata` — "keep" | "copyright" | "none"

### 12.9 Transform Options — AI Features

- ❌ `segment` — "foreground" (requires Cloudflare AI backend)

### 12.10 Transform Options — Border

- ✅ `border` — { color, width?, top?, right?, bottom?, left? } (via Sharp extend)

### 12.11 Draw Options (Overlays)

- ✅ `opacity` — 0.0-1.0 (via composite dest-in blend)
- ✅ `repeat` — true | "x" | "y"
- ✅ `top` / `left` / `bottom` / `right` — pixel offsets (bottom/right computed from metadata)

### 12.12 Output Options

- ✅ `format` — MIME type: "image/avif" | "image/webp" | "image/jpeg" | "image/png" | "image/gif"
- ✅ `quality` — 1-100

### 12.13 Output Result

- ✅ `.image()` — ReadableStream
- ✅ `.contentType()` — MIME type string
- ✅ `.response()` — full HTTP Response

### 12.14 Supported Formats

- ✅ Input: JPEG, PNG, GIF, WebP, AVIF — format detection via magic bytes
- ✅ Input: SVG — detected via text content
- ❌ Input: HEIC — not detected
- ✅ Output: JPEG, PNG, GIF, WebP, AVIF — via Sharp
- ❌ Output: JSON (metadata only)

### 12.15 Images Limits

- ❌ Max input file: 70 MB — not enforced
- ❌ Max image area: 100 megapixels — not enforced
- ❌ Max dimension: 12,000 px (non-AVIF), 1,200 px (AVIF) — not enforced
- ❌ Animation total area: 50 megapixels — not enforced

---

## 13. Environment Variables & Secrets

### 13.1 Environment Variables

- ✅ `[vars]` in wrangler.toml — plain text, non-encrypted
- ❌ JSON/nested objects supported as values — only string values
- ✅ Accessed via `env.VAR_NAME`, `this.env.VAR_NAME`
- ⚠️ `process.env.VAR_NAME` — populated in Vite plugin path only, not in standalone CLI
- ✅ `import { env } from "cloudflare:workers"` — top-level access (via globalEnv getter)
- ✅ Non-inheritable across environments

### 13.2 Secrets

- ⚠️ Secrets indistinguishable from env vars in Worker code — loaded from .dev.vars/.env
- ❌ `wrangler secret put/delete/list/bulk` — CLI commands not applicable

### 13.3 Local Development

- ✅ `.dev.vars` file (dotenv format)
- ✅ `.env` file as fallback
- ✅ `.dev.vars` takes priority over `.env`
- ✅ `.dev.vars.<environment>` — environment-specific

### 13.4 Environment-Specific

- ✅ `[env.<NAME>].vars` — per-environment variables
- ✅ Non-inheritable: env-specific values override top-level config
- ✅ `--env <name>` CLI flag in dev.ts

### 13.5 Secrets Store (Account-Level)

- ❌ Centralized secrets shared across Workers
- ❌ `await env.SECRET.get()` — async access
- ❌ Configured via `[[secrets_store_secrets]]` in wrangler.toml

### 13.6 Env Limits

- ❌ Variables per Worker: 64 (free), 128 (paid) — not enforced
- ❌ Variable value size: 5 KB — not enforced

---

## 14. Dashboard API

Not a Cloudflare feature: the local API behind `/__dashboard`, with no authentication.

- ✅ `/__api` and its trace WebSocket answer only on `localhost`, `*.localhost`, IP addresses and configured hosts, and to a browser only for pages of the same origin; anything else gets `403`
- ✅ `--host` warns that the API is reachable from the network
