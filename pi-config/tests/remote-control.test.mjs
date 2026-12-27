// Run with bun test ./pi-config/tests/remote-control.test.mjs
import { test } from "bun:test";
import assert from "node:assert/strict";
import { changes, transcript } from "../extensions/remote-control.ts";

const entry = (id, role, content, fields) => ({ type: "message", id, message: { role, content, ...fields } });
const call = (name, id, args) => entry(id, "assistant", [{ type: "toolCall", name, id, arguments: args }]);
const result = (toolCallId, details, isError = false) => entry(`r${toolCallId}`, "toolResult", [{ type: "text", text: "result" }], { toolCallId, details, isError });

test("a background result uses its details, never a model parsed from the prose", () => {
	const details = { id: "a3", agent: "pi", model: "openrouter/vendor/name" };
	const { items } = transcript([
		call("subagent_models", "1", { agent: "pi", search: "vendor" }), result("1", { shown: 1, total: 30 }),
		call("subagent", "2", { task: "edit", write: true }), result("2", details),
		{ type: "custom_message", id: "3", customType: "subagent", details: { ...details, failed: true }, display: true, content: "Failed: timeout" },
	]);
	assert.match(items[0].detail, /1 of 30/);
	assert.match(items[1].name, /openrouter\/vendor\/name · Write/);
	assert.equal(items[2].tab, "a3");
	assert.equal(items[2].failed, true);
	assert.equal(items[2].body(), "Failed: timeout");
});

test("group lookups across messages and keep errors and diffs visible", () => {
	const { items } = transcript([
		call("claude_read", "1", { file_path: "one" }), result("1"), call("read", "2", { path: "two" }), result("2", {}, true),
		call("edit", "3", { path: "three" }), result("3", { diff: "-1 old\n+1 new" }),
		entry("4", "assistant", [], { stopReason: "error", errorMessage: "unavailable" }),
	]);
	assert.equal(items.length, 3);
	assert.match(items[0].name, /Read 2 files · 1 failed/);
	assert.equal(items[1].body(), "-1 old\n+1 new");
	assert.equal(items[2].detail, "unavailable");
});

test("long messages retain both ends and older history remains accessible", () => {
	const branch = Array.from({ length: 205 }, (_, i) => entry(String(i), "user", String(i)));
	branch.push(entry("long", "user", "head" + "x".repeat(100000) + "tail"));
	const newest = transcript(branch);
	assert.match(newest.items.at(-1).text, /^head.*omitted.*tail$/s);
	const older = transcript(branch, undefined, { before: newest.before });
	assert.equal(+older.items.at(-1).text + 1, +newest.items[0].text);
	assert.equal(older.items.length + newest.items.length, branch.length);
});

test("the model is named only where it changes", () => {
	const say = (id, model) => entry(id, "assistant", [{ type: "text", text: id }], { model });
	const { items } = transcript([say("1", "gpt"), say("2", "gpt"), entry("3", "user", "switch"), say("4", "opus")]);
	assert.deepEqual(items.map((item) => item.name), [undefined, undefined, undefined, "opus"]);
	assert.ok(items.every((item) => !("model" in item)));
});

test("thinking between commands stays in one expandable run", () => {
    const thought = entry("think", "assistant", [{ type: "thinking", thinking: "check again" }]);
    const branch = [call("bash", "1", {command:"ls"}), result("1"), thought, call("bash", "2", {command:"pwd"}), result("2")];
    const {items} = transcript(branch, undefined, { thinking: true });
    assert.equal(items.length, 1);
    assert.equal(items[0].name, "Ran 2 shell commands");
    assert.match(items[0].body(), /check again/);
    assert.doesNotMatch(transcript(branch).items[0].body(), /check again/);
    assert.equal(transcript([thought], undefined, { thinking: true }).items[0].name, "Thinking");
});

test("a page holds whole runs, whatever their output, and an error does not split one", () => {
    const commands = Array.from({length: 150}, (_, i) => [call("bash", `c${i}`, {command: "x".repeat(4000)}), result(`c${i}`)]).flat();
    commands.splice(100, 0, entry("retry", "assistant", [], {stopReason: "error", errorMessage: "overloaded"}));
    const {items} = transcript([entry("u", "user", "go"), ...commands], undefined, {live: true});
    assert.deepEqual(items.map(i => i.name), [undefined, "Running 150 shell commands…", "Error"]);
    assert.ok(JSON.stringify(items).length < 1000);
});

test("a page that is followed keeps its start, so only its changed end is sent", () => {
    const say = (i) => entry(String(i), "assistant", [{type: "text", text: "x".repeat(500)}]);
    const branch = Array.from({length: 300}, (_, i) => say(i));
    const page = transcript(branch);
    assert.ok(page.items.length < 300);
    const next = transcript([...branch, say(300)], undefined, {from: page.from});
    const {keep, items} = changes(page.items, next.items);
    assert.equal(keep, page.items.length);
    assert.equal(items.length, 1);
    assert.equal(changes(next.items, page.items).keep, page.items.length);
});
