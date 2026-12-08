/**
 * Browser half of @gitsang/dsh-interactive-run.
 *
 * Mounts the `interactiveRun` Remote namespace by hand (the host service is
 * SRC-marked, so the contribution below carries pass-through strict codecs),
 * keeps one reconnecting watch stream, and renders every non-dismissed run
 * as a bottom-right card in the frame-wide `shell.overlay` slot.
 *
 * Card lifecycle: pending → [Start] spawns the PTY on the host; running →
 * output streams into a scrollable log, the input box writes straight to the
 * PTY (never through the model); settled → exit status + [Dismiss].
 * Authorization URLs printed by the command become one-click buttons, so a
 * web-auth link is opened the moment it exists, while the user is present.
 */
window.__ModuleLoader__.load({
  id: '@gitsang/dsh-interactive-run',
  factory: (require) => {
    const React = require('react')
    const gateway = require('@deepseek-ai/dsh-api-gateway/client')
    const module = { exports: {} }
    const exports = module.exports

    const NS = 'interactiveRun'
    const WIRE_NAMESPACE = 'interactiveRun'

    const zh = {
      'card.pending': '等待开始',
      'card.running': '运行中',
      'card.exited': '已结束',
      'card.cancelled': '已取消',
      'card.failed': '失败',
      'card.timedOut': '已超时',
      'card.start': '开始',
      'card.cancel': '取消',
      'card.dismiss': '关闭',
      'card.interrupt': '中断 (Ctrl-C)',
      'card.inputPlaceholder': '输入内容，回车直达终端（不经过模型）',
      'card.send': '发送',
      'card.secret': '密文',
      'card.exitCode': '退出码 {code}',
      'card.cwd': '目录',
      'card.truncated': '［较早输出已截断］',
      'card.waitHint': '点击「开始」后命令才会执行；需要输入时直接在下方输入。',
      'card.disconnected': '与宿主连接中断，重连中…',
      'card.actionFailed': '操作失败：{message}',
      'title.default': '交互式命令',
    }
    const en = {
      'card.pending': 'Waiting to start',
      'card.running': 'Running',
      'card.exited': 'Finished',
      'card.cancelled': 'Cancelled',
      'card.failed': 'Failed',
      'card.timedOut': 'Timed out',
      'card.start': 'Start',
      'card.cancel': 'Cancel',
      'card.dismiss': 'Dismiss',
      'card.interrupt': 'Interrupt (Ctrl-C)',
      'card.inputPlaceholder': 'Type here; Enter goes straight to the terminal (no model round-trip)',
      'card.send': 'Send',
      'card.secret': 'secret',
      'card.exitCode': 'exit {code}',
      'card.cwd': 'cwd',
      'card.truncated': '[earlier output truncated]',
      'card.waitHint': 'The command runs only after you press Start; type any prompted input below.',
      'card.disconnected': 'Host connection lost, reconnecting…',
      'card.actionFailed': 'Action failed: {message}',
      'title.default': 'Interactive command',
    }

    // ── hand-built Remote contribution ─────────────────────────────────────
    // The host marks its methods for the Gateway's SRC fallback; the client
    // mount requires strict codecs, so every field gets an identity codec.
    // Parameter order MUST mirror the host method signatures.

    const passthrough = {
      mode: 'strict',
      typeSymbol: '@gitsang/dsh-interactive-run#json',
      create: () => ({ parse: (value) => value }),
    }

    function param(name) {
      return { name, wire: name, source: 'json', codec: passthrough }
    }

    function descriptor(method, parameters, options = {}) {
      return {
        id: `@gitsang/dsh-interactive-run#${WIRE_NAMESPACE}/${method}`,
        service: WIRE_NAMESPACE,
        namespace: WIRE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters,
        result: passthrough,
        ...options,
      }
    }

    const contribution = {
      package: '@gitsang/dsh-interactive-run',
      descriptors: [
        descriptor('watch', [], { mode: 'stream', cancellation: { parameter: 'signal' } }),
        descriptor('start', [param('sessionId'), param('id')]),
        descriptor('write', [param('sessionId'), param('id'), param('data')]),
        descriptor('resize', [param('sessionId'), param('id'), param('cols'), param('rows')]),
        descriptor('interrupt', [param('sessionId'), param('id')]),
        descriptor('cancel', [param('sessionId'), param('id')]),
        descriptor('dismiss', [param('sessionId'), param('id')]),
      ],
    }

    // ── styles ─────────────────────────────────────────────────────────────

    const CSS_ID = '@gitsang/dsh-interactive-run/InteractiveRun.css'
    const CSS = [
      '.dshIntRun_stack{position:absolute;right:16px;bottom:16px;display:flex;flex-direction:column;gap:10px;max-height:min(70vh,640px);width:min(480px,calc(100vw - 32px));pointer-events:none}',
      // Fully opaque surface: --dsw-specific-menu is translucent (menu glass),
      // which lets the composer show through. Use the solid base background.
      '.dshIntRun_card{pointer-events:auto;box-sizing:border-box;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));box-shadow:var(--dsw-elevation-prominent,0 8px 32px rgba(0,0,0,.18));color:var(--dsw-alias-label-secondary,#444);font-size:12px;line-height:18px;display:flex;flex-direction:column;min-height:0;overflow:hidden}',
      '.dshIntRun_head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}',
      '.dshIntRun_title{flex:1;min-width:0;font-weight:600;color:var(--dsw-alias-label-primary,#111);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dshIntRun_badge{flex:none;border-radius:999px;padding:1px 8px;font-size:11px;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.dshIntRun_badge[data-state="running"]{background:color-mix(in srgb,var(--dsw-alias-brand,#3b82f6) 16%,transparent);color:var(--dsw-alias-brand,#3b82f6)}',
      '.dshIntRun_badge[data-state="pending"]{background:color-mix(in srgb,#f59e0b 18%,transparent);color:#b45309}',
      '.dshIntRun_badge[data-state="failed"],.dshIntRun_badge[data-state="timed-out"]{background:color-mix(in srgb,#ef4444 16%,transparent);color:#b91c1c}',
      '.dshIntRun_meta{padding:8px 12px 0;display:flex;flex-direction:column;gap:4px}',
      '.dshIntRun_argv{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;word-break:break-all;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));border-radius:6px;padding:6px 8px;color:var(--dsw-alias-label-primary,#111)}',
      '.dshIntRun_cwd{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);word-break:break-all}',
      '.dshIntRun_hint{padding:6px 12px;color:var(--dsw-alias-label-tertiary,#888)}',
      '.dshIntRun_log{margin:8px 12px 0;padding:8px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover,#f0f0f2);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all;overflow-y:auto;min-height:48px;max-height:220px;flex:0 1 auto}',
      '.dshIntRun_truncated{color:var(--dsw-alias-label-tertiary,#999)}',
      '.dshIntRun_links{display:flex;flex-wrap:wrap;gap:6px;padding:6px 12px 0}',
      '.dshIntRun_row{display:flex;gap:8px;align-items:center;padding:10px 12px}',
      '.dshIntRun_input{flex:1;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.15));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);padding:5px 8px;font:inherit;font-family:var(--dsw-font-mono,ui-monospace,monospace)}',
      '.dshIntRun_btn{flex:none;border:none;border-radius:6px;padding:5px 12px;font:inherit;cursor:pointer;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.07));color:var(--dsw-alias-label-primary,#111)}',
      '.dshIntRun_btn:hover{filter:brightness(.96)}',
      '.dshIntRun_btn[data-primary]{background:var(--dsw-alias-brand,#3b82f6);color:#fff}',
      '.dshIntRun_btn[data-danger]{color:#b91c1c}',
      '.dshIntRun_btn:disabled{opacity:.5;cursor:default}',
      '.dshIntRun_check{flex:none;display:flex;gap:4px;align-items:center;color:var(--dsw-alias-label-tertiary,#888);cursor:pointer;user-select:none}',
      '.dshIntRun_error{padding:0 12px 8px;color:#b91c1c;word-break:break-all}',
      '.dshIntRun_offline{padding:4px 12px;color:#b45309}',
    ].join('\n')

    function installStyles() {
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(CSS_ID)}]`)) return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = '@gitsang/dsh-interactive-run'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }

    // ── output helpers ─────────────────────────────────────────────────────

    const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g
    /** Strip terminal control sequences and normalize CR for a plain log. */
    function plainText(raw) {
      return raw.replace(ANSI_PATTERN, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    }

    /**
     * Evaluate the caller-declared action rules against the output.
     *
     * The plugin ships no built-in patterns; the agent (who knows the command)
     * declares {label, match, type, group} rules on the tool call. Every match
     * of every rule becomes one button; identical (rule, payload) pairs dedupe.
     * Invalid regexes are skipped, not fatal — the host validated them once,
     * but a hand-edited record must not crash the card.
     * @param {string} text - ANSI-stripped accumulated output.
     * @param {Array<{label: string, match: string, type: string, group: number}>} rules
     * @returns {Array<{label: string, type: string, payload: string}>} buttons in output order.
     */
    function matchActions(text, rules) {
      const buttons = []
      const seen = new Set()
      for (const rule of rules ?? []) {
        let regex
        try {
          regex = new RegExp(rule.match, 'g')
        } catch {
          continue
        }
        for (const m of text.matchAll(regex)) {
          const payload = m[rule.group ?? 0]
          if (payload === undefined) continue
          if (rule.type === 'open-url' && !/^https?:\/\//i.test(payload)) continue
          const key = `${rule.label}\u0000${rule.type}\u0000${payload}`
          if (seen.has(key)) continue
          seen.add(key)
          buttons.push({ label: rule.label, type: rule.type, payload })
        }
      }
      return buttons.slice(-8)
    }

    // ── run store ──────────────────────────────────────────────────────────

    /**
     * Client-side mirror of host run records, fed by the watch stream.
     * Frames: snapshot {runs}, upsert {run}, output {sessionId,id,seq,text},
     * remove {sessionId,id}. Output beyond a fresh snapshot's seq is dropped.
     */
    function createRunStore() {
      let runs = new Map()
      let connected = false
      // useSyncExternalStore demands a referentially stable snapshot between
      // mutations: cache the wrapper object and replace it only on change.
      let snapshot = { runs, connected }
      const listeners = new Set()
      const emit = () => {
        snapshot = { runs, connected }
        for (const fn of listeners) fn()
      }
      return {
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        getSnapshot() { return snapshot },
        setConnected(value) {
          if (connected === value) return
          connected = value
          emit()
        },
        apply(frame) {
          if (frame.type === 'snapshot') {
            runs = new Map(frame.runs.map((run) => [run.id, run]))
          } else if (frame.type === 'upsert') {
            const previous = runs.get(frame.run.id)
            // Keep accumulated output when metadata catches up.
            const merged = { ...frame.run }
            if (previous && previous.seq > merged.seq) {
              merged.seq = previous.seq
              merged.output = previous.output
              merged.dropped = previous.dropped
            }
            runs = new Map(runs).set(merged.id, merged)
          } else if (frame.type === 'output') {
            const previous = runs.get(frame.id)
            if (!previous || frame.seq <= previous.seq) return
            runs = new Map(runs).set(frame.id, {
              ...previous,
              seq: frame.seq,
              output: previous.output + frame.text,
            })
          } else if (frame.type === 'remove') {
            if (!runs.has(frame.id)) return
            runs = new Map(runs)
            runs.delete(frame.id)
          } else {
            return
          }
          emit()
        },
      }
    }

    // ── React UI ───────────────────────────────────────────────────────────

    const h = React.createElement

    function RunCard({ run, remote, t, connected }) {
      const [draft, setDraft] = React.useState('')
      const [secret, setSecret] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const logRef = React.useRef(null)
      const stick = React.useRef(true)

      const text = React.useMemo(() => plainText(run.output), [run.output])
      const actions = React.useMemo(() => matchActions(text, run.actions), [text, run.actions])
      const running = run.state === 'running'
      const pending = run.state === 'pending'
      const settled = !running && !pending

      React.useEffect(() => {
        const node = logRef.current
        if (node && stick.current) node.scrollTop = node.scrollHeight
      }, [text])

      const act = async (fn) => {
        setBusy(true)
        setError('')
        try {
          const result = await fn()
          if (result && result.ok === false) {
            setError(t('card.actionFailed', { message: `${result.error.code}: ${result.error.message}` }))
          }
          return result
        } catch (cause) {
          setError(t('card.actionFailed', { message: String(cause?.message ?? cause) }))
          return undefined
        } finally {
          setBusy(false)
        }
      }

      const send = () => {
        const value = draft
        if (value.length === 0) return
        setDraft('')
        act(() => remote().write(run.sessionId, run.id, `${value}\n`))
      }

      const stateLabel = {
        pending: t('card.pending'),
        running: t('card.running'),
        exited: t('card.exited'),
        cancelled: t('card.cancelled'),
        failed: t('card.failed'),
        'timed-out': t('card.timedOut'),
      }[run.state] ?? run.state

      return h('div', { className: 'dshIntRun_card', 'data-state': run.state },
        h('div', { className: 'dshIntRun_head' },
          h('span', { className: 'dshIntRun_title', title: run.title }, run.title || t('title.default')),
          h('span', { className: 'dshIntRun_badge', 'data-state': run.state },
            settled && run.exitCode !== undefined
              ? `${stateLabel} · ${t('card.exitCode', { code: run.exitCode })}`
              : stateLabel),
        ),
        h('div', { className: 'dshIntRun_meta' },
          h('div', { className: 'dshIntRun_argv' }, run.argv.join(' ')),
          h('div', { className: 'dshIntRun_cwd' }, `${t('card.cwd')}: ${run.cwd}`),
        ),
        pending ? h('div', { className: 'dshIntRun_hint' }, t('card.waitHint')) : null,
        !connected ? h('div', { className: 'dshIntRun_offline' }, t('card.disconnected')) : null,
        text.length > 0 || running
          ? h('div', {
              className: 'dshIntRun_log',
              ref: logRef,
              onScroll: (event) => {
                const node = event.currentTarget
                stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
              },
            },
            run.dropped > 0 ? h('div', { className: 'dshIntRun_truncated' }, t('card.truncated')) : null,
            text)
          : null,
        running && actions.length > 0
          ? h('div', { className: 'dshIntRun_links' }, actions.map((action, index) =>
              h('button', {
                key: `${action.label}:${action.type}:${action.payload}:${index}`,
                className: 'dshIntRun_btn',
                'data-primary': true,
                title: action.payload,
                disabled: busy,
                onClick: () => action.type === 'open-url'
                  ? window.open(action.payload, '_blank', 'noopener')
                  : act(() => remote().write(run.sessionId, run.id, `${action.payload}\n`)),
              }, action.label)))
          : null,
        running
          ? h('div', { className: 'dshIntRun_row' },
              h('input', {
                className: 'dshIntRun_input',
                type: secret ? 'password' : 'text',
                value: draft,
                placeholder: t('card.inputPlaceholder'),
                autoComplete: 'off',
                spellCheck: false,
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    send()
                  }
                },
              }),
              h('label', { className: 'dshIntRun_check' },
                h('input', {
                  type: 'checkbox',
                  checked: secret,
                  onChange: (event) => setSecret(event.target.checked),
                }),
                t('card.secret')),
              h('button', { className: 'dshIntRun_btn', 'data-primary': true, disabled: busy || draft.length === 0, onClick: send }, t('card.send')),
            )
          : null,
        h('div', { className: 'dshIntRun_row' },
          pending
            ? h('button', {
                className: 'dshIntRun_btn', 'data-primary': true, disabled: busy || !connected,
                onClick: () => act(() => remote().start(run.sessionId, run.id)),
              }, t('card.start'))
            : null,
          running
            ? h('button', {
                className: 'dshIntRun_btn', disabled: busy,
                onClick: () => act(() => remote().interrupt(run.sessionId, run.id)),
              }, t('card.interrupt'))
            : null,
          !settled
            ? h('button', {
                className: 'dshIntRun_btn', 'data-danger': true, disabled: busy,
                onClick: () => act(() => remote().cancel(run.sessionId, run.id)),
              }, t('card.cancel'))
            : h('button', {
                className: 'dshIntRun_btn', disabled: busy,
                onClick: () => act(() => remote().dismiss(run.sessionId, run.id)),
              }, t('card.dismiss')),
        ),
        run.error ? h('div', { className: 'dshIntRun_error' }, run.error) : null,
        error ? h('div', { className: 'dshIntRun_error' }, error) : null,
      )
    }

    function OverlayCards({ store, remote, t }) {
      const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const cards = [...snapshot.runs.values()].sort((a, b) => a.createdAt - b.createdAt)
      if (cards.length === 0) return null
      return h('div', { className: 'dshIntRun_stack' },
        cards.map((run) => h(RunCard, {
          key: run.id,
          run,
          remote,
          t,
          connected: snapshot.connected,
        })))
    }

    // ── plugin apply ───────────────────────────────────────────────────────

    const inject = ['remote', 'slots', 'locale']

    function apply(ctx) {
      ctx.effect(installStyles, 'interactive-run: styles')
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'interactive-run: dictionaries')
      const t = ctx.locale.bind(NS)
      const store = createRunStore()

      ctx.effect(() => {
        let stopped = false
        let unmount = undefined
        let handle = undefined

        const consume = async () => {
          // One reconnecting logical stream across carrier generations.
          const stream = ctx.remote.$stream({
            name: 'interactiveRun/watch',
            open: (signal) => ctx.get('remote.interactiveRun').watch(signal),
            ended: (accepted) => accepted
              ? new gateway.RemoteStreamCarrierError('interactiveRun/watch ended; reopening')
              : new Error('interactiveRun/watch ended before its opening snapshot'),
            carrierFailed: () => store.setConnected(false),
          })
          // A fresh physical generation re-sends the opening snapshot.
          ctx.effect(() => () => stream.dispose(), 'interactive-run: watch stream')
          try {
            for await (const item of stream) {
              if (stopped) break
              store.setConnected(true)
              store.apply(item.value)
              item.accept()
            }
          } catch (cause) {
            if (!stopped) {
              store.setConnected(false)
              ctx.logger?.warn?.(`interactive-run watch failed: ${String(cause?.message ?? cause)}`)
            }
          }
        }

        const start = async () => {
          unmount = await ctx.remote.$mount(contribution)
          if (stopped) { await unmount(); return }
          handle = consume()
        }
        const started = start()
        return async () => {
          stopped = true
          await started.catch(() => {})
          await handle?.catch?.(() => {})
          await unmount?.()
        }
      }, 'interactive-run: remote mount')

      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'interactive-run.cards',
            locale: NS,
            // Read the namespace through ctx.get: $mount installs
            // remote.interactiveRun on the ROOT context, so the plugin fiber's
            // proxy guard ("without inject") refuses a direct property read,
            // while get() resolves the live service store without the guard.
            inject: () => ({ store, remote: () => ctx.get('remote.interactiveRun'), t }),
          },
          OverlayCards,
        ))
    }

    exports.apply = apply
    exports.inject = inject
    exports.__test = { createRunStore, plainText, matchActions, contribution }
    return module.exports
  },
})
