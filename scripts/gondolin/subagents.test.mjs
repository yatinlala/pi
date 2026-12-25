// Run with bun test scripts/gondolin/subagents.test.mjs
import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { registerSubagents } from "../../pi-config/extensions/gondolin/subagents.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const answer = (text) => fauxAssistantMessage(text);
/** A reply that ends with `pending`, or when its turn is cancelled. */
const wait = (pending, turns) => (_context, options) => {
	turns?.push(options.signal);
	return Promise.race([
		pending.promise.then(answer),
		new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")))),
	]);
};

async function harness(replies, tools = []) {
	const core = createFauxCore({});
	core.setResponses(replies);
	const { id, name, ...rest } = core.getModel();
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerProvider("faux", { baseUrl: "https://faux.invalid", apiKey: "x", api: rest.api, models: [{ ...rest, id, name }] });
	const messages = [];
	const delivered = Promise.withResolvers();
	const commands = {};
	const handlers = {};
	const opened = new Map();
	let tool;
	const modes = [];
	const setup = async (_ctx, mode) => {
		modes.push(mode);
		return { model: modelRuntime.getModel("faux", id), modelRuntime, stream: core.streamSimple, tools };
	};
	const closeAll = registerSubagents(
		{
			on: (name, handler) => (handlers[name] = handler),
			events: { on() {} },
			registerTool: (definition) => (tool = definition),
			registerCommand: (key, { handler }) => (commands[key] = handler),
			sendMessage(message, options) {
				messages.push(message.content);
				assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
				delivered.resolve(message.content);
			},
		},
		{ pi: setup, claude: setup },
		{
			bindKeys() {},
			update() {},
			has: (key) => opened.has(key),
			select() {},
			detach() {},
			async open(_ctx, key, runtime) {
				opened.set(key, runtime);
			},
			async close(key) {
				const runtime = opened.get(key);
				opened.delete(key);
				await runtime.dispose();
			},
		},
	);
	const ctx = {
		mode: "tui",
		cwd: agentDir,
		model: { id: "local" },
		thinkingLevel: "off",
		hasUI: false,
		ui: { notify() {}, setWidget() {} },
	};
	handlers.session_start({}, ctx);
	return {
		call: (params, signal) => tool.execute("id", { task: "review", ...params }, signal, undefined, ctx),
		attach: (key) => commands.attach(key, ctx),
		subagents: (args) => commands.subagents(args, ctx),
		ctx,
		opened,
		modes,
		messages,
		closeAll,
		report: delivered.promise,
	};
}

test("a delegated Pi child keeps its transcript and only has its provided tools", async () => {
	let names;
	const read = {
		name: "read",
		label: "Read",
		description: "Read guest data",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "guest file" }], details: undefined }),
	};
	const h = await harness(
		[
			() => fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" }),
			({ messages, tools }) => {
				names = tools?.map((tool) => tool.name);
				assert.equal(messages.at(-1).content[0].text, "guest file");
				return answer("review complete");
			},
			({ messages }) => {
				assert.equal(messages.at(-2).content[0].text, "review complete");
				return answer("follow-up answer");
			},
		],
		[read],
	);
	const result = await h.call({ agent: "pi" });
	assert.equal(result.content[0].text, "a1 (pi):\nreview complete");
	assert.equal(result.details.id, "a1");
	if (names) assert.deepEqual(names, ["read"]);
	const follow = await h.call({ id: "a1", task: "why?" });
	assert.equal(follow.content[0].text, "a1 (pi):\nfollow-up answer");
	assert.deepEqual(h.messages, []);
});

test("Claude implementation requires explicit write access on every turn without a confirmation dialog", async () => {
	const h = await harness([answer("review"), answer("implemented"), answer("verified")]);
	await assert.rejects(h.call({ agent: "pi", write: true }), /Only Claude/);
	await h.call({ agent: "claude" });
	await assert.rejects(h.call({ id: "a1", write: true }), /read-only/);
	await h.call({ agent: "claude", write: true, task: "implement", background: true });
	assert.match(await h.report, /implemented/);
	assert.deepEqual(h.modes, ["delegated", "implementation"]);
	await assert.rejects(h.call({ id: "a2" }), /requires write: true/);
	const follow = { id: "a2", write: true, task: "verify" };
	assert.match((await h.call(follow)).content[0].text, /verified/);
	await h.closeAll();
});

test("background work outlives the launching turn and wakes the parent once", async () => {
	const pending = Promise.withResolvers();
	const h = await harness([wait(pending)]);
	const parent = new AbortController();
	const result = await h.call({ agent: "claude", background: true }, parent.signal);
	assert.match(result.content[0].text, /Started a1/);
	await assert.rejects(h.call({ id: "a1" }), /busy/);
	await assert.rejects(h.call({ agent: "claude" }), /already running/);
	await assert.rejects(h.attach("a1"), /busy/);
	parent.abort();
	await tick();
	assert.deepEqual(h.messages, []);
	pending.resolve("done");
	assert.match(await h.report, /a1 .*: review\n\ndone/);
	assert.equal(h.messages.length, 1);
});

test("stopping and VM teardown cancel the child and suppress late replies", async () => {
	for (const action of ["subagents", "closeAll"]) {
		const turns = [];
		const pending = Promise.withResolvers();
		const h = await harness([wait(pending, turns)]);
		const widgets = new Map();
		h.ctx.ui.setWidget = (key, value) => value ? widgets.set(key, value) : widgets.delete(key);
		await h.call({ agent: "pi", background: true });
		while (!turns.length) await tick();
		assert.equal(widgets.size, 1);
		await h[action]("stop");
		assert.ok(turns[0].aborted);
		pending.resolve("late");
		await tick();
		assert.deepEqual(h.messages, []);
		assert.equal(widgets.size, 0);
		if (action === "closeAll") await assert.rejects(h.call({ id: "a1" }), /Unknown conversation/);
	}
});

test("a tab continues the delegated session without approval or waking the parent", async () => {
	const h = await harness([answer("answer"), answer("private answer")]);
	await assert.rejects(h.call({}), /either agent or id/);
	await assert.rejects(h.call({ agent: "pi", id: "a1" }), /either agent or id/);
	await h.call({ agent: "pi" });
	await h.attach("a1");
	const { session } = h.opened.get("a1");
	await session.prompt("private follow-up");
	assert.deepEqual(
		session.messages.filter((m) => m.role !== "system").map((m) => m.role),
		["user", "assistant", "user", "assistant"],
	);
	assert.deepEqual(h.messages, []);
});

test("the model can never reach an interactive conversation, and stopping one leaves others", async () => {
	const first = Promise.withResolvers();
	const second = Promise.withResolvers();
	const turns = [];
	const h = await harness([wait(first, turns), wait(second, turns)]);
	await h.attach("pi");
	await h.subagents("name a1 review");
	for (const id of ["a1", "review"]) await assert.rejects(h.call({ id }), /user-only/);
	const direct = h.opened.get("a1").session.prompt("first");
	while (turns.length < 1) await tick();
	await h.call({ agent: "pi", background: true });
	while (turns.length < 2) await tick();
	await assert.rejects(h.subagents("name a2 review"), /unused/);
	await h.subagents("stop review");
	await direct;
	assert.deepEqual(
		turns.map((signal) => signal.aborted),
		[true, false],
	);
	second.resolve("done");
	assert.match(await h.report, /done/);
	assert.equal(h.messages.length, 1);
});

test("failures are delivered once without retry, and cancelled calls never launch", async () => {
	let calls = 0;
	const fail = () => {
		calls++;
		return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
	};
	const h = await harness([fail, fail]);
	const args = { agent: "pi", background: true };
	await assert.rejects(h.call(args, AbortSignal.abort()), { name: "AbortError" });
	assert.equal(calls, 0);
	await h.call(args);
	assert.match(await h.report, /Failed: 503 overloaded/);
	await tick();
	assert.equal(calls, 1);
});
