# Pi development VM

Linux x86-64 host: install Nix, QEMU (including virtio-gpu), sqlite3, e2fsprogs,
util-linux, direnv, curl, uv and Node. From this directory:

```sh
npm ci --ignore-scripts
npm run build
node ../../tests/check-vm.mjs
node ../../tests/check-tls.mjs
node ../../tests/check-phone.mjs
node ../../tests/check-host-store.mjs
```

Claude and agy are programs of several hundred megabytes, which start slowly from a mounted host directory. So Pi
puts each on a small read-only disk in `~/.cache/pi-gondolin/agents`, which all guests share. After an update of
either, Pi builds its new disk in the background. Until that is ready, guests use the host directory.

Rebuild after changing image packages, guest scripts or build inputs. Restart Pi or `/reload`
to load extension changes. Pi's normal session/resume behavior is unchanged.

- `/vm on` (default) and `/vm auto` run standard tools and `!` commands in the VM.
  With `on` you approve every host call. With `auto` a second model reviews host calls for Pi, Claude and Antigravity.
  See [Automatic review](#automatic-review).
- `/vm on`, `auto` and `off` also work during a turn. A Pi model finishes its current step in the old mode, because
  guest and host paths differ; the footer shows `VM: on → auto` until then. Claude and Antigravity switch at once.
  A running command continues. The approval dialog can also approve and switch to `/vm auto`.
- `/vm off` runs Pi's standard tools and `!` commands on the host without approval. Claude and Antigravity
  stay in the VM but use `host_bash` for commands. Host tools need no approval. Switching modes preserves the VM.
- `web_search(query, count?)` always runs in the guest. Search dependencies are
  installed at image build time, not on first use. Default 5 results, maximum 10.
- `/vm` shows the active guest and disk. `/vm shell` attaches; `exit` returns to Pi.
- `/vm reset` (agent: `vm_reset`) replaces the guest, keeping `/workspace`
  and `/cache`. `/vm clean` also discards **this slot's** `/cache` after confirmation.
- `/workspace` writes through to the launch directory. Launch in the project,
  not your home directory. Pi config and runtime mounts are read-only.
- Commits in the guest use the project's `user.name` and `user.email` from the host's
  git configuration, read when the guest starts. No other host git settings are copied.
- `/cache` and the guest's own packages are on a sparse 32 GiB guest disk under
  `$XDG_CACHE_HOME/pi-gondolin/projects` (default `~/.cache/pi-gondolin`). A
  canonical project path selects a pool; overlapping sessions use separate disks.
  Stop Pi before removing unused disks.

### Automatic review

After `/vm auto`, `gpt-6-luna` on your ChatGPT plan (`/login openai-codex`) reviews `host_bash` and `host_edit`.
Guest commands and edits do not trigger review, even when they change the shared workspace.
The exact commands `pwd`, `uname`, `uname -r`, `uname -a`, `uptime` and `free -h` skip review. Extra arguments,
pipelines and redirects still require review. The same rules apply to the host tools of Claude and Antigravity.

An allowed action runs at once. For the others, and if the reviewer fails or needs more than 20 seconds, the approval
dialog opens with its reason. Each `host-review` session entry records the verdict, review duration in milliseconds
(excluding the dialog), token usage for valid verdicts and your decision if you answered a prompt.

The reviewer gets your messages, up to 100 recent tool calls and up to 10 recent manual decisions on this branch.
Only the last eight successful `read`, `grep`, `find` or `ls` calls count toward the 100, so repeated searches
do not displace earlier edits.
For your last four messages it also gets the preceding assistant response, so it can interpret replies like “go ahead”.
Assistant text is context, not authorization. Prior approvals can cover equivalent read-only queries for the same task,
not broader access. Responses and decision inputs over 4,000 characters are omitted rather than cut short.
Tool output and private reasoning are excluded. The reviewer gets the requested edit, not the rest of the file.

This reduces risk, but it is not a sandbox: the model can be wrong, and an allowed `npm test` runs whatever the project
contains. The policy is in `reviewer.ts`. After changing it, run `bun pi-config/tests/check-reviewer.mjs` on the host.

## Subagents

`subagent({ agent: "pi", task: "Review ...", background: true })` starts an
independent review. Omit `background` to wait for the answer. Calls start without a
confirmation dialog and have no time limit, except that a Claude turn ends after one hour. Background results return to the parent
session automatically. Each new conversation gets a short ID such as `a1`.
Use `subagent({ id: "a1", task: "Check the second finding again" })` to follow
up. Supply either `agent` or `id`. A busy conversation cannot accept another turn.
`/tab` lists conversations. `/tab a1` opens one in a tab, also during its turn, where the
`app.interrupt` key cancels the turn. `/close a1` stops and discards it. Start independent
background reviews in
separate calls to run them concurrently. The footer shows the number running. Use `/tab` to select a conversation and inspect its progress. Only the answer is returned to the parent.

Name another model in your own words, for example "review this with Claude Haiku" or "use the
newest Qwen 35B from OpenRouter". Pi searches the list with `subagent_models` and passes the exact ID as
`model`: `subagent({ agent: "pi", model: "openrouter/qwen/qwen4-35b-a3b", task: "Review ..." })`.
Without `model`, Claude uses Opus, `agy` uses Gemini Helium and Pi uses the current model. A conversation keeps
its model. Pi models need a provider that you are signed in to.

Delegation is read-only by default. To delegate implementation explicitly, ask Pi to use
`subagent({ agent: "claude", write: true, background: true, task: "Implement ..." })`.
`write: true` allows the agent to run guest commands and change host workspace files
without further prompts. Claude gets the project's instructions and the
same guest tools as an interactive Claude tab. Pi gets the project's instructions and also `bash`, `edit` and `write`.
A Pi conversation is not compacted or retried, so a task that fills the model's context or meets a provider error fails.
Use `write: true` again for each delegated follow-up. Read-only conversations cannot
be upgraded.

### Antigravity (agy)

The installed `~/.local/bin/agy` works like Claude Code, with your Google subscription: as a
subagent, with `write: true` for implementation, in a tab with `/tab agy`, and as the main model
(`antigravity` in the model selector). It follows Pi's thinking level, from low to xhigh.
Tabs use Gemini Helium, and subagents too by default. The models are listed in
`agyModels` in `agy.ts`; `agy models` shows what your subscription has. With an Antigravity main model, `usage.ts` shows
the 5-hour and weekly usage in the footer. It asks `agy usage` on the host after each turn.

Sign in once on the host. This login is separate from your normal one:

```sh
mkdir -p -m 700 ~/.local/state/pi/agy
env HOME=$HOME/.local/state/pi/agy DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent ~/.local/bin/agy login --no-browser
```

agy runs in the guest with the project's approved direnv environment, and reads the project's
`AGENTS.md` itself. Read-only subagents see `/workspace` read-only, so tools that must write there fail.
This prevents accidents: with the guest's `sudo`, agy could undo it.

Google's terms allow other programs to run the unmodified agy, but not to use its token. So, unlike
Claude's, the login itself is copied into the guest when agy first runs. From then until the
guest stops, every agent and project command there can read it, and the guest's network is open.
Each conversation has its own copy of the login, settings and history, until the guest stops.

`bun pi-config/tests/check-agy.mjs` tests it with a fake API and no login.

### Claude as the main model

Opus, Sonnet and Haiku appear in the model selector as `claude-code`. Enter uses
one for this session; Ctrl+S also makes it the default. Claude Code then runs in
the guest with its own tools and Pi displays the calls. It gets `APPEND_SYSTEM.md`
and the project's `AGENTS.md`. Pi's other tools, such as `web_search`, and Pi's skills are not available to it. It stays in the guest with
`/vm off`.

It can also use `host_bash` and `host_edit`, with the same approval dialog as Pi's models, and `subagent` and
`subagent_models`, which need no approval. The result of a background subagent reaches it when its turn ends. Pi
offers these tools as an MCP server over its ACP connection to the guest, so they need no port or
credential. They work only during a turn, and an interrupt closes the dialog. Tabs and subagents
do not have them. Any guest process with `sudo` could interfere with Claude and send such a
request, so review the command or diff itself, not its description. It could also start subagents, which use your
subscriptions and send project files to their providers.

Antigravity as the main model has the same tools under the same rules. agy has no MCP over ACP, so it sends
its requests to `https://pi-host.invalid/mcp`. Gondolin passes them to Pi on the host, and they never reach a
network. They need a random bearer, which other guest processes could read from agy.

After `/vm off` these host tools run without approval, and each message tells the agent so. Its
process continues. A guest process that forges a request can then run commands on the host
during a turn, so use `/vm off` only if you trust everything that runs in the guest. After `/vm auto` such a request is reviewed.

Claude follows Pi's thinking level, from low to max. Each Claude and Antigravity model starts at its
level in `modelThinkingLevels` (`settings.json`), also in tabs and as a subagent.

Claude keeps its own history. After a switch from another model it gets the turns
that it missed. After `/tree`, `/compact`, a VM reset or a restart it starts from
Pi's transcript, in which long tool results are shortened. Pi never resends a
prompt that Claude received: after an error, send another message.

### Tabs

`/tab claude` opens a new Opus conversation in its own tab, and `/tab pi`
a read-only Pi one; `/tab agy` opens an Antigravity one. Select a model other than Claude Code's or Antigravity's before starting a Pi conversation. Every tab is a normal Pi session with Pi's editor, transcript,
tool cards and footer. The strip at the top lists the tabs: `…` marks a running
turn, `•` a result or a question that you have not seen. Tabs need the fullscreen
TUI mode (`/settings`).

| Input | Effect |
| --- | --- |
| Alt+H, Alt+L | Previous, next tab |
| `/tab a1` | Open a conversation by ID, also a delegated one |
| `/tab main` | Return to main. The tab keeps running. |
| `/close` | Stop and discard this tab's conversation. `/close a1` does it from anywhere. |
| `app.interrupt` key | Interrupt the turn, as in main |
| Ctrl+Enter | Interrupt the turn and send the draft now, with all queued messages. Works in main and with every model. |
| `/quit` | Exit Pi with all tabs |

Conversations last until `/close`, VM stop or reset, `/reload` or exit.
A tab cannot fork, compact, switch models or start another session.

Claude has its own tools in the guest, including Bash, Edit and Write. They run
without asking; workspace edits change host files. Each turn starts in the
project's approved direnv environment, as Pi's bash tool does. Pi only displays the calls.
`!` commands in a tab also run in the guest. Host access, plan mode, project
settings, hooks and other MCP servers are disabled. A message sent during a
Claude turn reaches Claude when that turn ends, or at once with Ctrl+Enter. A turn ends after one hour at most.
Interactive conversations are user-only: the model cannot send to them.
Delegated conversations retain their access in a tab. `Claude (write)` marks an implementation
tab. Later delegated turns include the tab's messages.

Pi uses the current thinking level and, by default, the current model, with a fresh transcript and, without `write: true`, only
`read`, `ls`, `find` and `grep` in the guest, even with `/vm off`. The model
provider runs on the host; the guest receives no provider credentials.

Use `agent: "claude"` to run Claude Code with Read, Glob and Grep in the VM.
Any number of Claude, agy and Pi tasks can run at the same time, in this project and in others. They share
the subscription's limits. Tasks with `write: true` also share `/workspace`, so give parallel ones different files. Both backends send the task and selected
file contents to their respective providers.

`./build.sh` verifies Claude Code and the pinned Claude ACP adapter (0.120.0)
in `pi-config/build/claude`, mounted read-only
at `/opt/claude`. `./build.sh --update` resolves the latest musl release from npm,
checks its archive integrity and runs a mock-only VM test before replacing the
binary. Normal builds reuse the local version and checksums in `claude.json`;
a clean build starts with the pinned release in `scripts/build-claude.mjs`.

### Claude authentication

Run `claude setup-token` in a host terminal. Save only the resulting token,
not the surrounding instructions, in `~/.local/state/pi/claude-token` on the
host. In Bash, paste it at the hidden prompt, never in a Pi message:

```bash
mkdir -p ~/.local/state/pi
(umask 077; read -rsp 'Claude setup token: ' token && printf '%s\n' "$token" > ~/.local/state/pi/claude-token)
chmod 600 ~/.local/state/pi/claude-token
```

Each conversation keeps its own guest ACP process, so a follow-up starts at once and no conversation stops another.
Of all Claude and agy processes that are idle, six stay. Beyond that the longest idle one stops, because the guest has little
memory and no swap. Its conversation resumes in a new process, in about a second.
The process gets a random placeholder, which the host accepts only while a turn runs.
Selecting a Claude model starts it early, before the first message. It survives an interrupt that
Claude confirms within 1.5 seconds. Another model or system prompt, or a failure
starts a new process with a new placeholder. It reloads the transcript from the conversation's temporary guest home.
`transcript.ts` and `working.ts` make all models look the same: hidden thinking has no label, links to `/workspace` open the host file,
and the status line shows what happens, for example `Running a command (2m 10s of 5m) · 6m 05s · ↓ 2.3k tokens`:
the activity with its own time and the command's timeout, the time of the whole turn, and what the model wrote.
Claude's hidden thinking counts too. `no data for 40s` means that nothing at all arrived from the model.
API retries and Claude's background commands show there too.

Each API reply reports the subscription's 5-hour and weekly usage. `usage.ts` shows it in the footer,
from the first reply on.
The host offers no ACP filesystem or terminal services. No guest login or runtime download is needed.

Keep the token outside all guest mounts. During a turn other guest processes
could use its temporary placeholder to consume subscription usage. The host
substitutes the token only for HTTPS Messages requests. Remove the host file
to disable future calls. Run `bun pi-config/tests/check-claude.mjs` from the
repository root to test the CLI in a fresh VM with a dummy token and local reply.

## HTTPS

Pi decrypts guest HTTPS only for `api.anthropic.com`, to insert the Claude token and read the usage headers, and for
`pi-host.invalid`, which serves the host tools to agy. The list is in `machine.ts`. Gondolin connects the guest to
any other host without decrypting, so programs with their own certificate list, such as Java and Android browsers,
work normally. It takes the host from the start of the TLS connection and still blocks internal addresses.

Gondolin has no such setting. `tls-intercept-hosts.patch` adds it, and `npm run build` builds the patched daemon from
`daemon.nix`. After an update of the Gondolin package, set the same version and new hashes in `daemon.nix`, and rebase the patch if needed.

## Nix packages

Guests read the host's `/nix/store` through a read-only Gondolin mount. The
guest's `/nix/store` is an overlayfs: host packages below, packages that the
guest downloads or builds above. The guest layer is emptied on every start. Do
not run `nix-collect-garbage` in the guest: it is slow and frees nothing on the
host.

At start the guest also gets a copy of the host's Nix database, because Nix
ignores store files that its database does not list. Packages added to the host
later are used from the next guest start.

Load a project with direnv on the host once, and again after changing its flake, so
its packages and dev shell are on the host and nix-direnv protects them from
`nix-collect-garbage`. Otherwise the guest downloads and evaluates them on every start.

`build.sh` pins the guest's Nix. Keep it at the host's version: another version can
give the dev shell another store path, which the guest then evaluates again on every
start. Pi warns after the VM starts when its Nix or nix-direnv version differs from the
host's. Then update the version and hash in `build.sh` and rebuild.
The first load in a new `/cache` stays slow in a large repository, because Nix reads
every tracked file through the `/workspace` mount. After a host garbage collection,
restart running guests.

Guests can read everything in the host store, including copies of other projects'
sources. Do not put secrets there. With nix-direnv 4.0.0 or later on the host,
`use flake` in a Git repository with a `flake.lock` does not copy the repository there,
unless the flake uses it as a source (`src = ./.`). Outside Git it copies the whole
directory, including ignored files such as `.env`.

Guest commands and file RPCs run as `pi` with the workspace owner's UID and
passwordless guest sudo (`sudo apk add …`). This is for compatibility, not
isolation. They reach the mounts through virtio-fs; Gondolin's slower fallback,
sandboxfs, excludes non-root users. No host ownership changes are needed.

Login shells load approved environments via direnv and nix-direnv. Inspect the
project, then run `direnv allow` on the host: each guest start copies the approval of the
current `.envrc`. Pi warns if the guest's is not approved. After a change to `.envrc`, approve
it again and run `/vm reset`, or run `direnv allow` in the guest. A guest approval never
applies to the host, and `direnv deny` on the host does not remove it. `/cache/direnv`
holds guest approvals and layouts, not the host's `.direnv`. All guests of a project share the approvals
(`direnv` beside its disks). Each disk has its own layouts, so the first load on a new one is slow. A new Bash call
loads a newly approved environment. Use `direnv exec subdir …` for a nested
project in a noninteractive command. Test packaged `nix build` outputs too.

Run `desktop --help` for the on-demand Hyprland session. It uses QEMU's
virtual GPU, mouse and keyboard, not host display sockets or physical devices.

```sh
desktop start --width 1920 --height 1080 --scale 1.5
# Launch your application normally, then inspect it in a later Bash call.
hyprctl layers -j
desktop click 100 120
desktop screenshot /tmp/screen.png
desktop stop
```

Use Read on the PNG. Coordinates are logical, screenshots are physical pixels.

Run `phone --help` for an Android emulator, for example `phone start`, then `adb install -r app.apk` and
`phone screenshot /tmp/phone.png`. It needs nested virtualization on the host (`/sys/module/kvm_*/parameters/nested`)
and about 4 GB of the guest's 8 GB. If the guest runs out of memory, the phone is stopped first. The emulator and
the latest stable Android come from nixpkgs through `phone.nix`. `npm run build` puts them in the host's store,
which all guests share. Update the nixpkgs input of Pi's flake for a newer Android.

A guest can use up to 8 GiB. It reports free blocks as small as 16 KiB to the host, even during a build.
After all agents and user shells have been idle for five minutes, Pi asks Linux once to reclaim the size of the
inactive file cache. If the guest's one-minute load average is at least 0.25, Pi checks again five minutes later.
New work cancels the pending check. Temporary system disks are in `/var/tmp` on the host.
