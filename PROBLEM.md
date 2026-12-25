# Claude in Pi is slower than the Claude CLI

Handoff written on 2026-12-25, branch `bun-aot`. Read `AGENTS.md` first. Do not commit or push unless the user asks.

## Summary

The user runs Claude Code as a model inside Pi. They reported that it feels much slower than using the `claude` CLI directly, and that one session was very slow or hung while another was running.

| # | Finding | Status |
|---|---|---|
| 1 | Pi starts a new Claude process for every message, which adds about 1.2 s | Fixed in the working tree: option A, but only the conversation that ran last keeps its process |
| 2 | `git status` takes 3.6–12 s when VMs share a checkout | Fixed in the working tree, not deployed |
| 3 | API retries are invisible, so they look like a hang | Fixed in the working tree: shown in the working message |
| 4 | An interrupt followed by a quick message can lose history and send the message twice | Fixed in the working tree, with a regression test |
| 5 | A "session error" when resuming a Pi session | Not reproduced |
| 6 | Pi's `grep` and `find` made VM calls per file: 15 s for the whole repository | Fixed in the working tree: `search.ts` runs the guest's `rg` and `fd` |

The sections below describe the state before these fixes.

Findings 1 and 2 are measured causes of slowness. Whether finding 2, finding 3 or something else caused the reported hang is not confirmed.

## Background

Each Pi process boots its own Gondolin VM (QEMU, 4 vCPUs, 4 GB, no swap). The project directory is shared into the VM at `/workspace` over virtiofs. Claude Code and its ACP adapter are mounted at `/opt/claude`. ACP is the JSON-RPC protocol that Pi uses to control Claude over stdin and stdout.

All of the relevant code is in `pi-config/extensions/gondolin/`:

- `acp.mjs`: `promptAcp` starts the adapter, runs one turn and shuts it down.
- `claude.mjs`: `createClaudeRunner` creates the command line and the placeholder credential. Its `onRequest` hook runs on the host and replaces the placeholder with the real token.
- `bridge.ts`: `createClaudeBridge` converts ACP updates to Pi messages and tracks which messages Claude has received.
- `index.ts`: connects these to the VM and registers the `claude-code` provider.

## 1. A new process for every message (open)

`promptAcp` runs the full sequence for each message:

1. Start the adapter, then send `initialize`: about 0.3 s.
2. Send `session/resume`, which starts the CLI and reloads the conversation: about 0.5 s.
3. Send `session/set_mode`: about 0.06 s.
4. Send `session/prompt`. Claude makes its API request about 0.35 s later.
5. After the reply, send `session/close` and wait for the process to exit.

The CLI keeps one process running, so it pays the startup cost once. Measured inside the VM against the same local mock API, with finding 2 already fixed:

| Time from sending a message to the API request | Pi | CLI |
|---|---|---|
| First message | 1.35 s | 0.96 s |
| Later messages | 1.15–1.3 s | about 0.01 s |

Both used the same model, effort and thinking settings, and streamed text at the same rate. Pi resent the system prompt, tools and earlier messages unchanged, so restarting should not break prompt caching. The benchmark bypassed the VM's HTTP proxy and did not use the real API, so the actual difference may be larger.

### Decision needed

`CLAUDE-TABS-PLAN.md` (step 5) requires a "fresh per-turn process/placeholder", and the README documents it. The user has been asked whether to relax this rule and has not answered yet. **Get their answer before implementing option A.**

- **Option A (recommended): keep one process per conversation.** The placeholder would last as long as the process, but `onRequest` would accept it only during a turn. The real token would still never enter the VM. The cost is that a guest process that copied the placeholder could also use it during later turns, and every open conversation would keep its processes in memory.
- **Option B: prepare the next process when a turn ends.** This keeps the current rule. It hides most of the delay unless the user replies within about a second, and it also keeps an idle process in memory.

Requirements for either option:

- Revoke credential access as soon as a turn completes, fails, is cancelled or times out.
- Start a new process and resume the session after an interrupt, a crash or a model change.
- Stop the process on `/close`, `/vm reset`, session shutdown and `mainClaude.reset()`.
- Keep the permission policy, the read-only limits on delegated conversations, and the limit of one active Claude turn per Pi process.
- Never silently start a new conversation when resuming fails.
- The system prompt addition (`append`) is passed when a session is created or resumed. Handle changes to it between turns.

## 2. Slow `git status` with a shared checkout (fixed, not deployed)

Git's index stores each file's inode number. Virtiofs assigns inode numbers separately in each VM, and they also change when the guest drops its caches. When one VM updates `.git/index`, every file looks modified to the others, so git reads all 10,393 files again.

Example for `package.json`: inode 35478 in the index, 71720 in the VM, and 357861 after dropping caches.

Claude runs git in every new process, so finding 1 repeats this cost for every message. Claude's git call apparently does not update the index, so the cost does not go away by itself.

The fix sets `core.checkStat = minimal` in `pi-config/extensions/gondolin/gitconfig`, which makes git ignore inode numbers:

| | Default | `minimal` |
|---|---|---|
| `git status` | 3.6–12 s | 0.4 s |
| Complete Claude turn, alternating runs | 10.0 s, 6.9 s | 2.1 s, 1.5 s |

Git still detected 40 out of 40 same-size edits made immediately after staging. This was tested in one VM by dropping caches, not with two live sessions.

To deploy it, run `./build.sh --gondolin` on the host and restart Pi. To apply it to sessions that are already open, run `git config core.checkStat minimal` in the checkout. Neither has been done as part of this work.

## 3. Invisible API retries (open)

All sessions use the same Claude token, so they share its limits. When the API returns 429 or 529, the CLI retries with increasing delays, and Pi shows nothing. With a mock API:

- Five 429 responses delayed the reply until 20 s, with no indication in Pi.
- With constant 529 responses, there was still no indication when the test stopped at 80 s.

It is not known whether the user has actually hit these limits.

Suggested fix: set `emitRawSDKMessages: [{ type: "system", subtype: "api_retry" }]` in `_meta.claudeCode`, next to `options`. The adapter should then send `_claude/sdkMessage` notifications containing `attempt`, `max_retries`, `retry_delay_ms` and `error_status`. This comes from reading the adapter's bundled source and has not been tested. `acp.mjs` currently ignores all notifications except `session/update`. Pi's `ctx.ui.setWorkingMessage()` is a possible place to show the status; Claude tabs need it too, not only the main session.

## 4. Interrupt race in `bridge.ts` (open)

`seen` is the timestamp of the last user message that Claude received. If a turn fails before Claude sends any update, its error handler clears `seen` (`bridge.ts:136`). An interrupt ends the visible turn immediately, but that handler runs only after the guest process stops. The next message can start in between:

1. After a Pi restart, the user sends Q. Pi sends the history and Q, and sets `seen` to Q.
2. The user interrupts before the first update, then immediately sends NEXT.
3. `start()` finds `seen` set to Q, so it prepares NEXT without the history and sets `seen` to NEXT.
4. The handler for Q runs and clears `seen`.
5. Claude receives NEXT without the history. When that turn ends, Pi finds `seen` empty and sends NEXT again, this time with the history.

Claude can therefore repeat edits or commands. In a test against the real adapter, the reply appeared twice (`REPLYREPLY`).

Suggested fix: wait for the previous turn to settle before determining what to send. This is the same code as finding 1, so fix them together. Add a regression test to `scripts/gondolin/bridge.test.mjs`.

## 5. Session error on resume (not reproduced)

The user first reported a "session error thing" when restarting and resuming a Pi session that used Opus. The exact text is unknown. These cases worked with a stubbed VM and a mock API: `--continue`, `--session`, switching sessions over RPC, every type of Claude tool card, a tool call cut off by a restart, and a 1.5 MB transcript. The user later resumed a real session successfully. Ask for the exact error and the session's `.jsonl` file if it happens again.

## Ruled out

- **Locks between sessions:** each Pi process has its own VM and disk slot. The "Claude is already running" check applies within one Pi process and returns an error instead of waiting.
- **Disk load inside a VM:** a turn took 8.5 s with warm caches, 7.6 s with cold caches and 8.7 s during a `find` over the Nix store. These runs predate the git fix.

Contention on the host was not measured, because the investigation ran inside a VM.

## Testing

Use mocks and dummy credentials. The plan forbids using the live API without the user's approval.

- `bun test scripts/gondolin/bridge.test.mjs` (passed after the git fix)
- `node --test scripts/gondolin-claude.test.mjs`. It checks for a fresh placeholder on every turn, so option A requires changing it.
- On the host, with the VM image: `bun scripts/check-gondolin-claude.mjs`, `node scripts/gondolin/check-main.mjs` and `node scripts/gondolin/check-tabs.mjs`. Not run for this work.
- `npm run check` did not pass inside the VM: `tsc` was killed because the VM ran out of memory. Run it on the host.

The benchmark scripts were temporary and have been deleted. To recreate the comparison, start a local HTTP server that streams a fixed `/v1/messages` reply and set `ANTHROPIC_BASE_URL` to it. Then compare:

- **Pi:** `createClaudeBridge` with `createClaudeRunner`, using a fake `vm.exec` that starts the process locally.
- **CLI:** one `/opt/claude/claude -p --verbose --input-format stream-json --output-format stream-json` process that receives several messages.

For finding 2, drop the guest's caches before each run (`echo 3 > /proc/sys/vm/drop_caches` as root).

## Working tree

- `pi-config/extensions/gondolin/gitconfig`: the fix for finding 2.
- `pi-config/extensions/compact-tool-calls.ts` and `scripts/gondolin/check-tabs.mjs`: changes that existed before this work. Leave them alone.

When finding 1 is fixed, update the README section that describes the process for each prompt, and `CLAUDE-TABS-PLAN.md` if the user approves option A.
