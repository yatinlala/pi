// Load the real tab host, registry and Claude bridge with a scripted ACP server. Used by check-tabs.mjs only.
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createClaudeBridge } from "../extensions/gondolin/bridge.ts";
import { registerSubagents } from "../extensions/gondolin/subagents.ts";

const events = ["SIGTERM", "SIGHUP", "SIGTSTP", "uncaughtException", "exit"] as const;

export default async function probe(pi: ExtensionAPI) {
	const url = process.env.PI_TAB_PROBE;
	if (!url) throw new Error("Run node pi-config/tests/check-tabs.mjs");
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerProvider("claude-code", {
		baseUrl: "https://claude.invalid",
		apiKey: "unused",
		api: "claude-acp",
		models: [
			{
				id: "opus",
				name: "Claude Opus",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 1000,
			},
		],
	});
	const closeAll = registerSubagents(pi, {
		pi: {
			models: () => [],
			async start() {
				throw new Error("Not scripted");
			},
		},
		agy: {
			models: () => [],
			async start() {
				throw new Error("Not scripted");
			},
		},
		claude: {
			models: () => [modelRuntime.getModel("claude-code", "opus")!],
			start: async () => ({
				...createClaudeBridge(() => ({ warm: async () => {}, close: async () => {}, prompt: async (prompt, _model, signal, onUpdate) => {
					const response = await fetch(`${url}/acp`, { method: "POST", body: JSON.stringify(prompt), signal });
					let rest = "";
					const decoder = new TextDecoder();
					for await (const chunk of response.body!) {
						const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
						rest = lines.pop()!;
						for (const line of lines) onUpdate(JSON.parse(line));
					}
				} })),
				modelRuntime,
				guest: (child) => {
					child.on("user_bash", () => ({
						operations: {
							async exec(command, _cwd, { onData }) {
								onData(Buffer.from(`GUEST_ONLY ${command}`));
								return { exitCode: 0 };
							},
						},
					}));
				},
			}),
		},
	});
	pi.registerCommand("listeners", {
		description: "Report process listeners",
		async handler(_args, ctx) {
			const counts = [
				...events.map((name) => process.listenerCount(name)),
				...["data", "error"].map((name) => process.stdin.listenerCount(name)),
				...["resize", "error"].map((name) => process.stdout.listenerCount(name)),
			];
			ctx.ui.notify(`LISTENERS=${counts.join(",")};`);
		},
	});
	pi.registerCommand("reset", { description: "Stop the pretend VM", handler: closeAll });
	pi.on("session_shutdown", async () => {
		await closeAll();
		await fetch(`${url}/shutdown`);
	});
}
