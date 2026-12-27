// Run with bun test pi-config/tests/subagents.test.mjs
import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { registerSubagents } from "../extensions/gondolin/subagents.ts";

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
		new Promise((resolve) =>
			options.signal.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" }))),
		),
	]);
};

async function harness(replies, tools = []) {
	const core = createFauxCore({});
	core.setResponses(replies);
	const { id, name, ...rest } = core.getModel();
	const models = [{ ...rest, id, name }, { ...rest, id: "vendor/other-35b", name: "Other", input: ["text", "image"] }];
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerProvider("faux", { baseUrl: "https://faux.invalid", apiKey: "x", api: rest.api, models });
	const messages = [];
	const details = [];
	const chosen = [];
	const delivered = Promise.withResolvers();
	const commands = {};
	const handlers = {};
	const opened = new Map();
	const registered = {};
	const modes = [];
	const listed = models.map((model) => modelRuntime.getModel("faux", model.id));
	const setup = (ids) => ({
		models: () => listed.map((model, index) => ({ ...model, id: ids?.[index] ?? model.id })),
		async start(_ctx, mode, model) {
			modes.push(mode);
			chosen.push(model.id);
			return { modelRuntime, stream: core.streamSimple, tools };
		},
	});
	const closeAll = registerSubagents(
		{
			on: (name, handler) => (handlers[name] = handler),
			events: { on() {} },
			registerTool: (definition) => (registered[definition.name] = definition),
			registerCommand: (key, { handler }) => (commands[key] = handler),
			sendMessage(message, options) {
				messages.push(message.content);
				details.push(message.details);
				assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
				delivered.resolve(message.content);
			},
		},
		{ pi: setup(), claude: setup(["opus", "haiku"]), agy: setup(["gemini-helium"]) },
		{
			bindKeys() {},
			update() {},
			has: (key) => opened.has(key),
			select() {},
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
		model: listed[0],
		thinkingLevel: "off",
		hasUI: false,
		ui: { notify() {}, setStatus() {} },
	};
	handlers.session_start({}, ctx);
	return {
		call: (params, signal) => registered.subagent.execute("id", { task: "review", ...params }, signal, undefined, ctx),
		list: (params) => registered.subagent_models.execute("id", params, undefined, undefined, ctx),
		tab: (key) => commands.tab(key, ctx),
		close: (id) => commands.close(id, ctx),
		ctx,
		opened,
		modes,
		chosen,
		messages,
		details,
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

test("a model is found by searching the list, and an unknown one starts nothing", async () => {
	const h = await harness([answer("one"), answer("two"), answer("three")]);
	const list = await h.list({ agent: "pi", search: "FAUX/.*35b.*images" });
	assert.match(list.content[0].text, /^faux\/vendor\/other-35b \| Other \| \d+k context \| \$0\/\$0 \| images/);
	assert.deepEqual(list.details, { agent: "pi", shown: 1, total: 2 });
	assert.match((await h.list({ agent: "claude" })).content[0].text, /^opus \|.*subscription.*\nhaiku \|/);
	assert.match((await h.list({ agent: "pi", search: "nothing" })).content[0].text, /None of 2 models/);

	await assert.rejects(h.call({ agent: "pi", model: "other" }), /no model other.*subagent_models/);
	await assert.rejects(h.call({ id: "a1", model: "haiku" }), /keeps its model/);
	assert.deepEqual(h.chosen, []);

	const result = await h.call({ agent: "pi", model: "faux/vendor/other-35b" });
	assert.deepEqual(result.details, { id: "a1", agent: "pi", model: "faux/vendor/other-35b" });
	assert.equal((await h.call({ agent: "claude" })).details.model, "opus");
	await h.call({ agent: "claude", model: "haiku", background: true });
	assert.match(await h.report, /^a3 \(Claude \(haiku\)\): review\n\nthree/);
	assert.deepEqual(h.details, [{ id: "a3", agent: "claude", model: "haiku", failed: false }]);
	assert.deepEqual(h.chosen, ["vendor/other-35b", "opus", "haiku"]);
});

test.each(["claude", "agy", "pi"])("%s implementation requires explicit write access on every turn without a confirmation dialog", async (agent) => {
	const h = await harness([answer("review"), answer("implemented"), answer("verified")]);
	await h.call({ agent });
	await assert.rejects(h.call({ id: "a1", write: true }), /read-only/);
	await h.call({ agent, write: true, task: "implement", background: true });
	assert.match(await h.report, /implemented/);
	assert.deepEqual(h.modes, ["delegated", "implementation"]);
	await assert.rejects(h.call({ id: "a2" }), /requires write: true/);
	const follow = { id: "a2", write: true, task: "verify" };
	assert.match((await h.call(follow)).content[0].text, /verified/);
	await h.closeAll();
});

test("background work outlives the launching turn and wakes the parent once", async () => {
	const pending = Promise.withResolvers();
	const h = await harness([wait(pending), answer("other")]);
	const parent = new AbortController();
	const result = await h.call({ agent: "claude", background: true }, parent.signal);
	assert.match(result.content[0].text, /Started a1/);
	await assert.rejects(h.call({ id: "a1" }), /busy/);
	assert.match((await h.call({ agent: "claude" })).content[0].text, /other/);
	parent.abort();
	await tick();
	assert.deepEqual(h.messages, []);
	pending.resolve("done");
	assert.match(await h.report, /a1 .*: review\n\ndone/);
	assert.equal(h.messages.length, 1);
});

test("stopping and VM teardown cancel the child and suppress late replies", async () => {
	for (const action of ["close", "closeAll"]) {
		const turns = [];
		const pending = Promise.withResolvers();
		const h = await harness([wait(pending, turns)]);
		const statuses = new Map();
		h.ctx.ui.setStatus = (key, value) => value ? statuses.set(key, value) : statuses.delete(key);
		await h.call({ agent: "pi", background: true });
		while (!turns.length) await tick();
		assert.equal(statuses.size, 1);
		await h[action]("a1");
		assert.ok(turns[0].aborted);
		pending.resolve("late");
		await tick();
		assert.deepEqual(h.messages, []);
		assert.equal(statuses.size, 0);
		await assert.rejects(h.call({ id: "a1" }), /Unknown conversation/);
	}
});

test("a tab continues the delegated session without approval or waking the parent", async () => {
	const h = await harness([answer("answer"), answer("private answer")]);
	await assert.rejects(h.call({}), /either agent or id/);
	await assert.rejects(h.call({ agent: "pi", id: "a1" }), /either agent or id/);
	await h.call({ agent: "pi" });
	await h.tab("a1");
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
	await h.tab("pi");
	await assert.rejects(h.call({ id: "a1" }), /user-only/);
	const direct = h.opened.get("a1").session.prompt("first");
	while (turns.length < 1) await tick();
	await h.call({ agent: "pi", background: true });
	while (turns.length < 2) await tick();
	await h.close("a1");
	await direct;
	assert.deepEqual(
		turns.map((signal) => signal.aborted),
		[true, false],
	);
	second.resolve("done");
	assert.match(await h.report, /done/);
	assert.equal(h.messages.length, 1);
});

test("interrupting a delegated turn in its tab is not reported to the parent", async () => {
	const turns = [];
	const h = await harness([wait(Promise.withResolvers(), turns), answer("continued")]);
	await h.call({ agent: "pi", background: true });
	while (!turns.length) await tick();
	await h.tab("a1");
	const { session } = h.opened.get("a1");
	await session.abort();
	await tick();
	assert.deepEqual(h.messages, []);
	assert.match((await h.call({ id: "a1" })).content[0].text, /continued/);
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
	assert.equal(h.details[0].failed, true);
	await tick();
	assert.equal(calls, 1);
});

test("parallel jobs share one footer status and /tab opens the selected conversation", async () => {
	const h = await harness([wait(Promise.withResolvers()), wait(Promise.withResolvers())]);
	const statuses = new Map();
	h.ctx.ui.setStatus = (key, value) => value ? statuses.set(key, value) : statuses.delete(key);
	await h.call({ agent: "pi", background: true });
	await h.call({ agent: "claude", background: true });
	assert.deepEqual([...statuses.values()], ["2 subagents running · /tab"]);
	h.ctx.ui.select = (_title, rows) => rows[2];
	await h.tab("");
	assert.ok(h.opened.has("a2"));
	await h.close("a1");
	assert.deepEqual([...statuses.values()], ["1 subagent running · /tab"]);
	await h.closeAll();
	assert.equal(statuses.size, 0);
});
