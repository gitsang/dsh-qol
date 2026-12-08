/**
 * Host-half unit tests: bounded output, frame queue, run registry semantics,
 * Remote marker shape, and the start-decision wait. No PTY is spawned here;
 * driveRun is exercised against a fake subprocess provider.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  appendBounded,
  outputTail,
  normalizeActions,
  __test,
} from '../src/index.js'

const { RunRecord, FrameQueue, InteractiveRunService, awaitStart } = __test

test('normalizeActions defaults, validates, and normalizes rules', () => {
  assert.deepEqual(normalizeActions(undefined), [])
  const rules = normalizeActions([
    { label: '打开授权链接', match: 'https://\\S+', type: 'open-url' },
    { label: '继续', match: 'Press ENTER()', type: 'send-input', group: 1 },
  ])
  assert.deepEqual(rules, [
    { label: '打开授权链接', match: 'https://\\S+', type: 'open-url', group: 0 },
    { label: '继续', match: 'Press ENTER()', type: 'send-input', group: 1 },
  ])
})

test('normalizeActions rejects malformed rules', () => {
  assert.throws(() => normalizeActions('nope'), /array/)
  assert.throws(() => normalizeActions(Array(9).fill({ label: 'x', match: 'x', type: 'send-input' })), /at most 8/)
  assert.throws(() => normalizeActions([{ label: '', match: 'x', type: 'send-input' }]), /label/)
  assert.throws(() => normalizeActions([{ label: 'x', match: '([', type: 'send-input' }]), /valid regex/)
  assert.throws(() => normalizeActions([{ label: 'x', match: 'x', type: 'exec' }]), /open-url/)
  assert.throws(() => normalizeActions([{ label: 'x', match: 'x', type: 'send-input', group: 10 }]), /0\.\.9/)
  assert.throws(() => normalizeActions([{ label: 'x', match: 'x'.repeat(501), type: 'send-input' }]), /regex source/)
})

test('parked run snapshots carry the declared actions', () => {
  const service = Object.create(InteractiveRunService.prototype)
  service.runs = new Map()
  service.watchers = new Set()
  service.lifetime = new AbortController()
  service.broadcast = () => {}
  const actions = normalizeActions([{ label: 'go', match: 'https://\\S+', type: 'open-url' }])
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '', actions })
  assert.deepEqual(run.snapshot().actions, actions)
})

test('appendBounded keeps the newest characters and counts drops', () => {
  const buffer = { text: '', dropped: 0 }
  appendBounded(buffer, 'a'.repeat(300 * 1024))
  assert.equal(buffer.text.length, 256 * 1024)
  assert.equal(buffer.dropped, 44 * 1024)
  appendBounded(buffer, 'tail')
  assert.ok(buffer.text.endsWith('tail'))
  assert.equal(buffer.text.length, 256 * 1024)
})

test('outputTail marks truncation and bounds the model-facing text', () => {
  const clean = { text: 'hello', dropped: 0 }
  assert.equal(outputTail(clean), 'hello')
  const cut = { text: 'b'.repeat(9 * 1024), dropped: 0 }
  const tail = outputTail(cut)
  assert.ok(tail.startsWith('[output truncated]'))
  assert.ok(tail.length <= 8 * 1024 + 32)
  const dropped = { text: 'x', dropped: 5 }
  assert.ok(outputTail(dropped).startsWith('[output truncated]'))
})

test('FrameQueue delivers pushed frames and closes on abort', async () => {
  const queue = new FrameQueue()
  const controller = new AbortController()
  queue.push({ n: 1 })
  queue.push({ n: 2 })
  const seen = []
  const reader = (async () => {
    for await (const frame of queue.iterate(controller.signal)) {
      seen.push(frame.n)
      if (seen.length === 3) controller.abort()
    }
  })()
  await new Promise((resolve) => setTimeout(resolve, 10))
  queue.push({ n: 3 })
  await reader
  assert.deepEqual(seen, [1, 2, 3])
})

/** Minimal cordis-like context for the service constructor. */
function fakeCtx() {
  const effects = []
  return {
    effect(fn) { effects.push(fn); return () => {} },
    get() { return undefined },
    root: { reflect: { props: {} }, accessor() {} },
    reflect: { store: {} },
    effects,
  }
}

function makeService() {
  // TypertRemoteService needs a real cordis Context; construct via prototype
  // bypass to unit-test registry semantics without a runtime.
  const service = Object.create(InteractiveRunService.prototype)
  service.runs = new Map()
  service.watchers = new Set()
  service.lifetime = new AbortController()
  return service
}

test('park broadcasts an upsert and enforces the per-session cap', () => {
  const service = makeService()
  const frames = []
  service.broadcast = (frame) => frames.push(frame)
  const spec = { sessionId: 's1', argv: ['echo', 'hi'], cwd: '/tmp', title: 'echo' }
  const run = service.park(spec)
  assert.equal(run.state, 'pending')
  assert.equal(frames[0].type, 'upsert')
  for (let i = 0; i < 3; i += 1) service.park(spec)
  assert.throws(() => service.park(spec), /too many active/)
})

test('require fences runs to their exact session', () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  assert.equal(service.require('s1', run.id), run)
  assert.throws(() => service.require('s2', run.id), /No such interactive run/)
})

test('settle is idempotent and publishes once', () => {
  const service = makeService()
  const frames = []
  service.broadcast = (frame) => frames.push(frame)
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  service.settle(run, 'exited', { exitCode: 0 })
  service.settle(run, 'cancelled', { error: 'late' })
  assert.equal(run.state, 'exited')
  assert.equal(run.exitCode, 0)
  assert.equal(frames.filter((f) => f.type === 'upsert' && f.run.settledAt !== undefined).length, 1)
})

test('cancel settles a pending run and wakes the parked decision', async () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  const decision = awaitStart(run, new AbortController().signal)
  await service.cancel('s1', run.id)
  const value = await decision
  assert.equal(value.action, 'cancel')
  assert.equal(run.state, 'cancelled')
})

test('awaitStart resolves start and honours abort', async () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  const decision = awaitStart(run, new AbortController().signal)
  await service.start('s1', run.id)
  assert.equal((await decision).action, 'start')
  assert.equal(run.state, 'running')

  const run2 = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  const controller = new AbortController()
  const decision2 = awaitStart(run2, controller.signal)
  controller.abort()
  assert.equal((await decision2).action, 'cancel')
})

test('awaitStart has no deadline: a parked run outlives any wait budget', async () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  const controller = new AbortController()
  let resolved = false
  const decision = awaitStart(run, controller.signal).then((value) => { resolved = true; return value })
  // No timer may fire on its own: the promise stays pending with no clock.
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(resolved, false)
  assert.equal(run.state, 'pending')
  await service.start('s1', run.id)
  assert.equal((await decision).action, 'start')
})

test('dismiss refuses live runs and sweeps settled ones', async () => {
  const service = makeService()
  const frames = []
  service.broadcast = (frame) => frames.push(frame)
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  await assert.rejects(() => service.dismiss('s1', run.id), /Cancel the run before dismissing/)
  service.settle(run, 'exited', { exitCode: 0 })
  await service.dismiss('s1', run.id)
  assert.ok(frames.some((f) => f.type === 'remove' && f.id === run.id))
  assert.equal(service.runs.size, 0)
})

test('write validates size and run state', async () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  await assert.rejects(() => service.write('s1', run.id, ''), /1\.\.16384/)
  await assert.rejects(() => service.write('s1', run.id, 'x'.repeat(20000)), /1\.\.16384/)
  await assert.rejects(() => service.write('s1', run.id, 'hello\n'), /pending/)
  run.state = 'running'
  const written = []
  run.handle = { write: async (data) => { written.push(data) } }
  await service.write('s1', run.id, '123456\n')
  assert.deepEqual(written, ['123456\n'])
})

test('watch opens with a snapshot of live runs', async () => {
  const service = makeService()
  service.broadcast = () => {}
  const run = service.park({ sessionId: 's1', argv: ['true'], cwd: '/tmp', title: '' })
  const controller = new AbortController()
  const iterator = service.watch(controller.signal)[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.value.type, 'snapshot')
  assert.equal(first.value.runs[0].id, run.id)
  controller.abort()
  await iterator.return?.()
})

test('Remote markers cover the whole surface with signal-last watch', async () => {
  const { remoteMethods } = await import('@deepseek-ai/dsh-typert-protocol')
  const markers = remoteMethods(Object.create(InteractiveRunService.prototype))
  const byMethod = new Map(markers.map((m) => [m.method, m]))
  assert.deepEqual([...byMethod.keys()].sort(), ['cancel', 'dismiss', 'interrupt', 'resize', 'start', 'watch', 'write'])
  assert.equal(byMethod.get('watch').mode, 'stream')
  assert.equal(byMethod.get('start').mode, undefined)
  // SRC reflects parameter names; watch must end with signal.
  const source = InteractiveRunService.prototype.watch.toString()
  const params = source.slice(source.indexOf('(') + 1, source.indexOf(')')).trim()
  assert.equal(params, 'signal')
})
