/**
 * Host half of @gitsang/dsh-interactive-run.
 *
 * The agent calls `run_interactive_script` with a wrapped command. Nothing
 * spawns yet: the call parks a pending record and blocks. The browser half
 * shows a bottom-right card; only when the user clicks Start does this half
 * spawn the command on a real PTY (`ctx.subprocess.spawnTerminal`). Output
 * streams to the card; input typed in the card goes straight to the PTY —
 * no LLM round-trip, so a 30-second TOTP window or a 5-minute web-auth link
 * is never eaten by model latency. When the process exits (or the user
 * cancels), the tool returns a bounded output summary to the agent.
 *
 * Wire surface: one TypertRemoteService under the `interactiveRun` namespace,
 * marked by hand (no decorators, no codegen). The Gateway's SRC fallback
 * reflects the parameter names below — keep this file unminified, keep plain
 * identifier parameters, and keep `signal` last where present.
 *
 *   watch(signal)            stream: snapshot frame, then run/output/exit frames
 *   start(sessionId, id)     unary: user clicked Start; spawns the PTY
 *   write(sessionId, id, data) unary: card input → PTY stdin
 *   resize(sessionId, id, cols, rows) unary
 *   interrupt(sessionId, id) unary: SIGINT to the foreground process group
 *   cancel(sessionId, id)    unary: refuse a pending run / terminate a live one
 *   dismiss(sessionId, id)   unary: hide a settled card
 *
 * `sessionId` is the registered session lookup wire field, so the Gateway
 * resolves session resources and non-owner peers are refused by policy.
 */
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

export const name = 'interactive-run'
export const inject = ['tools', 'subprocess', 'sessions', 'workingDirectory']

/** Same wire namespace the browser half mounts. */
export const NAMESPACE = 'interactiveRun'

/** How long a parked call waits for the user to press Start. */
const START_TIMEOUT_MS = 30 * 60 * 1000
/** Overall cap for one started run before it is terminated. */
const RUN_TIMEOUT_MS = 60 * 60 * 1000
/** Settled records stay replayable for late/reconnecting cards this long. */
const SETTLED_TTL_MS = 10 * 60 * 1000
/** Bound on retained output per run (bytes of decoded text, roughly). */
const MAX_OUTPUT_CHARS = 256 * 1024
/** Tail of the output returned to the model. */
const RESULT_TAIL_CHARS = 8 * 1024
/** Longest single input write accepted from the browser. */
const MAX_INPUT_CHARS = 16 * 1024
/** Concurrent parked+running records admitted per session. */
const MAX_ACTIVE_PER_SESSION = 4
/** PTY geometry before the card reports its own. */
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30
/** TERM-to-KILL cleanup grace handed to the subprocess provider. */
const TERMINATE_GRACE_MS = 1000

const TOOL_DESCRIPTION =
  'Hand an interactive command to the user instead of running it yourself. ' +
  'Use this for commands that need a human in the loop while they run: npm publish OTP / web-auth, ' +
  'sudo or ssh password prompts, gh auth login, confirmation prompts. ' +
  'The GUI shows the user a card with the exact argv; the command starts ONLY when the user clicks Start, ' +
  'and any input the command asks for is typed by the user directly into the terminal card — ' +
  'it never passes through you, so time-limited codes cannot expire from model latency. ' +
  'This call blocks until the command finishes and returns its exit code and an output tail. ' +
  'Do not ask the user for OTPs or secrets in chat; wrap the whole command here instead. ' +
  'When the command prints authorization URLs or press-to-continue prompts, declare `actions` so the card ' +
  'offers one-click buttons (open-url / send-input) matched by your own regexes — the plugin has no built-in patterns. ' +
  'The command runs with the user\'s own permissions outside the agent sandbox, so keep argv minimal and honest.'

/** Hand-written Remote marker, equivalent to what @Remote would install. */
const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * Mark prototype methods as Remote exports without decorator syntax.
 * @param {Function} ctor - service class whose prototype carries the methods.
 * @param {Array<{method: string, mode?: 'stream'}>} methods - exported methods.
 */
function markRemote(ctor, methods) {
  Object.defineProperty(ctor.prototype, REMOTE_METHODS_KEY, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze(methods.map(({ method, mode }) => Object.freeze({
        method,
        ...(mode === undefined ? {} : { mode }),
        invocation: Object.freeze({ kind: 'direct' }),
      }))),
    }),
  })
}

/**
 * Append to a bounded text buffer, keeping the newest characters.
 * @param {{text: string, dropped: number}} buffer - mutable accumulator.
 * @param {string} chunk - decoded output to append.
 */
export function appendBounded(buffer, chunk) {
  buffer.text += chunk
  if (buffer.text.length > MAX_OUTPUT_CHARS) {
    const cut = buffer.text.length - MAX_OUTPUT_CHARS
    buffer.dropped += cut
    buffer.text = buffer.text.slice(cut)
  }
}

/**
 * The model-facing tail of one run's output.
 * @param {{text: string, dropped: number}} buffer - retained output.
 * @returns {string} bounded tail with a truncation marker when cut.
 */
export function outputTail(buffer) {
  const tail = buffer.text.length > RESULT_TAIL_CHARS
    ? buffer.text.slice(buffer.text.length - RESULT_TAIL_CHARS)
    : buffer.text
  return buffer.dropped > 0 || buffer.text.length > RESULT_TAIL_CHARS
    ? `[output truncated]\n${tail}`
    : tail
}

/** Longest accepted action match pattern. */
const MAX_PATTERN_LENGTH = 500
/** Most action rules admitted per run. */
const MAX_ACTIONS = 8

/**
 * Validate and normalize caller-declared output actions.
 *
 * Each action watches the output for `match` (a regular-expression source,
 * matched against ANSI-stripped text). When it matches, the card shows a
 * button labelled `label`; clicking performs `type`:
 *
 *   open-url   open the matched text (or capture group `group`, default 0)
 *              as a URL in a new tab; only http(s) URLs are opened.
 *   send-input write the matched text (or capture group `group`) plus a
 *              newline to the PTY, as if typed into the input box.
 *
 * The plugin ships NO built-in patterns: the caller, who knows the command,
 * declares what its output means.
 * @param {unknown} actions - model-supplied action array.
 * @returns {Array<{label: string, match: string, type: string, group: number}>} normalized rules.
 */
export function normalizeActions(actions) {
  if (actions === undefined) return []
  if (!Array.isArray(actions) || actions.length > MAX_ACTIONS) {
    throw new Error(`actions must be an array of at most ${MAX_ACTIONS} rules`)
  }
  return actions.map((action, index) => {
    if (action === null || typeof action !== 'object') throw new Error(`actions[${index}] must be an object`)
    const { label, match, type, group } = action
    if (typeof label !== 'string' || label.length === 0 || label.length > 60) {
      throw new Error(`actions[${index}].label must be a 1..60 character button label`)
    }
    if (typeof match !== 'string' || match.length === 0 || match.length > MAX_PATTERN_LENGTH) {
      throw new Error(`actions[${index}].match must be a 1..${MAX_PATTERN_LENGTH} character regex source`)
    }
    try {
      new RegExp(match, 'g')
    } catch (cause) {
      throw new Error(`actions[${index}].match is not a valid regex: ${cause.message}`)
    }
    if (type !== 'open-url' && type !== 'send-input') {
      throw new Error(`actions[${index}].type must be "open-url" or "send-input"`)
    }
    const capture = group ?? 0
    if (!Number.isInteger(capture) || capture < 0 || capture > 9) {
      throw new Error(`actions[${index}].group must be an integer 0..9`)
    }
    return { label, match, type, group: capture }
  })
}

/** One parked or live interactive run. */
class RunRecord {
  constructor({ id, sessionId, argv, cwd, title, actions }) {
    this.id = id
    this.sessionId = sessionId
    this.argv = argv
    this.cwd = cwd
    this.title = title
    this.actions = actions ?? []
    /** pending → running → exited | cancelled | failed | timed-out */
    this.state = 'pending'
    this.createdAt = Date.now()
    this.startedAt = undefined
    this.settledAt = undefined
    this.exitCode = undefined
    this.error = undefined
    this.output = { text: '', dropped: 0 }
    /** Monotonic output sequence; frames carry [seq, text]. */
    this.seq = 0
    this.handle = undefined
    this.startResolve = undefined
    this.doneResolve = undefined
    this.dismissed = false
  }

  /** Wire snapshot for a (re)connecting card. */
  snapshot() {
    return {
      id: this.id,
      sessionId: this.sessionId,
      title: this.title,
      argv: this.argv,
      cwd: this.cwd,
      actions: this.actions,
      state: this.state,
      createdAt: this.createdAt,
      ...(this.startedAt === undefined ? {} : { startedAt: this.startedAt }),
      ...(this.settledAt === undefined ? {} : { settledAt: this.settledAt }),
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }),
      ...(this.error === undefined ? {} : { error: this.error }),
      seq: this.seq,
      output: this.output.text,
      dropped: this.output.dropped,
    }
  }
}

/** Bounded queue with an abort-aware async iterator, for watch streams. */
class FrameQueue {
  constructor() {
    this.items = []
    this.notify = undefined
    this.closed = false
  }

  push(item) {
    if (this.closed) return
    this.items.push(item)
    this.notify?.()
  }

  close() {
    this.closed = true
    this.notify?.()
  }

  async *iterate(signal) {
    try {
      while (!signal.aborted) {
        while (this.items.length > 0) yield this.items.shift()
        if (this.closed) return
        await new Promise((resolve) => {
          const done = () => {
            signal.removeEventListener('abort', done)
            if (this.notify === done) this.notify = undefined
            resolve()
          }
          this.notify = done
          if (signal.aborted) { done(); return }
          signal.addEventListener('abort', done, { once: true })
        })
      }
    } finally {
      this.closed = true
    }
  }
}

/**
 * The interactiveRun host service: run registry + Remote surface.
 */
class InteractiveRunService extends TypertRemoteService {
  /** sessionId → Map<id, RunRecord> */
  runs = new Map()
  /** Live watch streams; each gets every frame (client filters by session). */
  watchers = new Set()
  lifetime = new AbortController()

  constructor(ctx) {
    super(ctx, NAMESPACE)
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('interactive-run disposed'))
      for (const queue of this.watchers) queue.close()
      const settles = []
      for (const byId of this.runs.values()) {
        for (const run of byId.values()) {
          run.startResolve?.({ action: 'cancel', reason: 'plugin unloaded' })
          if (run.handle !== undefined) settles.push(run.handle.terminate().catch(() => {}))
          run.doneResolve?.()
        }
      }
      await Promise.all(settles)
      this.runs.clear()
    }, 'interactive-run.processes')
  }

  // ── registry ────────────────────────────────────────────────────────────

  /**
   * Park one run and broadcast it.
   * @param {{sessionId: string, argv: string[], cwd: string, title: string}} spec
   * @returns {RunRecord} the parked record.
   */
  park(spec) {
    let byId = this.runs.get(spec.sessionId)
    if (byId === undefined) {
      byId = new Map()
      this.runs.set(spec.sessionId, byId)
    }
    const active = [...byId.values()].filter((run) => run.state === 'pending' || run.state === 'running')
    if (active.length >= MAX_ACTIVE_PER_SESSION) {
      throw new Error(`too many active interactive runs in this session (max ${MAX_ACTIVE_PER_SESSION})`)
    }
    const run = new RunRecord({ id: randomUUID(), ...spec })
    byId.set(run.id, run)
    this.broadcast({ type: 'upsert', run: run.snapshot() })
    this.sweep()
    return run
  }

  /**
   * Resolve one run owned by the exact session.
   * @param {string} sessionId - wire session identity.
   * @param {string} id - run identity.
   * @returns {RunRecord}
   */
  require(sessionId, id) {
    const run = this.runs.get(sessionId)?.get(id)
    if (run === undefined || run.sessionId !== sessionId) {
      throw new RemoteError('interactive-run/not-found', 'No such interactive run', { id })
    }
    return run
  }

  /** Publish one frame to every live watcher. */
  broadcast(frame) {
    for (const queue of this.watchers) queue.push(frame)
  }

  /** Publish a run's changed metadata. */
  publish(run) {
    this.broadcast({ type: 'upsert', run: run.snapshot() })
  }

  /** Drop dismissed and expired settled records. */
  sweep() {
    const now = Date.now()
    for (const [sessionId, byId] of this.runs) {
      for (const [id, run] of byId) {
        const expired = run.settledAt !== undefined && now - run.settledAt > SETTLED_TTL_MS
        if (run.dismissed || expired) {
          byId.delete(id)
          this.broadcast({ type: 'remove', sessionId, id })
        }
      }
      if (byId.size === 0) this.runs.delete(sessionId)
    }
  }

  /** Settle one run exactly once and wake the parked tool call. */
  settle(run, state, { exitCode, error } = {}) {
    if (run.settledAt !== undefined) return
    run.state = state
    run.exitCode = exitCode
    run.error = error
    run.settledAt = Date.now()
    this.publish(run)
    run.doneResolve?.()
  }

  // ── Remote surface (SRC: plain identifier params, signal last) ─────────

  /**
   * One long-lived stream per browser: opening snapshot, then live frames.
   * @param {AbortSignal} signal - stream cancellation.
   */
  async *watch(signal) {
    const queue = new FrameQueue()
    this.watchers.add(queue)
    const runs = []
    for (const byId of this.runs.values()) {
      for (const run of byId.values()) if (!run.dismissed) runs.push(run.snapshot())
    }
    queue.push({ type: 'snapshot', runs })
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    try {
      yield* queue.iterate(combined)
    } finally {
      this.watchers.delete(queue)
      queue.close()
    }
  }

  /**
   * The user pressed Start: spawn the PTY now.
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   */
  async start(sessionId, id) {
    const run = this.require(sessionId, id)
    if (run.state !== 'pending') {
      throw new RemoteError('interactive-run/not-pending', `Run is ${run.state}`, { id, state: run.state })
    }
    run.startedAt = Date.now()
    run.state = 'running'
    this.publish(run)
    // Wake the tool body, which owns spawning so its signal governs the run.
    run.startResolve?.({ action: 'start' })
    return { ok: true }
  }

  /**
   * Card input → PTY stdin. Never touches the model.
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   * @param {string} data - raw text; the card appends its own newline.
   */
  async write(sessionId, id, data) {
    const run = this.require(sessionId, id)
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_INPUT_CHARS) {
      throw new RemoteError('interactive-run/input-invalid', 'Input must be 1..16384 characters', {})
    }
    if (run.state !== 'running' || run.handle === undefined) {
      throw new RemoteError('interactive-run/not-running', `Run is ${run.state}`, { id, state: run.state })
    }
    await run.handle.write(data)
    return { ok: true }
  }

  /**
   * Resize the PTY to the card's viewport.
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   * @param {number} cols - positive column count.
   * @param {number} rows - positive row count.
   */
  async resize(sessionId, id, cols, rows) {
    const run = this.require(sessionId, id)
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 200) {
      throw new RemoteError('interactive-run/geometry-invalid', 'cols 2..500, rows 2..200', {})
    }
    if (run.handle !== undefined && run.state === 'running') await run.handle.resize(cols, rows)
    return { ok: true }
  }

  /**
   * SIGINT to the foreground process group (the card's Ctrl-C).
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   */
  async interrupt(sessionId, id) {
    const run = this.require(sessionId, id)
    if (run.state !== 'running' || run.handle === undefined) {
      throw new RemoteError('interactive-run/not-running', `Run is ${run.state}`, { id, state: run.state })
    }
    await run.handle.signalForeground('SIGINT')
    return { ok: true }
  }

  /**
   * Refuse a pending run, or terminate a running one.
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   */
  async cancel(sessionId, id) {
    const run = this.require(sessionId, id)
    if (run.settledAt !== undefined) return { ok: true }
    if (run.state === 'pending') {
      run.startResolve?.({ action: 'cancel', reason: 'cancelled by user' })
      this.settle(run, 'cancelled', { error: 'cancelled by user before start' })
      return { ok: true }
    }
    this.settle(run, 'cancelled', { error: 'terminated by user' })
    await run.handle?.terminate().catch(() => {})
    return { ok: true }
  }

  /**
   * Hide one settled card everywhere.
   * @param {string} sessionId - owning session.
   * @param {string} id - run identity.
   */
  async dismiss(sessionId, id) {
    const run = this.require(sessionId, id)
    if (run.settledAt === undefined) {
      throw new RemoteError('interactive-run/not-settled', 'Cancel the run before dismissing it', { id })
    }
    run.dismissed = true
    this.sweep()
    return { ok: true }
  }
}

markRemote(InteractiveRunService, [
  { method: 'watch', mode: 'stream' },
  { method: 'start' },
  { method: 'write' },
  { method: 'resize' },
  { method: 'interrupt' },
  { method: 'cancel' },
  { method: 'dismiss' },
])

/**
 * Spawn and drive one started run until it exits or is cancelled.
 * @param {object} ctx - host context (subprocess provider).
 * @param {InteractiveRunService} service - run registry.
 * @param {RunRecord} run - the started record.
 * @param {AbortSignal} signal - tool-call cancellation.
 */
async function driveRun(ctx, service, run, signal) {
  const lifetime = AbortSignal.any([signal, service.lifetime.signal])
  let handle
  try {
    handle = await ctx.subprocess.spawnTerminal({
      argv: run.argv,
      cwd: run.cwd,
      rows: DEFAULT_ROWS,
      cols: DEFAULT_COLS,
      terminalType: 'xterm-256color',
      graceMs: TERMINATE_GRACE_MS,
      signal: lifetime,
    })
  } catch (error) {
    service.settle(run, 'failed', { error: `spawn failed: ${error instanceof Error ? error.message : String(error)}` })
    return
  }
  run.handle = handle
  service.publish(run)

  const decoder = new StringDecoder('utf8')
  const pump = (async () => {
    for await (const chunk of handle.output) {
      const text = decoder.write(chunk)
      if (text.length === 0) continue
      appendBounded(run.output, text)
      run.seq += 1
      service.broadcast({ type: 'output', sessionId: run.sessionId, id: run.id, seq: run.seq, text })
    }
    const rest = decoder.end()
    if (rest.length > 0) {
      appendBounded(run.output, rest)
      run.seq += 1
      service.broadcast({ type: 'output', sessionId: run.sessionId, id: run.id, seq: run.seq, text: rest })
    }
  })().catch(() => {})

  const onAbort = () => {
    if (run.settledAt === undefined) service.settle(run, 'cancelled', { error: 'agent call aborted' })
    handle.terminate().catch(() => {})
  }
  if (lifetime.aborted) onAbort()
  else lifetime.addEventListener('abort', onAbort, { once: true })

  const timer = setTimeout(() => {
    if (run.settledAt === undefined) {
      service.settle(run, 'timed-out', { error: `run exceeded ${RUN_TIMEOUT_MS}ms` })
      handle.terminate().catch(() => {})
    }
  }, RUN_TIMEOUT_MS)

  try {
    const outcome = await handle.done.catch((error) => ({ error }))
    await pump
    if (run.settledAt === undefined) {
      if (outcome !== null && typeof outcome === 'object' && 'error' in outcome) {
        service.settle(run, 'failed', { error: String(outcome.error?.message ?? outcome.error) })
      } else {
        const code = typeof outcome?.exitCode === 'number' ? outcome.exitCode
          : typeof outcome?.code === 'number' ? outcome.code
          : undefined
        service.settle(run, 'exited', {
          ...(code === undefined ? {} : { exitCode: code }),
          ...(outcome?.signal === undefined || outcome.signal === null ? {} : { error: `signal ${outcome.signal}` }),
        })
      }
    }
  } finally {
    clearTimeout(timer)
    lifetime.removeEventListener('abort', onAbort)
    run.handle = undefined
    await handle.terminate().catch(() => {})
  }
}

/**
 * Wait for the user's Start/Cancel decision on a parked run.
 * @param {RunRecord} run - parked record.
 * @param {AbortSignal} signal - tool-call cancellation.
 * @returns {Promise<{action: string, reason?: string}>} decision.
 */
function awaitStart(run, signal) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (decision) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      run.startResolve = undefined
      resolve(decision)
    }
    const onAbort = () => finish({ action: 'cancel', reason: 'agent call aborted' })
    const timer = setTimeout(() => finish({ action: 'timeout' }), START_TIMEOUT_MS)
    run.startResolve = finish
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function apply(ctx) {
  const service = new InteractiveRunService(ctx)

  ctx.tools.register(defineTool({
    name: 'run_interactive_script',
    description: TOOL_DESCRIPTION,
    parameters: {
      argv: {
        type: 'array',
        required: true,
        description: 'Executable and arguments, e.g. ["npm","publish","--access","public"]. argv[0] is the program; no shell interpolation. For shell pipelines wrap explicitly: ["bash","-lc","…"].',
        items: { type: 'string' },
      },
      title: {
        type: 'string',
        description: 'Short user-facing card title, e.g. "发布 npm 包（需要 OTP）". Defaults to argv joined.',
      },
      cwd: {
        type: 'string',
        description: 'Absolute working directory. Defaults to the session working directory.',
      },
      actions: {
        type: 'array',
        description: 'Optional output-triggered buttons for the card (max 8). You know the command; declare what its output means. Each rule watches the accumulated output for `match` (regex source, ANSI stripped) and shows a button labelled `label` on every match. Example for npm web-auth: {label:"打开授权链接", match:"https://www\\\\.npmjs\\\\.com/(?:auth|login)/\\\\S+", type:"open-url"}. For a "Press ENTER to open" prompt, send just Enter with an empty capture: {label:"回车继续", match:"Press ENTER()", group:1, type:"send-input"}. Without a group, send-input writes the whole matched text plus a newline.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: 'Button text shown to the user, e.g. "打开授权链接".' },
            match: { type: 'string', required: true, description: 'Regex source matched against the accumulated output (global, ANSI stripped). The matched text (or capture `group`) is the payload.' },
            type: { type: 'string', required: true, enum: ['open-url', 'send-input'], description: 'open-url: open the payload as an http(s) URL in a new tab. send-input: write payload + newline to the PTY stdin.' },
            group: { type: 'number', description: 'Capture group index whose text is the payload; 0 (default) = whole match. An empty capture sends just a newline for send-input.' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          exitCode: { type: 'number' },
          output: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `interactive run ${value.status}${value.exitCode === undefined ? '' : ` (exit ${value.exitCode})`}\n${value.output}`,
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('run_interactive_script requires an agent-scoped call')
      if (!Array.isArray(args.argv) || args.argv.length === 0 || args.argv.some((part) => typeof part !== 'string' || part.length === 0)) {
        throw new Error('argv must be a non-empty array of non-empty strings')
      }
      // Agent.id IS the SessionId (dsh-agent/types: session-backed identity).
      const sessionId = agent.id
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) throw new Error(`session ${sessionId} is not live`)
      const cwd = args.cwd ?? ctx.workingDirectory.get(session)
      const run = service.park({
        sessionId,
        argv: [...args.argv],
        cwd,
        title: args.title ?? args.argv.join(' '),
        actions: normalizeActions(args.actions),
      })

      const decision = await awaitStart(run, exec.signal)
      if (decision.action === 'timeout') {
        service.settle(run, 'timed-out', { error: 'user did not start the run within 30 minutes' })
        return {
          status: 'timed-out',
          output: outputTail(run.output),
          note: 'The user never pressed Start. The card may still be visible; ask the user how to proceed instead of silently retrying.',
        }
      }
      if (decision.action === 'cancel') {
        service.settle(run, 'cancelled', { error: decision.reason ?? 'cancelled by user' })
        return {
          status: 'cancelled',
          output: outputTail(run.output),
          note: decision.reason ?? 'cancelled by user',
        }
      }

      await driveRun(ctx, service, run, exec.signal)
      return {
        status: run.state,
        ...(run.exitCode === undefined ? {} : { exitCode: run.exitCode }),
        output: outputTail(run.output),
        ...(run.error === undefined ? {} : { note: run.error }),
      }
    },
  }))

  const systemPrompt = ctx.get('systemPrompt')
  systemPrompt?.section({
    name: 'tool:interactive-run',
    order: 1750,
    text: 'When a command needs human interaction while it runs (npm publish OTP or web-auth, sudo/ssh passwords, login flows, confirmations), call run_interactive_script with the exact argv instead of running it in bash or asking the user to paste secrets into chat. The user starts it from a GUI card when present and types any prompted input directly into that card, so time-limited codes never expire from your latency. Never request OTPs, passwords, or authorization links through chat when this tool is available.',
  })
}

export const __test = { RunRecord, FrameQueue, markRemote, InteractiveRunService, awaitStart, START_TIMEOUT_MS }
