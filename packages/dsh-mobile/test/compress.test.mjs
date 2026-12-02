import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { test } from 'node:test'
import { installResponseCompression, pickEncoding, MIN_JSON_BYTES } from '../src/compress.js'

test('pickEncoding honors preference and q=0', () => {
  assert.equal(pickEncoding('gzip, deflate, br'), 'br')
  assert.equal(pickEncoding('gzip'), 'gzip')
  assert.equal(pickEncoding('br;q=0, gzip'), 'gzip')
  assert.equal(pickEncoding('gzip;q=0.5, br;q=0.8'), 'br')
  assert.equal(pickEncoding('gzip;q=0.9, br;q=0.2'), 'gzip')
  assert.equal(pickEncoding('identity'), null)
  assert.equal(pickEncoding(undefined), null)
  assert.equal(pickEncoding(''), null)
})

/** Raw request that does NOT auto-decompress, so wire bytes stay inspectable. */
function rawGet(port, acceptEncoding) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ port, host: '127.0.0.1', path: '/', headers: { 'accept-encoding': acceptEncoding } }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks), status: res.statusCode }))
      })
      req.on('error', reject)
      req.end()
    })
  })
}

async function withServer(handler, run) {
  const dispose = installResponseCompression()
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(server.address().port)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    dispose()
  }
}

const bigJson = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, text: 'session history payload '.repeat(4) })) })

test('large JSON is brotli-compressed with correct length and round-trips', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(bigJson)) })
    res.write(bigJson.slice(0, 1000))
    res.end(bigJson.slice(1000))
  }, async (port) => {
    const raw = await rawGet(port, 'gzip, br')
    assert.equal(raw.status, 200)
    assert.equal(raw.headers['content-encoding'], 'br')
    assert.equal(Number(raw.headers['content-length']), raw.body.length)
    assert.ok(raw.body.length < bigJson.length / 4)
    assert.equal(brotliDecompressSync(raw.body).toString(), bigJson)
    assert.match(raw.headers.vary, /accept-encoding/i)
    // fetch transparently decodes:
    const decoded = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text())
    assert.equal(decoded, bigJson)
  })
})

test('gzip fallback when brotli is not accepted', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(bigJson)
  }, async (port) => {
    const raw = await rawGet(port, 'gzip')
    assert.equal(raw.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(raw.body).toString(), bigJson)
  })
})

test('small JSON passes through uncompressed', async () => {
  const small = JSON.stringify({ ok: true })
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(small.length) })
    res.end(small)
  }, async (port) => {
    const raw = await rawGet(port, 'br, gzip')
    assert.equal(raw.headers['content-encoding'], undefined)
    assert.equal(raw.body.toString(), small)
    assert.equal(Number(raw.headers['content-length']), small.length)
  })
})

test('non-JSON content types are never touched', async () => {
  const body = 'x'.repeat(MIN_JSON_BYTES * 4)
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(body.slice(0, 10))
    res.end(body.slice(10))
  }, async (port) => {
    const raw = await rawGet(port, 'br, gzip')
    assert.equal(raw.headers['content-encoding'], undefined)
    assert.equal(raw.body.toString(), body)
  })
})

test('identity-only client gets plain bytes', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(bigJson)
  }, async (port) => {
    const raw = await rawGet(port, 'identity')
    assert.equal(raw.headers['content-encoding'], undefined)
    assert.equal(raw.body.toString(), bigJson)
  })
})

test('already-encoded responses are not double-compressed', async () => {
  const { gzipSync } = await import('node:zlib')
  const pre = gzipSync(bigJson)
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    res.end(pre)
  }, async (port) => {
    const raw = await rawGet(port, 'br, gzip')
    assert.equal(raw.headers['content-encoding'], 'gzip')
    assert.deepEqual(raw.body, pre)
  })
})

test('no-transform responses are left alone', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-transform' })
    res.end(bigJson)
  }, async (port) => {
    const raw = await rawGet(port, 'br')
    assert.equal(raw.headers['content-encoding'], undefined)
    assert.equal(raw.body.toString(), bigJson)
  })
})

test('writeHead(status) with setHeader still compresses; disposer restores prototype', async () => {
  const { ServerResponse } = await import('node:http')
  const before = ServerResponse.prototype.end
  await withServer((req, res) => {
    res.statusCode = 201
    res.setHeader('content-type', 'application/json')
    res.end(bigJson)
  }, async (port) => {
    const raw = await rawGet(port, 'br')
    assert.equal(raw.status, 201)
    assert.equal(raw.headers['content-encoding'], 'br')
    assert.equal(brotliDecompressSync(raw.body).toString(), bigJson)
  })
  assert.equal(ServerResponse.prototype.end, before)
})

test('write callbacks fire and empty end works while deferred', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    let called = false
    res.write('', () => { called = true })
    res.end(() => { if (!called) throw new Error('write callback did not fire') })
  }, async (port) => {
    const raw = await rawGet(port, 'br')
    assert.equal(raw.status, 200)
    assert.equal(raw.body.length, 0)
  })
})