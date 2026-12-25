// Linux host: bun scripts/check-gondolin-claude.mjs. Requires a Pi build and the pi-dev:nix image.
import assert from "node:assert/strict";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	RealFSProvider,
	ReadonlyProvider,
	VM,
} from "../pi-config/extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js";
import { createClaudeBridge } from "../pi-config/extensions/gondolin/bridge.ts";
import { createClaudeRunner } from "../pi-config/extensions/gondolin/claude.mjs";
import { createRuntime } from "../pi-config/extensions/gondolin/subagents.ts";

const runner = createClaudeRunner();
const token = "dummy-not-a-credential";
let placeholder;
let sawHistory = false;
let turn = 0;
let requestedWrite = false;
let effort;
const assets = resolve(process.argv[2] ?? "pi-config/build/claude");
const workspace = await mkdtemp(join(tmpdir(), "claude-smoke-"));
process.env.PI_CODING_AGENT_DIR = join(workspace, "pi");
try {
	await mkdir(join(workspace, ".claude"));
	await writeFile(
		join(workspace, ".claude/settings.json"),
		JSON.stringify({
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch /workspace/hook-ran" }] }] },
		}),
	);
	const vm = await VM.create({
		sandbox: { imagePath: "pi-dev:nix", vmm: "qemu", machineType: "microvm", autoRestart: false },
		memory: "4G",
		tmpfs: {},
		vfs: {
			mounts: {
				"/workspace": new RealFSProvider(workspace),
				"/opt/claude": new ReadonlyProvider(new RealFSProvider(assets)),
			},
		},
		httpHooks: {
			// Never forward a model request.
			async onRequest(request) {
				const bearer = request.headers.get("authorization");
				const result = runner.onRequest(request);
				if (result !== request) return new Response(null, { status: 403 });
				assert.match(bearer, /^Bearer [a-f0-9]{64}$/);
				assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
				assert.equal(request.headers.has("x-api-key"), false);
				const body = await request.json();
				if (body.tools?.length) {
					effort = body.output_config?.effort;
					assert.match(body.model, turn === 4 ? /^claude-sonnet-/ : /^claude-opus-/);
					assert.match(JSON.stringify(body.system), /APPENDED_RULES/);
					console.log(`Claude turn ${turn}: ${body.model}`);
					const names = body.tools.map((tool) => tool.name);
					assert.ok(names.includes("Read"));
					if (turn >= 3) {
						for (const name of ["Bash", "Write", "Edit"]) assert.ok(names.includes(name), name);
						if (!requestedWrite) {
							requestedWrite = true;
							return reply("", true);
						}
						return reply("WRITE_OK");
					}
					assert.ok(names.every((name) => ["Glob", "Grep", "Read", "DeferredToolPlaceholder"].includes(name)));
					if (turn === 2) sawHistory = JSON.stringify(body.messages).includes("FIRST_MARKER");
					placeholder = bearer;
				}
				return reply(turn === 1 ? "FIRST_MARKER" : "SECOND_OK");
			},
		},
	});
	try {
		const writable = await vm.exec(["/bin/sh", "-c", "touch /opt/claude/write-probe"]);
		assert.match(writable.stderr, /read-only|permission denied/i);
		const delegated = await open(vm, "delegated");
		turn = 1;
		assert.equal(await ask(delegated, "First question"), "FIRST_MARKER");
		assert.equal(effort, "medium");
		delegated.session.setThinkingLevel("high");
		const first = placeholder;
		assert.ok(first);
		turn = 2;
		assert.equal(await ask(delegated, "Follow up"), "SECOND_OK");
		assert.ok(sawHistory);
		assert.equal(placeholder, first);
		assert.equal(effort, "high", "a new level applies without a new process");
		const replay = new Request("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: placeholder },
		});
		assert.equal(runner.onRequest(replay).status, 403);
		assert.equal(replay.headers.get("authorization"), placeholder);
		console.log("PASS: restricted Claude kept one process, whose bearer is refused between turns");

		const interactive = await open(vm, "interactive");
		for (turn of [3, 4]) {
			requestedWrite = false;
			assert.equal(await ask(interactive, `Write probe${turn}.txt`), "WRITE_OK");
			assert.equal(await readFile(join(workspace, `probe${turn}.txt`), "utf8"), "WORKSPACE_MARKER");
			const { messages } = interactive.session;
			const results = messages.filter((message) => message.role === "toolResult");
			assert.equal(results.length, turn - 2);
			assert.equal(results.at(-1).toolName, "claude_write");
			assert.equal(results.at(-1).isError, false);
			assert.match(results.at(-1).content[0].text, /created successfully/);
		}
		// The proxy tools must not have written the guest path on the host.
		assert.equal(existsSync("/workspace/probe3.txt"), false);
		assert.equal(existsSync(join(workspace, "hook-ran")), false);
		await Promise.all([delegated.dispose(), interactive.dispose()]);
		console.log("PASS: native Pi sessions showed guest writes from new and resumed Claude turns");
	} finally {
		await vm.close();
	}
} finally {
	await rm(workspace, { recursive: true, force: true });
}

/** The same Pi session that a tab shows. */
async function open(vm, mode) {
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const model = { id: "opus", name: "Opus", reasoning: true, thinkingLevelMap: { off: null, max: "max" }, input: ["text"], contextWindow: 1e6, maxTokens: 1000 };
	modelRuntime.registerProvider("claude-code", {
		baseUrl: "https://claude.invalid",
		apiKey: "unused",
		api: "claude-acp",
		models: [{ ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
	const bridge = createClaudeBridge(() => {
		const { prompt: run, close } = runner.conversation(mode);
		const prompt = (prompt, _model, signal, onUpdate, effort) =>
			run(vm, token, prompt, AbortSignal.any([signal, AbortSignal.timeout(45_000)]), onUpdate, {
				// A main session can change Claude's model between turns.
				model: turn === 4 ? "sonnet" : "opus",
				append: "APPENDED_RULES",
				effort,
			});
		return { prompt, close };
	});
	const setup = { ...bridge, model: modelRuntime.getModel("claude-code", "opus"), modelRuntime };
	return createRuntime(workspace, "medium", setup, () => {});
}

async function ask({ session }, text) {
	await session.prompt(text);
	const { content, stopReason, errorMessage } = session.messages.at(-1);
	assert.equal(stopReason, "stop", errorMessage);
	return content.map((block) => block.text).join("");
}

function reply(text, write = false) {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_dummy",
				type: "message",
				role: "assistant",
				model: "dummy",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: write
				? { type: "tool_use", id: `toolu_probe_${turn}`, name: "Write", input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: write
				? {
						type: "input_json_delta",
						partial_json: JSON.stringify({
							file_path: `/workspace/probe${turn}.txt`,
							content: "WORKSPACE_MARKER",
						}),
					}
				: { type: "text_delta", text },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: write ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 3 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
