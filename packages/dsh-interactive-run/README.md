# @gitsang/dsh-interactive-run

English | [中文](README.zh.md)

Run interactive commands — `npm publish` with OTP, `sudo`/`ssh` password prompts, `gh auth login`, confirmation flows — in a **user-started GUI card**, so time-limited codes never expire from agent latency.

## The problem

When an agent runs `npm publish`, MFA breaks the flow in three places:

1. The agent asks you for an OTP in chat; by the time you read it, the code window has passed.
2. The agent hands you a web-auth link; five minutes later you click it and it has expired.
3. You paste a fresh OTP back; the model thinks and executes for tens of seconds — the 30-second TOTP window dies in transit.

## The fix

The agent calls `run_interactive_script({ argv, title?, cwd?, actions? })`. **Nothing runs yet.** A card appears at the bottom-right of the Web GUI showing the exact command. When you are present, you click **Start** — only then does the host spawn the command on a real PTY. Output streams into the card live; when the command prompts for input, you type into the card's input box and it goes **straight to the PTY stdin over the WebSocket — no LLM round-trip**. The caller can also declare output-triggered `actions` (see below), e.g. a one-click button that opens an authorization URL the moment it is printed, while you are watching.

The tool call blocks (at zero token cost) until the process exits, then returns the exit code and a bounded output tail to the agent. Secrets typed into the card never enter the model context or the session log.

## Card controls

- **Start / Cancel** — the command runs only after you press Start; Cancel refuses a pending run or terminates a live one.
- **Input box + Send** — Enter submits; a "secret" checkbox masks the field. Input is capped at 16 KiB per write.
- **Custom action buttons** — declared by the caller's `actions`, shown when the output matches (below).
- **Interrupt (Ctrl-C)** — real SIGINT to the foreground process group.
- **Dismiss** — hides a settled card.

## Custom actions

The plugin ships **no built-in output patterns**. The caller of the tool (the agent, or whoever wraps the command) knows what the command prints and declares "match this, offer that button". Each rule:

```jsonc
{
  "label": "Open authorization link", // button text
  "match": "https://www\\.npmjs\\.com/(?:auth|login)\\S*", // regex source, matched globally against ANSI-stripped output
  "type": "open-url",                 // open-url: open the payload in a new tab (http/s only)
                                      // send-input: write payload + newline to the PTY stdin
  "group": 0                          // capture group used as payload; 0 = whole match
}
```

Example — npm web-auth plus a "Press ENTER" prompt:

```jsonc
"actions": [
  { "label": "Open authorization link", "match": "https://www\\.npmjs\\.com/\\S+", "type": "open-url" },
  { "label": "Press Enter", "match": "Press ENTER()", "type": "send-input", "group": 1 }
]
```

An empty capture group (the `()` above) makes send-input write just a newline — a pure Enter key. Every match yields one button; identical (rule, payload) pairs dedupe; at most the newest 8 buttons show. A call admits at most 8 rules, regex sources up to 500 characters; invalid regexes fail the tool call at validation time.

## Behavior and limits

- Wait-for-Start: **no deadline** — a card parked overnight still works. The call ends only on Start, Cancel, or the agent turn's own cancellation. Running budget: 60 minutes. Settled cards linger 10 minutes for reconnects.
- Per-session cap: 4 concurrent parked/running runs. Retained output: 256 KiB per run; the model sees the last 8 KiB.
- The command runs with **your own user permissions, outside the agent sandbox** (same permission model as the built-in sidebar terminal). The card always shows the full argv and cwd — pressing Start is informed consent.
- Browser reconnects restore the card and retained output from the host snapshot.
- Only the owner GUI can see or answer cards; non-owner peers are refused by the Gateway's session resource policy.

## Composition

The bundle row mounts both halves:

```yaml
- id: interactive-run
  name: '@gitsang/dsh-interactive-run'
```

Host requires `tools`, `subprocess`, `sessions`, `workingDirectory` (all present in the shipped Web profile). The browser half mounts the `interactiveRun` Remote namespace itself and occupies the `shell.overlay` slot; no DSH rebuild is needed.

## Implementation notes

- One `TypertRemoteService` (`interactiveRun`) with hand-written Remote markers — the Gateway's SRC fallback reflects parameter names, so `src/index.js` must stay unminified and `signal` must remain the final parameter of `watch`.
- Push uses one long-lived `watch` stream per browser (snapshot + upsert/output/remove frames), avoiding the single forwarded-event source limitation.
- PTY via `ctx.subprocess.spawnTerminal` (node-pty; ConPTY on Windows).

## Tests

```sh
node --test test/*.test.mjs
```
