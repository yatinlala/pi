// Offer the host tools to Claude and Antigravity as an MCP server. Claude's requests arrive over its ACP connection to the guest, Antigravity's over HTTP.
import { randomBytes } from "node:crypto";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GUEST_WORKSPACE } from "./paths.ts";

/** Tells Claude and Antigravity the mode: before each prompt unless it is "on", and with the next result after a switch during a turn. The server's instructions refer to them. */
export const VM_NOTICES = {
	on: "[VM on] The user ran /vm on: use your own tools in the VM again. The user approves every host_bash and host_edit call, so use them only for what the VM cannot do.",
	off: "[VM off] The user ran /vm off: host_bash and host_edit run without approval. Run commands with host_bash. Your own tools still run in the VM.",
	auto: "[VM auto] The user ran /vm auto: an automatic reviewer checks host_bash and host_edit, and asks the user about what it does not allow. Run commands with host_bash. If one is denied, do not work around it. Your own tools still run in the VM.",
};

/** An MCP request. Everything is wire input from the guest. */
type McpRequest = { method: string; params?: { name?: unknown; arguments?: unknown } };

/** Answers MCP requests. `signal` is that of the running turn: without one, no tool runs. `notice` can add a text to a result. */
export function createHostServer(tools: ToolDefinition[], context: () => ExtensionContext, notice: () => string | undefined = () => undefined) {
	return async ({ method, params }: McpRequest, signal?: AbortSignal) => {
		switch (method) {
			case "server/discover":
				return {
					result: {
						resultType: "complete",
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
						serverInfo: { name: "host", version: "1" },
						instructions: `host_bash and host_edit act on the host, outside your VM, and the user approves every call. Use them only for what the VM cannot do. Neither applies after [VM off] or [VM auto] at the start of the user's message or in a tool result: then run commands with host_bash. Use host paths in both tools. Commands start in ${process.cwd()}, which is ${GUEST_WORKSPACE} in the VM. subagent runs other agents in your VM and needs no approval. The result of a background one arrives as a message when your turn ends.`,
						ttlMs: 0,
						cacheScope: "private",
					},
				};
			case "tools/list":
				return {
					result: {
						resultType: "complete",
						tools: tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })),
						ttlMs: 0,
						cacheScope: "private",
					},
				};
			case "tools/call": {
				const tool = tools.find(({ name }) => name === params?.name);
				if (!tool) return { error: { code: -32602, message: "Unknown tool" } };
				const reply = (content: unknown[], isError?: boolean) => {
					const text = notice();
					return { result: { resultType: "complete", content: text ? [...content, { type: "text", text }] : content, isError } };
				};
				try {
					if (!signal) throw new Error("Host tools work only during a turn.");
					const id = crypto.randomUUID();
					const args = validateToolArguments(tool, { type: "toolCall", id, name: tool.name, arguments: (params?.arguments ?? {}) as ToolCall["arguments"] });
					const { content, isError } = await tool.execute(id, args, signal, undefined, context() as Parameters<typeof tool.execute>[4]);
					return reply(content, isError);
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					return reply([{ type: "text", text }], true);
				}
			}
			default:
				return { error: { code: -32601, message: "Method not found" } };
		}
	};
}

/**
 * Serves `host` over HTTP, for an agent without MCP over ACP. Gondolin passes the guest's requests to `onRequest`
 * on the host, so the URL needs no port and nothing outside the guest can reach it.
 */
export function createHostEndpoint(host: ReturnType<typeof createHostServer>) {
	const url = "https://pi-host.invalid/mcp";
	const authorization = `Bearer ${randomBytes(32).toString("hex")}`;
	// As long as Claude's: a tool waits for the user.
	const timeoutSeconds = 3600;
	let turn: AbortSignal | undefined;
	return {
		/** For the agent's mcp_config.json. */
		server: { serverUrl: url, headers: { Authorization: authorization }, timeoutSeconds },
		/** Answers a request to the server. Undefined for any other URL. */
		async onRequest(request: Request): Promise<Response | undefined> {
			if (request.url !== url) return undefined;
			if (request.headers.get("authorization") !== authorization) return new Response(null, { status: 403 });
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const { id, ...message } = (await request.json()) as McpRequest & { id?: unknown };
			// A notification.
			if (id === undefined) return new Response(null, { status: 202 });
			// Ends before the agent gives up, so that a late approval does not run a command that the agent believes failed.
			const signal = turn && AbortSignal.any([turn, AbortSignal.timeout((timeoutSeconds - 10) * 1000)]);
			return Response.json({ jsonrpc: "2.0", id, ...(await host(message, signal)) });
		},
		/** Lets the tools run during `run`. Its end also closes their dialogs. */
		async during(signal: AbortSignal, run: () => Promise<void>) {
			const ended = new AbortController();
			turn = AbortSignal.any([signal, ended.signal]);
			try {
				await run();
			} finally {
				turn = undefined;
				ended.abort();
			}
		},
	};
}
