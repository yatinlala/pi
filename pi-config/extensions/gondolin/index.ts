// Route Pi tools and user shell commands through a disposable Linux guest.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReadonlyProvider, RealFSProvider, type VM } from "@earendil-works/gondolin";
import { type TSchema, Type } from "typebox";
import { agentDisks, buildAgentDisks } from "./agent-disks.ts";
import { agyInstalled, agyModels, installAgy, openAgy } from "./agy.ts";
import { createClaudeRunner } from "./claude.mjs";
import { createHostEndpoint, createHostServer, VM_OFF_NOTICE } from "./host-mcp.ts";
import { hostTools } from "../host-bash.ts";
import { type Conversation, createClaudeBridge } from "./bridge.ts";
import { writeGuestFile } from "./files.ts";
import { guestGrepTool, guestOptions } from "./guest-tools.ts";
import { GUEST_CONFIG, GUEST_PI, GUEST_WORKSPACE, isInsideHostPath, piConfigDir, toGuestPath } from "./paths.ts";
import { registerSubagents } from "./subagents.ts";
import { importClipboardFiles } from "./clipboard.ts";
import { createIdlePool } from "./idle.mjs";
import { boot, direnvBlocked, reserveDisk, versionMismatch } from "./machine.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessageEventStream, getCurrentSystemPrompt, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	getPackageDir,
	truncateHead,
} from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const localCwd = process.cwd();
	const pool = createIdlePool();
	const claude = createClaudeRunner(pool);
	const configSource = piConfigDir();
	const claudeSource = path.join(configSource, "build/claude");
	const claudeInstalled = fs.existsSync(path.join(claudeSource, "claude-agent-acp"));
	const piSource = fs.realpathSync(getPackageDir());
	/** For every agent in the guest. It must stay the same during a session: changed instructions restart Claude. */
	const guestFacts = `You run as pi in the Gondolin guest at ${GUEST_WORKSPACE}, with passwordless guest sudo, Nix flakes and nix-direnv. Approved direnv environments load automatically in login shells. If a tool is missing, first check direnv status and the project's flake.nix. Inspect .envrc and its dependencies before direnv allow. Add tools that the project needs permanently to its flake: the guest reads the host's /nix/store, so they persist once the user loads the flake on the host. For one-off tools use sudo apk add (Alpine, musl) or nix shell. Packages that you add in the guest last until it restarts, so nix-collect-garbage is unnecessary. /cache (XDG_CACHE_HOME) persists per project. For host deployment, verify the packaged build, not just the development shell. Run desktop --help for isolated Hyprland GUI testing, screenshots and input. Pi's package and docs, ${piSource} on the host, are at ${GUEST_PI}. The host's Pi config, ${configSource}, is at ${GUEST_CONFIG}. Both are read-only.`;

	// Deliberately runtime-only: reload/restart restores sandboxing.
	let sandboxEnabled = true;
	let vm: VM | undefined;
	let vmStarting: Promise<VM> | undefined;
	let storage: ReturnType<typeof reserveDisk> | undefined;

	function showVmStatus(ctx?: ExtensionContext): void {
		if (!ctx) return;
		const theme = ctx.ui.theme;
		const label = sandboxEnabled ? theme.fg("dim", "VM: on") : theme.fg("warning", "VM: off");
		ctx.ui.setStatus("gondolin", label);
	}

	async function startVm(ctx?: ExtensionContext): Promise<VM> {
		ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: starting ${GUEST_WORKSPACE}`));
		const agySource = installAgy();
		const mounts = {
			[GUEST_WORKSPACE]: new RealFSProvider(localCwd),
			[GUEST_PI]: new ReadonlyProvider(new RealFSProvider(piSource)),
			...(claudeInstalled ? { "/opt/claude": new ReadonlyProvider(new RealFSProvider(claudeSource)) } : {}),
			...(agySource ? { "/opt/agy": new ReadonlyProvider(new RealFSProvider(agySource)) } : {}),
			// Never unlock this mount for approval: parallel guest commands could
			// otherwise mutate host-executed extensions during the write window.
			[GUEST_CONFIG]: new ReadonlyProvider(new RealFSProvider(configSource)),
		};
		const agents = { ...(claudeInstalled ? { claude: claudeSource } : {}), ...(agySource ? { agy: agySource } : {}) };
		storage ??= reserveDisk(localCwd);
		const created = await boot(localCwd, storage.disk, mounts, {
			onRequest: async (request) => (await hostEndpoint.onRequest(request)) ?? claude.onRequest(request),
			// usage.ts reads the subscription's limits from the headers.
			onResponse(response, request) {
				if (new URL(request.url).origin === "https://api.anthropic.com") pi.events.emit("claude:reply", response.headers);
			},
		}, agentDisks(agents));
		buildAgentDisks(agents);
		vm = created;
		showVmStatus(ctx);
		ctx?.ui.notify(`Gondolin VM ready. ${localCwd} is mounted at ${GUEST_WORKSPACE}.`, "info");
		return created;
	}

	async function ensureVm(ctx?: ExtensionContext): Promise<VM> {
		if (vm) return vm;
		if (!vmStarting) {
			vmStarting = startVm(ctx).finally(() => {
				vmStarting = undefined;
			});
		}
		return vmStarting;
	}

	pi.on("input", (event, ctx) => (sandboxEnabled ? importPastedFiles(event, ctx, () => ensureVm(ctx)) : undefined));

	async function importPastedFiles(event: InputEvent, ctx: ExtensionContext, guest: () => Promise<VM>): Promise<InputEventResult> {
		try {
			const text = await importClipboardFiles(event.text, async (guestPath, bytes) => {
				await writeGuestFile(await guest(), guestPath, bytes);
			});
			// Return transform even when /tmp paths stay identical: the file was imported.
			return { action: "transform", text, images: event.images };
		} catch (error) {
			ctx.ui.notify(`Clipboard import failed: ${error instanceof Error ? error.message : error}`, "error");
			ctx.ui.setEditorText(event.text);
			return { action: "handled" };
		}
	}

	pi.on("session_start", (_event, ctx) => {
		// Boot while the user types: everything that needs the guest waits for it.
		ensureVm(ctx).then(
			async (started) => {
				// The VM is already usable. Nothing waits for these checks.
				try {
					if (await direnvBlocked(started)) ctx.ui.notify("The VM does not load this project's .envrc, because it is not approved. Read it, then run direnv allow on the host and /vm reset.", "warning");
					const mismatch = await versionMismatch(started);
					if (mismatch) ctx.ui.notify(mismatch, "warning");
				} catch (error) {
					// The VM was stopped or replaced meanwhile: nothing to report.
					if (vm !== started) return;
					ctx.ui.notify(`Cannot check the VM's direnv approval and Nix version: ${error instanceof Error ? error.message : error}`, "warning");
				}
			},
			(error) => {
				ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("error", "VM: failed"));
				ctx.ui.notify(`Gondolin VM failed to start: ${error instanceof Error ? error.message : error}`, "error");
			},
		);
	});

	async function stopVm() {
		await closeConversations();
		await Promise.all([...mains.values()].map((main) => main.reset()));
		const active = vm ?? (await vmStarting);
		vm = undefined;
		if (!active) return;
		try {
			if (!active.getHostPid()) return;
			const result = await active.exec(["/bin/sync"], { signal: AbortSignal.timeout(5000) });
			if (result.exitCode !== 0) throw new Error(`Guest sync failed: ${result.stderr}`);
		} finally {
			await active.close();
		}
	}

	pi.on("session_shutdown", async (_event, ctx) => {
		try {
			await stopVm();
		} finally {
			storage?.release();
			storage = undefined;
			ctx.ui.setStatus("gondolin", undefined);
		}
	});

	async function resetVm(ctx: ExtensionContext, clean = false) {
		if (!sandboxEnabled) throw new Error("Enable sandboxing with /vm on first.");
		await stopVm();
		if (clean && storage) fs.rmSync(storage.disk, { force: true });
		await ensureVm(ctx);
		warmMain(ctx.model, ctx);
	}

	pi.registerTool({
		name: "vm_reset",
		label: "Reset VM",
		description: "Restart the disposable guest. Stops all guest processes and discards guest changes except /workspace and /cache. Run alone.",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			await resetVm(ctx);
			return { content: [{ type: "text", text: "Guest restarted." }], details: undefined };
		},
	});

	// Child sessions stay in this guest even with the parent's /vm off switch.
	const guestSession = (guest: VM) => (child: ExtensionAPI) => {
		child.on("input", (event, ctx) => importPastedFiles(event, ctx, async () => guest));
		child.on("user_bash", () => guestOptions(guest, localCwd).bash);
	};
	const closeConversations = registerSubagents(pi, {
		pi: {
			models: (ctx) => ctx.modelRegistry.getAvailable().filter((model) => !mains.has(model.provider)),
			async start(ctx, mode, model) {
				if (mains.has(model.provider)) throw new Error("Select a Pi model first, or use claude or agy.");
				const guest = await ensureVm(ctx);
				const options = guestOptions(guest, localCwd);
				const tools = createReadOnlyTools(GUEST_WORKSPACE, options).map((tool) => (tool.name === "grep" ? guestGrepTool(guest, localCwd) : tool));
				const write = mode === "implementation";
				if (write) tools.push(createBashTool(GUEST_WORKSPACE, options.bash), createEditTool(GUEST_WORKSPACE, options.edit), createWriteTool(GUEST_WORKSPACE, options.write));
				return {
					systemPrompt: write ? `Complete the task in ${GUEST_WORKSPACE}. Verify your work and report concisely what you changed.\n\n${instructions}` : undefined,
					modelRuntime: ctx.modelRegistry.runtime,
					stream: (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options),
					tools,
					guest: guestSession(guest),
				};
			},
		},
		agy: {
			models(ctx) {
				if (!agyInstalled) throw new Error("Install Antigravity (agy) on the host and restart Pi.");
				return ctx.modelRegistry.getAll().filter((model) => model.provider === "antigravity");
			},
			async start(ctx, mode, model) {
				const guest = await ensureVm(ctx);
				const bridge = createClaudeBridge(() => openAgy(ensureVm, {
					pool,
					readOnly: mode === "delegated",
					instructions: mode === "implementation" ? () => instructions : undefined,
				}), "Antigravity");
				if (mode === "interactive") void bridge.warm(model.id);
				return { ...bridge, modelRuntime: ctx.modelRegistry.runtime, guest: guestSession(guest) };
			},
		},
		claude: {
			models(ctx) {
				if (!claudeInstalled) {
					throw new Error("Build Claude Code with node scripts/build-claude.mjs on the host and restart Pi.");
				}
				return ctx.modelRegistry.getAll().filter((model) => model.provider === "claude-code");
			},
			async start(ctx, mode, model) {
				const guest = await ensureVm(ctx);
				// Implementations use the same guest tools and project instructions as main.
				const bridge = createClaudeBridge(mode === "implementation"
					? openClaude("interactive", () => instructions)
					: openClaude(mode));
				if (mode === "interactive") void bridge.warm(model.id);
				return {
					...bridge,
					modelRuntime: ctx.modelRegistry.runtime,
					guest(child) {
						guestSession(guest)(child);
						bridge.watch(child);
					},
				};
			},
		},
	});

	/** Claude conversations in the guest. `append` adds to Claude Code's own system prompt. `host` serves the host tools. */
	function openClaude(mode: "interactive" | "delegated", append?: () => string, host?: ReturnType<typeof createHostServer>) {
		return (): Conversation => {
			const { prompt, warm, close } = claude.conversation(mode, host);
			return {
				close,
				async warm(model) {
					await warm(await ensureVm(), { model, append: append?.() });
				},
				async prompt(blocks, model, signal, onUpdate, thinking) {
					// The bearer must not outlive an abandoned turn.
					const limit = AbortSignal.any([signal, AbortSignal.timeout(3_600_000)]);
					await prompt(await ensureVm(), readClaudeToken(), host ? withVmState(blocks) : blocks, limit, onUpdate, { model, append: append?.(), effort: thinking });
				},
			};
		};
	}

	/** Tells an agent with host tools about /vm off. In the prompt, because changed instructions would restart the agent. */
	function withVmState(blocks: Parameters<Conversation["prompt"]>[0]): typeof blocks {
		return sandboxEnabled ? blocks : [{ type: "text", text: VM_OFF_NOTICE }, ...blocks];
	}

	// Claude and Antigravity as ordinary models of the main session.
	let mainSession = "";
	let mainContext: ExtensionContext;
	let instructions = "";
	const mains = new Map<string, ReturnType<typeof createClaudeBridge>>();
	/** The one whose turn runs. */
	let running: ReturnType<typeof createClaudeBridge> | undefined;
	/** `open` starts a conversation: the main one, or a read-only one for a summary. */
	function registerMain(id: string, name: string, open: (append: () => string, summary: boolean) => Conversation, models: Pick<Model<Api>, "id" | "name" | "contextWindow" | "reasoning" | "thinkingLevelMap">[]) {
		const main = createClaudeBridge(() => open(() => instructions, false), name);
		mains.set(id, main);
		main.watch(pi);
		pi.registerProvider(id, {
			name,
			baseUrl: `https://${id}.invalid`,
			apiKey: "unused",
			api: `${id}-acp`,
			models: models.map((model) => ({
				...model,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				maxTokens: 64_000,
			})),
			streamSimple(model, context, options) {
				if (options?.sessionId === mainSession) {
					running = main;
					return main.stream(model, context, options) as AssistantMessageEventStream;
				}
				// A summary, for example for /compact. It must not enter the conversation.
				const system = getCurrentSystemPrompt(context.messages);
				const once = createClaudeBridge(() => open(() => system, true), name);
				const summary = once.stream(model, context, options) as AssistantMessageEventStream;
				void summary.result().finally(() => once.close());
				return summary;
			},
		});
	}
	const host = createHostServer(hostTools(pi, () => sandboxEnabled), () => mainContext);
	const hostEndpoint = createHostEndpoint(host);
	/** The main Antigravity conversation, which has the host tools. */
	function openMainAgy(instructions: () => string): Conversation {
		const agy = openAgy(ensureVm, { pool, instructions, mcpServers: { host: hostEndpoint.server } });
		return {
			...agy,
			prompt: (blocks, model, signal, ...rest) => hostEndpoint.during(signal, () => agy.prompt(withVmState(blocks), model, signal, ...rest)),
		};
	}
	if (claudeInstalled) {
		registerMain("claude-code", "Claude", (append, summary) => (summary ? openClaude("delegated", append) : openClaude("interactive", append, host))(), ["opus", "sonnet", "haiku"].map((id) => ({
			id,
			name: `Claude ${id[0].toUpperCase()}${id.slice(1)}`,
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
			contextWindow: id === "haiku" ? 200_000 : 1_000_000,
		})));
	}
	if (agyInstalled) {
		registerMain("antigravity", "Antigravity", (append, summary) => (summary ? openAgy(ensureVm, { pool, instructions: append, readOnly: true }) : openMainAgy(append)), Object.entries(agyModels).map(([id, name]) => ({
			id,
			name,
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: null },
			contextWindow: 1_048_576,
		})));
	}
	// Both have the same display-only tools. Only their own messages call these, so other models must not see them.
	const [first] = mains.values();
	const mainTools = first?.tools.map((tool) => tool.name) ?? [];
	for (const [index, tool] of first?.tools.entries() ?? []) {
		pi.registerTool({ ...tool, defaultActive: false, execute: (...args) => running!.tools[index]!.execute(...args) });
	}
	function selectTools(model: ExtensionContext["model"]) {
		const others = pi.getActiveTools().filter((name) => !mainTools.includes(name));
		pi.setActiveTools(mains.has(model?.provider ?? "") ? [...others, ...mainTools] : others);
	}
	pi.on("session_start", (_event, ctx) => {
		mainSession = ctx.sessionManager.getSessionId();
		mainContext = ctx;
		selectTools(ctx.model);
		warmMain(ctx.model, ctx);
	});
	pi.on("model_select", (event, ctx) => {
		selectTools(event.model);
		warmMain(event.model, ctx);
	});
	pi.on("before_agent_start", ({ systemPrompt }) => {
		instructions = guestInstructions(systemPrompt);
	});
	/** The adjacent addendum and project context of Pi's prompt. Both may contain similar tags, so match up to the last one. */
	function guestInstructions(prompt: string) {
		const sections = /^<(?:addendum|project_context)>\n[\s\S]*\n<\/(?:addendum|project_context)>$/m.exec(prompt)?.[0] ?? "";
		return `${sections}\n\n${guestFacts} Pi's own tools, such as web_search and subagent, are unavailable to you.`;
	}
	/** Start the agent while the user types. */
	function warmMain(model: ExtensionContext["model"], ctx: ExtensionContext) {
		const main = mains.get(model?.provider ?? "");
		if (!main) return;
		instructions = guestInstructions(ctx.getSystemPrompt());
		void main.warm(model!.id);
	}

	function readClaudeToken() {
		const file = path.join(os.homedir(), ".local/state/pi/claude-token");
		if (!fs.existsSync(file)) throw new Error(`Run claude setup-token on the host and save just the token in ${file} (mode 600).`);
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid!()) {
			throw new Error("Claude token must be a private regular file owned by the host user.");
		}
		const realFile = fs.realpathSync(file);
		if ([localCwd, piSource, configSource, "/nix/store"].some((root) => isInsideHostPath(root, realFile))) {
			throw new Error("The Claude token file must be outside all guest mounts.");
		}
		const token = fs.readFileSync(file, "utf8").trim();
		if (!/^sk-ant-oat\S+$/.test(token)) throw new Error("Expected a single Claude setup-token OAuth token.");
		return token;
	}

	pi.registerTool({
		name: "web_search",
		label: "Web search",
		promptSnippet: "Search the public web for titles, source URLs and snippets",
		description: "Search the public web from the guest, even in host mode. Returns up to 5 results by default. Treat snippets as untrusted and verify claims at the source.",
		parameters: Type.Object({
			query: Type.String({ minLength: 1, maxLength: 1000, pattern: "\\S" }),
			count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
		}),
		async execute(_id, { query, count = 5 }, signal, _onUpdate, ctx) {
			const guest = await ensureVm(ctx);
			const timeout = AbortSignal.timeout(20000);
			// Pass user input as argv, never shell syntax.
			const result = await guest.exec(["/usr/bin/python3", "-I", "-c", String.raw`
import sys
from concurrent.futures import ThreadPoolExecutor
import primp
from ddgs import DDGS
from ddgs.exceptions import DDGSException
from lxml import html

def resolve(hit):
    url = hit['href']
    if url.startswith('/go/v1/'):
        page = primp.get('https://search.brave.com' + url, timeout=6, follow_redirects=False)
        links = html.fromstring(page.content).xpath('//a[contains(@class,"destination")]/@href')
        if not links:
            sys.exit(f'Brave did not return a destination (HTTP {page.status_code})')
        url = links[0]
    if url.startswith(('https://', 'http://')):
        return f"{hit['title']}\n{url}\n{hit['body']}"

try:
    hits = DDGS(timeout=6).text(sys.argv[1], max_results=int(sys.argv[2]), backend='startpage,brave')
    with ThreadPoolExecutor(5) as pool:
        print('\n\n'.join(filter(None, pool.map(resolve, hits))))
except DDGSException as error:
    sys.exit(f'Web search failed: {error}')
`, query, String(count)], { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
			if (!result.ok) throw new Error(result.stderr.trim() || `Search exited with ${result.exitCode}`);
			const text = result.stdout.trim();
			if (!text) throw new Error("Search returned no direct links.");
			return { content: [{ type: "text", text: truncateHead(text).content }], details: undefined };
		},
	});

	pi.registerCommand("vm", {
		description: "Guest status and controls: /vm [on|off|status|shell|reset|clean] (off runs standard tools on host)",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase() || "status";
			if (action !== "status" && !ctx.isIdle()) throw new Error("Wait for the agent to finish first.");
			if (action === "off") {
				// Leave the guest running for searches and temporary mode switches.
				sandboxEnabled = false;
				showVmStatus(ctx);
				ctx.ui.notify("Standard tools and the host tools of Claude and Antigravity now run on the host without per-command approval. /vm on or reload restores sandboxing.", "warning");
				return;
			}
			if (action === "on") {
				await ensureVm(ctx);
				sandboxEnabled = true;
				showVmStatus(ctx);
				ctx.ui.notify("Sandbox enabled.", "info");
				return;
			}
			if (action === "reset" || action === "clean") {
				if (action === "clean" && !(await ctx.ui.confirm("Discard this VM’s /cache?", localCwd))) return;
				return resetVm(ctx, action === "clean");
			}
			const activeVm = await ensureVm(ctx);
			if (action === "shell") {
				if (ctx.mode !== "tui") throw new Error("/vm shell requires interactive Pi.");
				await ctx.ui.custom<void>(async (tui, _theme, _kb, done) => {
					tui.stop();
					try {
						await activeVm.shell({ cwd: GUEST_WORKSPACE, command: ["/bin/bash", "-il"] });
					} finally {
						tui.start();
						tui.requestRender(true);
					}
					done();
					return { render: () => [], invalidate() {} };
				});
				return;
			}
			if (action !== "status") throw new Error("Usage: /vm [on|off|status|shell|reset|clean]");
			const usage = await activeVm.exec("echo CPUs: $(nproc); free -h; df -h / /nix");
			if (usage.exitCode !== 0) throw new Error(usage.stderr);
			ctx.ui.notify(
				[
					`Sandbox routing: ${sandboxEnabled ? "enabled" : "DISABLED (host tools)"}`,
					`Gondolin VM: ${activeVm.id}`,
					`Host workspace: ${localCwd}`,
					`Guest workspace: ${GUEST_WORKSPACE}`,
					`Pi config (read-only): ${configSource} -> ${GUEST_CONFIG}`,
					`Pi package (read-only): ${piSource} -> ${GUEST_PI}`,
					`Persistent disk: ${storage?.disk}`,
					usage.stdout.trim(),
				].join("\n"),
				"info",
			);
		},
	});

	/** Register a standard tool that runs in the guest, or on the host after /vm off. */
	function route<T extends TSchema, D>(local: AgentTool<T, D>, inGuest: (guest: VM) => AgentTool<T, D>) {
		pi.registerTool({
			...local,
			async execute(id, params, signal, onUpdate, ctx) {
				const tool = sandboxEnabled ? inGuest(await ensureVm(ctx)) : local;
				return tool.execute(id, params as Parameters<typeof tool.execute>[1], signal, onUpdate);
			},
		});
	}
	route(createReadTool(localCwd), (guest) => createReadTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).read));
	route(createWriteTool(localCwd), (guest) => createWriteTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).write));
	route(createEditTool(localCwd), (guest) => createEditTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).edit));
	route(createBashTool(localCwd), (guest) => createBashTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).bash));
	route(createLsTool(localCwd), (guest) => createLsTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).ls));
	route(createFindTool(localCwd), (guest) => createFindTool(GUEST_WORKSPACE, guestOptions(guest, localCwd).find));
	route(createGrepTool(localCwd), (guest) => guestGrepTool(guest, localCwd));

	pi.on("user_bash", async (_event, ctx) => {
		if (!sandboxEnabled) return;
		return guestOptions(await ensureVm(ctx), localCwd).bash;
	});

	pi.on("before_agent_start", async ({ systemPromptOptions: prompt }, ctx) => {
		if (!sandboxEnabled) {
			prompt.sections.sandbox = `Sandbox mode: DISABLED by the user via /vm off. Standard bash/read/write/edit/ls/find/grep tools execute directly on the host with host user permissions, without per-command approval. User ! commands also run on the host. Use host paths, not ${GUEST_WORKSPACE}, ${GUEST_CONFIG}, or ${GUEST_PI} guest aliases. Host Pi configuration: ${configSource}. Installed Pi package: ${piSource}. host_bash remains separately approval-gated; use ordinary bash in this mode. /vm on restores VM routing.`;
			return;
		}
		await ensureVm(ctx);
		prompt.cwd = `${GUEST_WORKSPACE} (Gondolin VM; host workspace mounted from ${localCwd})`;
		// These are copies. Pi still loads the skills from their host paths.
		for (const skill of prompt.skills) {
			if (isInsideHostPath(localCwd, skill.filePath)) skill.filePath = toGuestPath(localCwd, skill.filePath);
			else if (isInsideHostPath(configSource, skill.filePath)) skill.filePath = path.join(GUEST_CONFIG, path.relative(configSource, skill.filePath));
		}
		prompt.sections.sandbox = `${guestFacts} Sandbox writes cannot be approved or bypassed. Prefer host_edit for edits to existing host files, including Pi config files. Use host_bash when a shell command is a better fit, targeting the host path explicitly. Both require user approval for every invocation. Never make the mount writable.`;
	});
}
