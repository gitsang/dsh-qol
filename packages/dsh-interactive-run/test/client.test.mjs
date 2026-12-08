/**
 * Browser-half unit tests through a fake module loader: run-store frame
 * semantics, ANSI stripping, auth-link extraction, and the hand-built Remote
 * contribution's shape (strict codecs, parameter order matching the host).
 */
import assert from 'node:assert/strict'
import test from 'node:test'

async function loadClient() {
  const factories = new Map()
  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory }) { factories.set(id, factory) },
    },
  }
  await import('../src/client.js')
  const factory = factories.get('@gitsang/dsh-interactive-run')
  assert.equal(typeof factory, 'function')
  return factory((specifier) => {
    if (specifier === 'react') return { createElement: () => null, useState: () => [], useMemo: (fn) => fn(), useEffect: () => {}, useRef: () => ({ current: null }), useSyncExternalStore: () => ({ runs: new Map(), connected: true }) }
    if (specifier === '@deepseek-ai/dsh-api-gateway/client') return { RemoteStreamCarrierError: class extends Error {} }
    throw new Error(`unexpected require ${specifier}`)
  })
}

const client = await loadClient()
const { createRunStore, plainText, matchActions, contribution } = client.__test

const RUN = {
  id: 'r1', sessionId: 's1', title: 'npm publish', argv: ['npm', 'publish'],
  cwd: '/w', state: 'pending', createdAt: 1, seq: 0, output: '', dropped: 0,
}

test('store applies snapshot, upsert, output, remove', () => {
  const store = createRunStore()
  let notified = 0
  store.subscribe(() => { notified += 1 })
  store.apply({ type: 'snapshot', runs: [RUN] })
  assert.equal(store.getSnapshot().runs.get('r1').state, 'pending')
  store.apply({ type: 'output', sessionId: 's1', id: 'r1', seq: 1, text: 'hello' })
  store.apply({ type: 'output', sessionId: 's1', id: 'r1', seq: 2, text: ' world' })
  assert.equal(store.getSnapshot().runs.get('r1').output, 'hello world')
  // Replayed or out-of-order output is dropped.
  store.apply({ type: 'output', sessionId: 's1', id: 'r1', seq: 1, text: 'DUPE' })
  assert.equal(store.getSnapshot().runs.get('r1').output, 'hello world')
  store.apply({ type: 'upsert', run: { ...RUN, state: 'running', seq: 2, output: 'hello world' } })
  assert.equal(store.getSnapshot().runs.get('r1').state, 'running')
  store.apply({ type: 'remove', sessionId: 's1', id: 'r1' })
  assert.equal(store.getSnapshot().runs.size, 0)
  assert.ok(notified >= 5)
})

test('metadata upsert never rewinds accumulated output', () => {
  const store = createRunStore()
  store.apply({ type: 'snapshot', runs: [RUN] })
  store.apply({ type: 'output', sessionId: 's1', id: 'r1', seq: 5, text: 'live' })
  // A stale metadata frame (seq 0, empty output) must not erase the log.
  store.apply({ type: 'upsert', run: { ...RUN, state: 'running' } })
  const run = store.getSnapshot().runs.get('r1')
  assert.equal(run.output, 'live')
  assert.equal(run.seq, 5)
  assert.equal(run.state, 'running')
})

test('plainText strips ANSI and normalizes CR', () => {
  assert.equal(plainText('\x1b[32mok\x1b[0m\r\ndone\r'), 'ok\ndone\n')
  assert.equal(plainText('\x1b]0;title\x07text'), 'text')
})

test('no rules means no buttons — no built-in heuristic', () => {
  const text = 'visit https://www.npmjs.com/auth/cli/abc-123 to authenticate'
  assert.deepEqual(matchActions(text, undefined), [])
  assert.deepEqual(matchActions(text, []), [])
})

test('caller rules match URLs, dedupe payloads, and keep output order', () => {
  const rules = [{ label: '打开授权链接', match: 'https://www\\.npmjs\\.com/(?:auth/|login\\?|login/)\\S+', type: 'open-url', group: 0 }]
  const text = [
    'visit https://www.npmjs.com/auth/cli/abc-123 to authenticate',
    'docs at https://docs.npmjs.com/about-packages',
    'again https://www.npmjs.com/auth/cli/abc-123',
    'then https://www.npmjs.com/login?next=/login/cli/xyz',
  ].join('\n')
  assert.deepEqual(matchActions(text, rules), [
    { label: '打开授权链接', type: 'open-url', payload: 'https://www.npmjs.com/auth/cli/abc-123' },
    { label: '打开授权链接', type: 'open-url', payload: 'https://www.npmjs.com/login?next=/login/cli/xyz' },
  ])
})

test('open-url refuses non-http payloads; send-input uses capture groups', () => {
  const rules = [
    { label: 'open', match: 'javascript:\\S+', type: 'open-url', group: 0 },
    { label: '回车继续', match: 'Press ENTER()', type: 'send-input', group: 1 },
    { label: '发送码', match: 'code=(\\d{6})', type: 'send-input', group: 1 },
  ]
  const text = 'javascript:alert(1)\nPress ENTER to open\ncode=123456'
  assert.deepEqual(matchActions(text, rules), [
    { label: '回车继续', type: 'send-input', payload: '' },
    { label: '发送码', type: 'send-input', payload: '123456' },
  ])
})

test('invalid regex rules are skipped, and buttons cap at 8', () => {
  const rules = [
    { label: 'bad', match: '([', type: 'send-input', group: 0 },
    { label: 'ok', match: 'x', type: 'send-input', group: 0 },
  ]
  assert.deepEqual(matchActions('xxxxxxxxxx', rules).length, 1) // dedupe: same payload
  const many = [{ label: 'n', match: '\\d+', type: 'send-input', group: 0 }]
  assert.equal(matchActions('1 2 3 4 5 6 7 8 9 10', many).length, 8)
})

test('contribution mirrors host signatures with strict codecs', () => {
  assert.equal(contribution.package, '@gitsang/dsh-interactive-run')
  const byMethod = new Map(contribution.descriptors.map((d) => [d.method, d]))
  assert.deepEqual([...byMethod.keys()].sort(), ['cancel', 'dismiss', 'interrupt', 'resize', 'start', 'watch', 'write'])
  const watch = byMethod.get('watch')
  assert.equal(watch.mode, 'stream')
  assert.deepEqual(watch.cancellation, { parameter: 'signal' })
  assert.deepEqual(byMethod.get('write').parameters.map((p) => p.wire), ['sessionId', 'id', 'data'])
  assert.deepEqual(byMethod.get('resize').parameters.map((p) => p.wire), ['sessionId', 'id', 'cols', 'rows'])
  for (const d of contribution.descriptors) {
    assert.equal(d.namespace, 'interactiveRun')
    assert.equal(d.invocation.kind, 'direct')
    assert.equal(d.result.mode, 'strict')
    assert.equal(typeof d.result.create, 'function')
    for (const p of d.parameters) {
      assert.equal(p.codec.mode, 'strict')
      assert.equal(p.source, 'json')
      assert.equal(typeof p.codec.create, 'function')
    }
  }
  // The identity codec parses through unchanged.
  const codec = byMethod.get('write').parameters[2].codec.create()
  assert.equal(codec.parse('123456\n'), '123456\n')
})

test('client exports apply with the expected inject face', () => {
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual(client.inject, ['remote', 'slots', 'locale'])
})
