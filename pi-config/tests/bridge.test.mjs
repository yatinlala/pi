// Run with bun test pi-config/tests/bridge.test.mjs
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createClaudeBridge } from "../extensions/gondolin/bridge.ts";

const model = { id: "opus", provider: "claude-code", api: "claude-acp" };
const text = (value) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
let clock = 0;
const user = (content) => ({ role: "user", content, timestamp: ++clock });

/** Claude answers each prompt with the next script. `turns` lists conversation number and prompt. */
function harness(...scripts) {
	const turns = [];
	const closed = [];
	const warmed = [];
	let conversations = 0;
	const bridge = createClaudeBridge(() => {
		const conversation = ++conversations;
		return {
			async prompt(prompt, _model, _signal, onUpdate) {
				turns.push([conversation, prompt.map((block) => block.text).join("|")]);
				await scripts.shift()(onUpdate);
			},
			async warm() {
				warmed.push(conversation);
			},
			async close() {
				closed.push(conversation);
			},
		};
	});
	const controller = new AbortController();
	const ask = async (messages, signal = controller.signal) => {
		const answer = await bridge.stream(model, { messages }, { signal }).result();
		return { ...answer, timestamp: ++clock };
	};
	return { bridge, ask, turns, closed, warmed };
}
const say = (value) => (onUpdate) => onUpdate(text(value));

test("Claude gets each message once and other models' turns as history", async () => {
	const { ask, turns } = harness(say("one"), say("two"), say("three"));
	const messages = [user("a"), { role: "system", content: [] }];
	messages.push(await ask(messages), user("b"));
	messages.push(await ask(messages));
	const gpt = { role: "assistant", provider: "openai", content: [{ type: "text", text: "from gpt" }] };
	messages.push(user("c"), gpt, user("d"));
	await ask(messages);
	assert.deepEqual(turns.slice(0, 2), [
		[1, "a"],
		[1, "b"],
	]);
	assert.equal(turns[2][0], 1);
	assert.match(turns[2][1], /^<earlier_conversation>\n\[User\]: c\n\n\[Assistant\]: from gpt\n<\/earlier_conversation>\|d$/);
});

test("two prompts in the same millisecond are both delivered", async () => {
	const { ask, turns } = harness(say("one"), say("two"));
	const messages = [user("first")];
	messages.push(await ask(messages), { ...messages[0], content: "second" });
	await ask(messages);
	assert.deepEqual(turns, [[1, "first"], [1, "second"]]);
});

test("another branch and a lost guest start a new conversation with the transcript", async () => {
	const { bridge, ask, turns } = harness(say("one"), say("two"), say("three"), say("four"));
	const first = [user("a")];
	first.push(await ask(first));
	await ask([...first, user("b")]);
	const branch = [...first.slice(0, 0), user("other")];
	branch.push(await ask(branch), user("next"));
	bridge.reset();
	await ask(branch);
	assert.deepEqual(turns[2], [2, "other"]);
	assert.equal(turns[3][0], 3);
	assert.match(turns[3][1], /\[User\]: other\n\n\[Assistant\]: three[\s\S]*\|next$/);
});

test("a retry never sends a prompt again, and an undelivered prompt restarts Claude", async () => {
	const fail = (delivered) => (onUpdate) => {
		if (delivered) onUpdate(text("partial"));
		throw new Error("overloaded");
	};
	const { ask, turns } = harness(fail(true), say("ok"), fail(false), say("restarted"));
	const messages = [user("a")];
	assert.equal((await ask(messages)).errorMessage, "overloaded");
	assert.match((await ask(messages)).errorMessage, /did not finish/);
	assert.equal(turns.length, 1);
	messages.push(user("b"));
	messages.push(await ask(messages), user("c"));
	assert.match((await ask(messages)).errorMessage, /overloaded\n.*restarts Claude/);
	await ask(messages);
	assert.deepEqual(
		turns.map(([conversation]) => conversation),
		[1, 1, 1, 2],
	);
	assert.match(turns[3][1], /\[Assistant\]: ok[\s\S]*\|c$/);
});

test("a message after an interrupt waits until Claude's receipt of the last one is known", async () => {
	const stopped = Promise.withResolvers();
	const { ask, turns, closed } = harness(say("one"), () => stopped.promise, say("two"));
	const messages = [user("a")];
	messages.push(await ask(messages), user("b"));
	const interrupt = new AbortController();
	const cancelled = ask(messages, interrupt.signal);
	await new Promise(setImmediate);
	interrupt.abort();
	messages.push(await cancelled, user("c"));
	assert.equal(messages[3].stopReason, "aborted");
	// The guest process stops only after the next message was sent.
	const answer = ask(messages);
	await new Promise(setImmediate);
	assert.equal(turns.length, 2);
	stopped.reject(new Error("aborted"));
	assert.equal((await answer).content[0].text, "two");
	assert.equal(turns.length, 3);
	assert.match(turns[2][1], /\[Assistant\]: one[\s\S]*\[User\]: b[\s\S]*\|c$/);
	assert.deepEqual(closed, [1]);
});

test("a warm conversation takes the first message, also after a reset", async () => {
	const { bridge, ask, turns, closed, warmed } = harness(say("one"), say("two"));
	await bridge.warm("opus");
	const messages = [user("a")];
	messages.push(await ask(messages));
	await bridge.reset();
	await bridge.warm("opus");
	messages.push(user("b"));
	await ask(messages);
	assert.deepEqual(warmed, [1, 2]);
	assert.deepEqual(turns.map(([conversation]) => conversation), [1, 2]);
	assert.deepEqual(closed, [1]);
});

test("API retries show in the status line until Claude continues", async () => {
	const retry = { attempt: 2, max_retries: 10, retry_delay_ms: 1500, error_status: 529 };
	const { bridge, ask } = harness((onUpdate) => {
		onUpdate({ sessionUpdate: "api_retry", sdk: retry });
		onUpdate(text("ok"));
	});
	const shown = [];
	bridge.watch({ on() {}, events: { emit: (name, value) => name === "working:notice" && shown.push(value) } });
	assert.equal((await ask([user("a")])).content[0].text, "ok");
	assert.deepEqual(shown, ["Claude API error 529. Retry 2 of 10 in 2 s", undefined]);
});

test("a turn reports its phases, background tasks and tokens, which become exact when a request ends", async () => {
	const { bridge, ask, turns } = harness(
		(onUpdate) => {
			const sdk = (sessionUpdate, message) => onUpdate({ sessionUpdate, sdk: message });
			sdk("status", { status: "requesting" });
			onUpdate({ sessionUpdate: "usage_update", used: 1000 });
			sdk("thinking_tokens", { estimated_tokens: 50, estimated_tokens_delta: 50 });
			sdk("thinking_tokens", { estimated_tokens: 90, estimated_tokens_delta: 40 });
			onUpdate(text("x".repeat(40)));
			onUpdate({ sessionUpdate: "usage_update", used: 1080 });
			onUpdate({ sessionUpdate: "usage_update", used: 1080 });
			sdk("background_tasks_changed", { tasks: [{}] });
			sdk("status", { status: "requesting" });
			onUpdate({ sessionUpdate: "usage_update", used: 1500 });
			onUpdate(text("abcd"));
		},
		(onUpdate) => {
			onUpdate({ sessionUpdate: "status", sdk: { status: "requesting" } });
			throw new Error("refused");
		},
		say("again"),
	);
	const reports = [];
	bridge.watch({ on() {}, events: { emit: (name, value) => name === "working:progress" && reports.push(value) } });
	const messages = [user("a")];
	messages.push(await ask(messages), user("b"));
	assert.deepEqual(reports.map(({ tokens }) => tokens), [0, 0, 50, 40, 10, -20, 0, 0, 0, 0, 1]);
	assert.deepEqual(reports.flatMap(({ phase }) => phase ?? []), ["waiting", "thinking", "thinking", "waiting"]);
	assert.deepEqual(reports.map(({ background }) => background), [0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
	// A request alone does not mean that Claude kept the prompt.
	assert.match((await ask(messages)).errorMessage, /refused\n.*restarts Claude/);
	await ask(messages);
	assert.deepEqual(turns.map(([conversation]) => conversation), [1, 1, 2]);
});

test("late arguments reach the call, and a message during a turn follows it", async () => {
	const _meta = { claudeCode: { toolName: "Read" } };
	const { bridge, ask, turns } = harness(
		(onUpdate) => {
			onUpdate({ sessionUpdate: "tool_call", toolCallId: "r", status: "pending", rawInput: {}, _meta });
			onUpdate({ sessionUpdate: "usage_update", used: 5 });
			onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "r", rawInput: { file_path: "/a" }, _meta });
			const bash = { claudeCode: { toolName: "Bash" } };
			onUpdate({ sessionUpdate: "tool_call", toolCallId: "b", status: "pending", rawInput: { timeout: 300_000 }, _meta: bash });
			onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawOutput: "", _meta: bash });
			onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "r", status: "completed", rawOutput: "file", _meta });
			onUpdate(text("read it. "));
		},
		say("steered"),
	);
	const messages = [user("a")];
	const call = await ask(messages);
	assert.equal(call.stopReason, "toolUse");
	assert.deepEqual(call.content[0].arguments, { file_path: "/a" });
	const tool = bridge.tools.find(({ name }) => name === call.content[0].name);
	const result = await tool.execute("r", {});
	assert.equal(result.content[0].text, "file");
	messages.push(call, { role: "toolResult", content: result.content }, user("steer"));
	const answer = await ask(messages);
	assert.equal(answer.content[0].text, "read it. steered");
	assert.deepEqual(turns, [
		[1, "a"],
		[1, "steer"],
	]);
	assert.ok(bridge.tools.every(({ name }) => name.startsWith("claude")));
});
