// Claude retains its transcript in the guest. Each process gets a new bearer, which works only during a turn.
import { randomBytes } from "node:crypto";
import { startAcp } from "./acp.mjs";
import { createIdlePool } from "./idle.mjs";

const tools = ["Read", "Glob", "Grep"];
const defaults = { settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false };
// Plan mode needs an approval that this client never gives.
const native = { ...defaults, disallowedTools: ["EnterPlanMode"] };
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
		conversation(mode = "delegated") {
			const interactive = mode === "interactive";
			const home = `/tmp/claude-${randomBytes(16).toString("hex")}`;
			/** `turn` is the running turn and `live` the process. */
			const state = { turn: undefined, live: undefined };
			/** The session to resume, once it has a turn. */
			let sessionId;
			let stopping = Promise.resolve();

			/** Resolves when no earlier process can still write the transcript. Never rejects. */
			function stop() {
				if (state.live) {
					bearers.delete(state.live.bearer);
					stopping = state.live.agent.stop();
				}
				state.live = undefined;
				return stopping;
			}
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
				state.live = { model, append, agent, bearer: `Bearer ${placeholder}` };
				bearers.set(state.live.bearer, state);
			}
			const reusable = (model, append) => state.live?.agent.alive && state.live.model === model && state.live.append === append;
			return {
				/** `append` adds to Claude Code's own system prompt. It and the model are fixed for a process, `effort` is not. */
				async prompt(vm, token, blocks, signal, onUpdate, /** @type {{ model?: string, append?: string, effort?: string }} */ { model = "opus", append, effort } = {}) {
					if (!token || !blocks.length) throw new Error("Claude requires a token and a prompt");
					if (state.turn) throw new Error("Claude is already running in this conversation.");
					signal.throwIfAborted();
					state.turn = { token, signal };
					pool.remove(stop);
					try {
						if (!reusable(model, append)) {
							await stop();
							signal.throwIfAborted();
							start(vm, model, append);
						}
						const { agent } = state.live;
						try {
							await agent.prompt(blocks, signal, onUpdate, { effort });
						} finally {
							sessionId = agent.sessionId;
						}
					} finally {
						state.turn = undefined;
						if (state.live?.agent.alive) pool.add(stop);
					}
				},
				/** Start the process before the next prompt. */
				async warm(vm, { model, append }) {
					if (state.turn || reusable(model, append)) return;
					await stop();
					if (state.turn || state.live) return;
					start(vm, model, append);
					state.live.agent.warm();
					pool.add(stop);
				},
				/** End this conversation's process. */
				async close() {
					pool.remove(stop);
					await stop();
				},
			};
		},
	};
}
