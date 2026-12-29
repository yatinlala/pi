// Claude retains its transcript in the guest. Each process gets a new bearer, which works only during a turn.
import { randomBytes } from "node:crypto";
import { startAcp } from "./acp.mjs";
import { createAgentProcess, createIdlePool } from "./idle.mjs";

const tools = ["Read", "Glob", "Grep"];
const defaults = { settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false };
// Plan mode needs an approval that this client never gives.
// The host tools ask the user themselves.
const native = { ...defaults, disallowedTools: ["EnterPlanMode"], allowedTools: ["mcp__host"] };
const readOnly = {
	...defaults,
	tools,
	allowedTools: tools,
	extraArgs: { restricted: null, "disable-slash-commands": null, "no-chrome": null },
};

// ACP kinds of ordinary guest tools. Mode switches and unknown requests stay denied.
const guestKinds = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch"]);
export const allowGuestTool = (toolCall) => guestKinds.has(toolCall?.kind);

/** Runs one process for each conversation, so conversations work at the same time. `pool` stops the idle ones when there are many. */
export function createClaudeRunner(pool = createIdlePool()) {
	/** The conversations with a process, by its bearer. The real token is usable only while the conversation has a `turn`. */
	const bearers = new Map();
	return {
		onRequest(request) {
			const state = bearers.get(request.headers.get("authorization"));
			if (!state) return;
			const { turn } = state;
			const url = new URL(request.url);
			if (
				!turn ||
				turn.signal.aborted ||
				request.method !== "POST" ||
				url.origin !== "https://api.anthropic.com" ||
				url.pathname !== "/v1/messages" ||
				(url.search && url.search !== "?beta=true") ||
				(request.headers.has("host") && request.headers.get("host") !== url.host)
			)
				return new Response(null, { status: 403 });
			request.headers.set("authorization", `Bearer ${turn.token}`);
			return request;
		},
		/** `host` serves the host tools, if the conversation has them. */
		conversation(mode = "delegated", host) {
			const interactive = mode === "interactive";
			const home = `/tmp/claude-${randomBytes(16).toString("hex")}`;
			/** `turn` is the running turn. */
			const state = { turn: undefined };
			let bearer;
			const agent = createAgentProcess(pool, (session, vm, model, append) => {
				const placeholder = randomBytes(32).toString("hex");
				const argv = [
					"/usr/bin/env",
					...(interactive ? [] : ["-i", "PATH=/usr/bin:/bin", `HOME=${home}`]),
					`CLAUDE_CONFIG_DIR=${home}/.claude`,
					"NODE_EXTRA_CA_CERTS=/run/gondolin/ca-certificates.crt",
					"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
					// As long as a turn: a host tool waits for the user or a subagent. Without the second one Claude gives up
					// after five silent minutes, and a later approval runs a command that Claude believes failed.
					"MCP_TOOL_TIMEOUT=3600000",
					"CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0",
					"CLAUDE_CODE_EXECUTABLE=/opt/claude/claude",
					`CLAUDE_CODE_OAUTH_TOKEN=${placeholder}`,
					// A login shell loads the project's approved direnv environment, as in Pi's bash tool.
					...(interactive ? ["/bin/bash", "-lc", "exec /opt/claude/claude-agent-acp"] : ["/opt/claude/claude-agent-acp"]),
				];
				const metadata = {
					claudeCode: {
						options: { ...(interactive ? native : readOnly), model },
						// The adapter drops these. They are all that Claude sends while it thinks or waits.
						emitRawSDKMessages: ["api_retry", "status", "thinking_tokens", "background_tasks_changed"].map((subtype) => ({ type: "system", subtype })),
					},
					...(append ? { systemPrompt: { append } } : {}),
				};
				bearers.delete(bearer);
				bearer = `Bearer ${placeholder}`;
				bearers.set(bearer, state);
				return startAcp(vm, argv, { resume: session, metadata, permission: interactive ? allowGuestTool : undefined, host });
			});
			return {
				/** `append` adds to Claude Code's own system prompt. */
				prompt(vm, token, blocks, signal, onUpdate, /** @type {{ model?: string, append?: string, effort?: string }} */ { model = "opus", append, effort } = {}) {
					return agent.run([vm, model, append], async (process) => {
						state.turn = { token, signal };
						try {
							await process.prompt(blocks, signal, onUpdate, { effort });
						} finally {
							state.turn = undefined;
						}
					});
				},
				/** Start the process before the next prompt. */
				warm: (vm, { model, append }) => agent.warm([vm, model, append]),
				/** End this conversation's process. */
				async close() {
					state.turn = undefined;
					await agent.close();
					bearers.delete(bearer);
				},
			};
		},
	};
}
