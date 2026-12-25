// Claude retains its transcript in the guest. Each turn gets a new bearer.
import { randomBytes } from "node:crypto";
import { promptAcp } from "./acp.mjs";

const tools = ["Read", "Glob", "Grep"];
const defaults = { settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false };
// Plan mode needs an approval that this client never gives.
const native = { claudeCode: { options: { ...defaults, disallowedTools: ["EnterPlanMode"] } } };
const readOnly = {
	claudeCode: {
		options: {
			...defaults,
			tools,
			allowedTools: tools,
			maxTurns: 10,
			extraArgs: { restricted: null, "disable-slash-commands": null, "no-chrome": null },
		},
	},
};

// ACP kinds of ordinary guest tools. Mode switches and unknown requests stay denied.
const guestKinds = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch"]);
const allowGuestTool = (toolCall) => guestKinds.has(toolCall?.kind);

export function createClaudeRunner() {
	let active;
	return {
		onRequest(request) {
			if (!active || active.signal.aborted || request.headers.get("authorization") !== active.bearer) return;
			const url = new URL(request.url);
			if (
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
			const session = {};
			// `append` adds to Claude Code's own system prompt.
			return async (vm, token, prompt, signal, onUpdate, /** @type {{ model?: string, append?: string }} */ { model = "opus", append } = {}) => {
				const { options } = (interactive ? native : readOnly).claudeCode;
				const metadata = {
					claudeCode: { options: { ...options, model } },
					...(append ? { systemPrompt: { append } } : {}),
				};
				if (!token || !prompt.length) throw new Error("Claude requires a token and a prompt");
				if (active) throw new Error("Claude is already running in another conversation.");
				signal.throwIfAborted();
				const placeholder = randomBytes(32).toString("hex");
				const lease = { bearer: `Bearer ${placeholder}`, token, signal };
				active = lease;
				try {
					await promptAcp(
						vm,
						[
							"/usr/bin/env",
							...(interactive ? [] : ["-i", "PATH=/usr/bin:/bin", `HOME=${home}`]),
							`CLAUDE_CONFIG_DIR=${home}/.claude`,
							"NODE_EXTRA_CA_CERTS=/run/gondolin/ca-certificates.crt",
							"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
							"CLAUDE_CODE_EXECUTABLE=/opt/claude/claude",
							`CLAUDE_CODE_OAUTH_TOKEN=${placeholder}`,
							// A login shell loads the project's approved direnv environment, as in Pi's bash tool.
							...(interactive ? ["/bin/bash", "-lc", "exec /opt/claude/claude-agent-acp"] : ["/opt/claude/claude-agent-acp"]),
						],
						session,
						metadata,
						prompt,
						signal,
						onUpdate,
						interactive ? allowGuestTool : undefined,
						() => {
							if (active === lease) active = undefined;
						},
					);
				} finally {
					if (active === lease) active = undefined;
				}
			};
		},
	};
}
