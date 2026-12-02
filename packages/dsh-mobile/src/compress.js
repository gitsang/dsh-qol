/**
 * Transparent compression for large JSON responses (node half of dsh-mobile).
 *
 * Long sessions make `session.history` RPC responses megabytes of JSON; the
 * stock web server ships with compression disabled, so a phone pulls the raw
 * bytes. This module patches `http.ServerResponse.prototype` process-wide
 * (restored on dispose) so every JSON response the host serves is compressed
 * when the client accepts it:
 *
 * - `Accept-Encoding` picks the codec: brotli (quality 5) preferred, gzip
 *   (level 6) fallback.
 * - Only JSON responses of at least {@link MIN_JSON_BYTES} are compressed.
 *   Small JSON and every other content type (HTML, assets, SSE streams,
 *   binary/multipart RPC envelopes) pass through byte-identical.
 * - The header write is deferred until `end()` so the decision is made on the
 *   actual body size and `Content-Length` always matches what is sent. The
 *   host's `/api` bridge writes `writeHead(status, headers)` then streams the
 *   body with backpressure-aware `write()` calls; while deferred, `write()`
 *   buffers and reports success, so the bridge never stalls.
 * - A response that already carries `Content-Encoding` (e.g. the web server's
 *   optional gzip middleware is enabled) is never touched, so nothing is
 *   double-encoded.
 */
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import { ServerResponse } from 'node:http'

/** Only payloads at least this large are worth compressing. */
export const MIN_JSON_BYTES = 4 * 1024
/** Brotli quality: 5 keeps multi-MB history pages cheap on the host CPU. */
const BROTLI_QUALITY = 5
/** Gzip fallback level. */
const GZIP_LEVEL = 6

/** Per-response deferral state; present only while a JSON candidate is buffered. */
const deferred = new WeakMap()

/**
 * Pick a codec from one `Accept-Encoding` header value, honoring q=0 refusals.
 * @param {string|undefined} header - raw header value.
 * @returns {'br'|'gzip'|null} preferred accepted codec, or null for identity only.
 */
export function pickEncoding(header) {
  let br = -1
  let gzip = -1
  for (const part of String(header ?? '').split(',')) {
    const [coding, ...params] = part.trim().toLowerCase().split(';')
    let q = 1
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param)
      if (match) q = Number(match[1])
    }
    if (!(q > 0)) continue
    if (coding === 'br' && q > br) br = q
    if (coding === 'gzip' && q > gzip) gzip = q
  }
  if (br < 0 && gzip < 0) return null
  return br >= gzip ? 'br' : 'gzip'
}

/** @param {unknown} type - a Content-Type header value. @returns {boolean} whether it names JSON. */
function isJson(type) {
  return typeof type === 'string' && /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(type.trim())
}

/** Read a header from a writeHead headers argument (object or flat array). */
function headerValue(headers, name) {
  if (headers == null) return undefined
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name) return headers[i + 1]
    }
    return undefined
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key]
  }
  return undefined
}

/** Set (replacing any casing variant) one header on a writeHead headers object. */
function setHeader(headers, name, value) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key]
  }
  headers[name] = value
}

/** Normalize the writeHead argument tail into a plain mutable headers object. */
function normalizeHeaders(args) {
  const last = args[args.length - 1]
  if (Array.isArray(last)) {
    const object = {}
    for (let i = 0; i + 1 < last.length; i += 2) object[String(last[i])] = last[i + 1]
    args[args.length - 1] = object
    return object
  }
  if (last !== null && typeof last === 'object') return last
  const object = {}
  args.push(object)
  return object
}

/** Whether one response is a compression candidate under the current headers. */
function candidate(res, headers) {
  if (res.headersSent || res.destroyed) return null
  const type = (headers ? headerValue(headers, 'content-type') : undefined) ?? res.getHeader('content-type')
  if (!isJson(type)) return null
  if ((headerValue(headers, 'content-encoding') ?? res.getHeader('content-encoding')) != null) return null
  const cache = String((headers ? headerValue(headers, 'cache-control') : undefined) ?? res.getHeader('cache-control') ?? '')
  if (/no-transform/i.test(cache)) return null
  return pickEncoding(res.req?.headers?.['accept-encoding'])
}

/**
 * Install the prototype patch.
 * @returns {() => void} disposer restoring the original prototype methods.
 */
export function installResponseCompression() {
  const proto = ServerResponse.prototype
  const original = { writeHead: proto.writeHead, write: proto.write, end: proto.end }

  proto.writeHead = function writeHead(status, ...rest) {
    const headers = normalizeHeaders(rest)
    const encoding = deferred.has(this) ? null : candidate(this, headers)
    if (encoding === null) return original.writeHead.call(this, status, ...rest)
    deferred.set(this, { args: [status, ...rest], headers, encoding, chunks: [] })
    this.statusCode = status
    return this
  }

  proto.write = function write(chunk, encoding, callback) {
    let state = deferred.get(this)
    if (state === undefined) {
      // Implicit headers (setHeader + write/end, no writeHead yet): defer here
      // so the last moment before headers flush is ours.
      const picked = candidate(this, null)
      if (picked === null) return original.write.call(this, chunk, encoding, callback)
      state = { args: null, headers: null, encoding: picked, chunks: [] }
      deferred.set(this, state)
    }
    const cb = typeof encoding === 'function' ? encoding : callback
    if (chunk != null) {
      state.chunks.push(typeof chunk === 'string'
        ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
        : Buffer.from(chunk))
    }
    if (typeof cb === 'function') process.nextTick(cb)
    return true
  }

  proto.end = function end(chunk, encoding, callback) {
    let state = deferred.get(this)
    const cb = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : callback
    const tail = chunk != null && typeof chunk !== 'function'
      ? (typeof chunk === 'string'
          ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
          : Buffer.from(chunk))
      : null
    if (state === undefined) {
      // Implicit headers (setHeader + end, no write/writeHead): decide at end.
      const picked = candidate(this, null)
      if (picked === null) return original.end.call(this, chunk, encoding, callback)
      state = { args: null, headers: null, encoding: picked, chunks: [] }
    }
    deferred.delete(this)
    if (tail !== null) state.chunks.push(tail)
    const body = Buffer.concat(state.chunks)
    if (body.length >= MIN_JSON_BYTES && !this.destroyed) {
      const packed = state.encoding === 'br'
        ? brotliCompressSync(body, { params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
          } })
        : gzipSync(body, { level: GZIP_LEVEL })
      this.setHeader('content-encoding', state.encoding)
      this.setHeader('content-length', packed.length)
      if (state.args !== null) {
        // Node keeps the first writeHead's Content-Length internally; the
        // replayed headers object alone would leave the wire length stale.
        setHeader(state.headers, 'content-encoding', state.encoding)
        setHeader(state.headers, 'content-length', String(packed.length))
      }
      const vary = this.getHeader('vary')
      this.setHeader('vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding')
      if (state.args !== null) original.writeHead.apply(this, state.args)
      original.end.call(this, packed, cb)
      return this
    }
    // Below the threshold: replay the original headers untouched, except that
    // a stale Content-Length must reflect the bytes actually buffered.
    if (state.args !== null && headerValue(state.headers, 'content-length') != null) {
      setHeader(state.headers, 'content-length', String(body.length))
    }
    if (state.args !== null) original.writeHead.apply(this, state.args)
    else if (this.getHeader('content-length') != null) this.setHeader('content-length', body.length)
    original.end.call(this, body.length > 0 ? body : undefined, cb)
    return this
  }

  return () => {
    proto.writeHead = original.writeHead
    proto.write = original.write
    proto.end = original.end
  }
}