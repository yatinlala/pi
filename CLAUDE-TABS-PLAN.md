# Implement native Pi tabs for Claude Code

Please implement, test and deploy this in the current Pi/Bun checkout. This is a coding task, not another design review. Read `AGENTS.md` first. Preserve other sessions’ work, including untracked files and unrelated `TODO.md` and tool-renderer edits. Do not commit or push. Prefer fewer lines, one owner per concept, and no changes to upstream Pi core. Ask before taking on a core patch.

## What the user wants

`/attach claude` should feel like opening a new tab in regular Pi, not opening a dialog. Show a fixed top strip such as `[Pi · main]  Claude · a1  Claude · a2`. Use the real Pi transcript, smooth scrolling, mouse selection, Markdown, native tool cards, editor, Vim, input history and footer. No overlay, duplicate renderer or second hand-built transcript. Keep each tab’s draft, scroll position, context and running turn when switching.

- `/attach claude` always opens a **fresh**, user-only Opus session. `/attach a1` or an alias switches to an existing conversation. Keep `/attach pi` and existing read-only delegated conversations usable without elevating them. Never silently start a new conversation when resume fails.
- `/detach` switches back to main without aborting. `/close` cancels and disposes only the active child, then restores main. Never close main with `/close`. `/quit` may exit the whole process. Add configurable next/previous tab shortcuts; check conflicts with Vim and Pi. Show activity/unread state if simple.
- Direct user messages need **no per-message approval**. Interactive Claude gets its native tools including Bash, Edit and Write inside Gondolin. Automatically allow ordinary guest tool requests, not host capabilities or persistent permission changes. Workspace edits write through to the host. Host shell and host config edits still require explicit approval through the existing host controls; do not expose them through ACP.
- Parent `subagent()` calls still require approval every turn and remain read-only. A model must never be able to target an interactive conversation by ID or alias. Attaching to a delegated conversation does not upgrade it. Keep background delivery, individual stop, aliases and reset behavior.

## Start from the working experiment

Run `node scripts/gondolin/check-tabs.mjs` from the repo root (requires tmux and `build/pi-extensions`). Read `scripts/gondolin/tab-probe.ts`. These are offline prototype files, not the deployed implementation. The packaged Bun binary successfully ran two `InteractiveMode` instances in one process. A local mock verified independent Vim drafts/modes, a retained scroll anchor across resize, a native synthetic tool card and a turn completing while hidden. Actual smooth mouse scrolling, selection, flicker, cleanup and Claude integration still need verification.

The experiment captures the TUI via `ctx.ui.setWidget`, wraps the existing fullscreen layout root in `VStack`, and switches with `stop({preserveScreen:true})`, `start()`, `invalidate()`, `requestRender(true)`. The forced render matters after updates while stopped. Isolate the one private `layoutRoot` access. Do not replace the main session with `ctx.switchSession`: it disposes the previous runtime. Do not use `ctx.ui.custom` overlays: they disable native scrolling/selection features.

## Implementation order

1. **Make the prototype reusable.** Put the tab host in `pi-config/extensions/gondolin/` and exercise that same code from the smoke test. Keep main and child runtimes alive. Inspect `packages/coding-agent/src/modes/interactive/{interactive-mode,tui-renderer,chat-viewport}.ts`, `packages/tui/src/tui-alt-screen.ts`, `packages/coding-agent/examples/sdk/13-session-runtime.ts` and `pi-config/extensions/vim-editor.ts`. Use in-memory child sessions, only the needed extension factories, and share the parent’s VM. Do not boot another Gondolin extension. Ensure inactive views cannot take input or overwrite the active terminal. Verify title/theme and resize behavior.
2. **Solve lifecycle before real tools.** `InteractiveMode.run()` has an endless input loop, and its normal shutdown calls `process.exit`. Investigate `init()`, `getUserInput()`, `stop()` and runtime disposal instead of invoking shutdown for `/close`. Release subscriptions, signal handlers, pending prompts, timers, leases and references. Test repeated open/close. Do not monkey-patch `process.exit` or leave a never-resolving shutdown. Ensure `/new`, `/reload`, VM reset and parent exit cannot leave tabs targeting a dead VM. Keep the CLI’s existing `/quit` semantics.
3. **Bridge ACP events into Pi.** Read `pi-config/extensions/gondolin/{index.ts,subagents.ts,claude.mjs,acp.mjs,machine.ts}`. The current adapter flattens tool events to text. Preserve raw ACP updates and derive both delegated previews and native tab events from them. Inspect actual mock updates for Read, Write, Bash, parallel calls, errors and cancellation before finalizing the mapping. Reference: `pi-acp-provider` 2.1.2 `src/live-turn.ts` and `message-writer.ts` on GitHub (`R-Dson/pi-acp-provider`); do not install it wholesale.
4. **Use a child-local Pi provider or equivalent event bridge**, not a direct Anthropic API client. Claude owns its conversation. Forward only new user input once. Stream text/thinking normally. For native cards use display-only proxy tools: emit a Pi tool call, correlate by ACP tool ID, wait for Claude’s result, then continue the *same* ACP stream on Pi’s next provider invocation. Never run a second tool or send a duplicate prompt. Handle partial arguments, interleaved calls, cancellation, failed tools and stale IDs. Proxy tools must never fall through to host tools. Check Pi’s built-in `!`/`!!`, file expansion, model switching and session commands for host bypasses or accidental history forwarding. Disable incompatible auto-retry, compaction, fork and history rewrites rather than replaying side effects. Keep steering queued for the next turn if live steering is unsupported.
5. **Keep the trust boundary.** Use the existing official Claude Code and pinned ACP adapter mounted at `/opt/claude`, rolling `opus` alias, clean guest environment, stable per-conversation guest home and fresh per-turn process/placeholder. Prefer ACP resume, otherwise load if advertised. Keep the real token host-only and the narrow HTTPS Messages hook. Revoke immediately on prompt completion, error, cancellation or timeout, not at tab close. No ACP host filesystem or terminal capabilities. No project hooks, external MCP or bypass-permissions mode. The adapter ignored SDK `permissionMode` in testing; explicit `session/set_mode` to `default` worked. For interactive guest tools select only the matching `allow_once` option, reject unsupported requests, and keep delegated permissions denied. Never automatically answer user questions as approvals. Keep one active Claude turn at a time initially; allow switching away while it runs and show a clear busy state. Don’t expand subscription concurrency without explicit agreement.
6. **Remove the old overlay** (`showConversation` and related duplicate editor, history, scrolling and permission UI) once the replacement passes. Keep a single registry for IDs, access policy and active turns. Update `pi-config/extensions/gondolin/README.md` and relevant tests. No marketplace dependencies unless justified.

## Verification and handoff

Use local mocks and dummy credentials. Do not spend subscription/API usage on live inference without explicit approval. Never print or copy a real token. Follow `.pi/skills/interactive-testing.md` and the repo’s timeout rules.

```sh
node --test scripts/gondolin-claude.test.mjs
bun test scripts/gondolin/subagents.test.mjs
node_modules/.bin/tsc --ignoreConfig --noEmit --target es2023 --module nodenext --skipLibCheck --allowImportingTsExtensions --allowJs --strict pi-config/extensions/gondolin/index.ts
npm run check
node scripts/gondolin/check-tabs.mjs build/pi-extensions-next
# Host with the pi-dev:nix VM image:
node scripts/check-gondolin-claude.mjs
node scripts/gondolin/check-pi.mjs build/pi-extensions-next
```

- Adapt the current VM smoke test: it explicitly approves one Write and denies another. Verify the new interactive policy on new and resumed turns, plus denied host capabilities, unchanged restricted delegation, no startup hook, fresh bearer and expired bearer rejection. Exercise the real ACP-to-Pi path, not just two independent mocks.
- Extend the tab test for switching mid-stream, Vim drafts, resize, `/detach`, `/close` during a turn, repeated close/reopen, returning to main, no cross-tab events or transcript leaks, and native tool cards without double execution. Manually check smooth scrolling, selection and flicker in a real terminal if available. Report what remains unverified.
- `npm run check` has previously failed at `packages/ai/test/providers.test.ts:133` on a stale Haiku model ID. Don’t change unrelated code to hide this. Do not run the full test suite.
- The installed binary embeds extensions. Inspect `build.sh` and `scripts/stage-aot-extensions.mjs`; build a candidate using the same Bun AOT flags as the installed build. Avoid `--update` on this dirty checkout. Only atomically replace `build/pi-extensions` after the candidate passes. If host access or safe cleanup is unavailable, leave the working binary intact and report the blocker.
- Finish with exact usage, files changed, test results, limitations and whether a restart is required.
