// Claude retains its transcript in the guest. Each process gets a new bearer, which works only during a turn.
import { randomBytes } from "node:crypto";
import { startAcp } from "./acp.mjs";

const tools = ["Read", "Glob", "Grep"];
const defaults = { settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false };
// Plan mode needs an approval that this client never gives.
const native = { ...defaults, disallowedTools: ["EnterPlanMode"] };
const readOnly = {
	...defaults,
	tools,
	allowedTools: tools,
	maxTurns: 10,
	extraArgs: { restricted: null, "disable-slash-commands": null, "no-chrome": null },
};

// ACP kinds of ordinary guest tools. Mode switches and unknown requests stay denied.
const guestKinds = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch"]);
export const allowGuestTool = (toolCall) => guestKinds.has(toolCall?.kind);

/** Runs one turn at a time and keeps one process: a guest has little memory and no swap. */
export function createClaudeRunner() {
	/** The running turn. The real token is usable only while it is set. */
	let active;
	/** The process of the conversation that ran last. */
	let live;

	let stopping = Promise.resolve();

	/** Resolves when no earlier process can still write its transcript. */
	function stopLive() {
		if (live) stopping = live.agent.stop();
		live = undefined;
		return stopping;
	}
	return {
		onRequest(request) {
			if (!live || request.headers.get("authorization") !== live.bearer) return;
			const url = new URL(request.url);
			if (
				!active ||
				active.signal.aborted ||
				request.method !== "POST" ||
				url.origin !== "https://api.anthropic.com" ||
				url.pathname !== "/v1/messages" ||
				(url.search && url.search !== "?beta=true") ||
				(request.headers.has("host") && request.headers.get("host") !== url.host)
			)
				return new Response(null, { status: 403 });
			request.headers.set("authorization", `Bearer ${active.token}`);
			return request;
		},
		conversation(mode = "delegated") {
			const interactive = mode === "interactive";
			const home = `/tmp/claude-${randomBytes(16).toString("hex")}`;
			const conversation = { prompt, warm, close };
			let sessionId;

			function start(vm, model, append) {
				const placeholder = randomBytes(32).toString("hex");
				const argv = [
					"/usr/bin/env",
					...(interactive ? [] : ["-i", "PATH=/usr/bin:/bin", `HOME=${home}`]),
					`CLAUDE_CONFIG_DIR=${home}/.claude`,
					"NODE_EXTRA_CA_CERTS=/run/gondolin/ca-certificates.crt",
					"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
					"CLAUDE_CODE_EXECUTABLE=/opt/claude/claude",
					`CLAUDE_CODE_OAUTH_TOKEN=${placeholder}`,
					// A login shell loads the project's approved direnv environment, as in Pi's bash tool.
					...(interactive ? ["/bin/bash", "-lc", "exec /opt/claude/claude-agent-acp"] : ["/opt/claude/claude-agent-acp"]),
				];
				const metadata = {
					claudeCode: {
						options: { ...(interactive ? native : readOnly), model },
						emitRawSDKMessages: [{ type: "system", subtype: "api_retry" }],
					},
					...(append ? { systemPrompt: { append } } : {}),
				};
				const agent = startAcp(vm, argv, { resume: sessionId, metadata, permission: interactive ? allowGuestTool : undefined });
				return { conversation, model, append, agent, bearer: `Bearer ${placeholder}` };
			}
			const reusable = (model, append) =>
				live?.conversation === conversation && live.agent.alive && live.model === model && live.append === append;
			/** `append` adds to Claude Code's own system prompt. It and the model are fixed for a process, `effort` is not. */
			async function prompt(vm, token, blocks, signal, onUpdate, /** @type {{ model?: string, append?: string, effort?: string }} */ { model = "opus", append, effort } = {}) {
				if (!token || !blocks.length) throw new Error("Claude requires a token and a prompt");
				if (active) throw new Error("Claude is already running in another conversation.");
				signal.throwIfAborted();
				active = { token, signal };
				try {
					if (!reusable(model, append)) {
						await stopLive();
						signal.throwIfAborted();
						live = start(vm, model, append);
					}
					const { agent } = live;
					try {
						await agent.prompt(blocks, signal, onUpdate, { effort });
					} finally {
						sessionId = agent.sessionId;
					}
				} finally {
					active = undefined;
				}
			}
			/** Start the process before the next prompt, unless a turn runs or another conversation has the process. */
			async function warm(vm, { model, append }) {
				if (active || (live && live.conversation !== conversation) || reusable(model, append)) return;
				await stopLive();
				if (active || live) return;
				live = start(vm, model, append);
				live.agent.warm();
			}
			/** End this conversation's process. */
			async function close() {
				await (live?.conversation === conversation ? stopLive() : stopping);
			}
			return conversation;
		},
	};
}
