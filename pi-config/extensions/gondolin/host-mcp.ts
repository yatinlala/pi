// Offer the host tools to Claude as an MCP server. Its requests arrive over the ACP connection to the guest.
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GUEST_WORKSPACE } from "./paths.ts";

/** Precedes each prompt while the VM is off. The server's instructions refer to it. */
export const VM_OFF_NOTICE = "[VM off] The user ran /vm off: host_bash and host_edit run without approval. Run commands with host_bash. Your own tools still run in the VM.";

/** An `mcp/message` request. Everything is wire input from the guest. */
type Request = { method: string; params?: { name?: unknown; arguments?: unknown } };

/** Answers MCP requests. `signal` is that of the running turn: without one, no tool runs. */
export function createHostServer(tools: ToolDefinition[], context: () => ExtensionContext) {
	return async ({ method, params }: Request, signal?: AbortSignal) => {
		switch (method) {
			case "server/discover":
				return {
					result: {
						resultType: "complete",
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
						serverInfo: { name: "host", version: "1" },
						instructions: `These tools act on the host, outside your VM, and the user approves every call. Use them only for what the VM cannot do. Neither applies while the user's messages start with [VM off]: then run commands with host_bash. Use host paths in both tools. Commands start in ${process.cwd()}, which is ${GUEST_WORKSPACE} in the VM.`,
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
				try {
					if (!signal) throw new Error("Host tools work only during a turn.");
					const id = crypto.randomUUID();
					const args = validateToolArguments(tool, { type: "toolCall", id, name: tool.name, arguments: (params?.arguments ?? {}) as ToolCall["arguments"] });
					const { content } = await tool.execute(id, args, signal, undefined, context() as Parameters<typeof tool.execute>[4]);
					return { result: { resultType: "complete", content } };
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					return { result: { resultType: "complete", content: [{ type: "text", text }], isError: true } };
				}
			}
			default:
				return { error: { code: -32601, message: "Method not found" } };
		}
	};
}
