// Run with bun test ./pi-config/tests/reviewer.test.mjs after building pi-coding-agent. The reviewer is a stand-in. Changes only a temporary directory.
import { afterAll, beforeEach, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import { createHostRead, createHostWrite, hostTools } from "../extensions/host-bash.ts";
import { createAutoGate, isProjectFile, reviewHistory } from "../extensions/gondolin/reviewer.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-reviewer-")));
const project = join(root, "project");
const outside = join(root, "outside");
for (const dir of [project, outside, join(project, ".git")]) mkdirSync(dir, { recursive: true });
const originalCwd = process.cwd();
process.chdir(project);
afterAll(() => {
	process.chdir(originalCwd);
	rmSync(root, { recursive: true, force: true });
});

const allow = [{ allow: true, reason: "Fine." }];
const refuse = (reason) => [{ allow: false, reason }];
/** The verdicts that the reviewer gives, and what it, the user and the session file got. */
let answer, approve, reviews, dialogs, entries;
beforeEach(() => {
	answer = async () => refuse("Unclear.");
	approve = async () => false;
	reviews = [];
	dialogs = [];
	entries = [];
});
const api = { events: { emit() {} }, appendEntry: (type, data) => entries.push({ type, ...data }) };
const ctx = {
	hasUI: true,
	mode: "rpc",
	ui: { confirm: async (_title, text) => (dialogs.push(text), approve()) },
	sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "task" } }] },
	modelRegistry: {
		find: () => ({ api: "openai-codex-responses" }),
		complete: async (_model, { messages }, { signal }) => {
			reviews.push(JSON.parse(messages[0].content));
			const calls = (await answer(signal)).map((verdict) => ({ type: "toolCall", id: "v", name: "verdict", arguments: verdict }));
			return { stopReason: calls.length ? "toolUse" : "stop", content: [{ type: "text", text: "I will do it." }, ...calls] };
		},
	},
};
const gate = createAutoGate(api, project);
const [bash, edit] = hostTools(api, gate);
const write = createHostWrite(api, gate);
const read = createHostRead(api, gate, createReadTool(project));
const run = (tool, args, signal, context = ctx) => tool.execute("id", args, signal, undefined, context);

test("a command runs when the reviewer allows it, and the verdict is logged", async () => {
	answer = async () => allow;
	assert.equal((await run(bash, { command: "echo hi" })).content[0].text, "hi\n");
	assert.deepEqual(reviews, [{ history: [{ kind: "user", text: "task" }], cwd: project, action: { tool: "bash", input: "echo hi" } }]);
	assert.deepEqual(dialogs, []);
	assert.deepEqual(entries, [{ type: "host-review", tool: "bash", input: "echo hi", allow: true, reason: "Fine." }]);
});

test("the user decides when the reviewer asks, is unclear or fails", async () => {
	const ran = join(outside, "ran");
	for (const [reply, reason] of [
		[async () => refuse("Deletes data."), /^Reviewer: Deletes data\./],
		[async () => [...allow, ...allow], /^Reviewer: No verdict: the reviewer gave 2 verdicts/],
		[async () => [], /^Reviewer: No verdict: the reviewer stopped: stop/],
		[async () => [{ reason: "Fine." }], /^Reviewer: No verdict: Validation failed/],
		[async () => { throw new Error("offline"); }, /^Reviewer: No verdict: offline/],
	]) {
		answer = reply;
		await assert.rejects(run(bash, { command: `touch ${ran}` }), /denied by user/);
		assert.match(dialogs.pop(), reason);
		assert.equal(existsSync(ran), false);
	}
	await assert.rejects(run(bash, { command: `touch ${ran}` }, undefined, { ...ctx, hasUI: false }), /no interactive UI/);
	assert.equal(existsSync(ran), false);
	approve = async () => true;
	await run(bash, { command: `touch ${ran}` });
	assert.ok(existsSync(ran));
});

test("results and errors state who allowed the action", async () => {
	const last = async (result) => (await result).content.at(-1).text;
	approve = async () => true;
	assert.equal(await last(run(bash, { command: "true" })), "[Approved by user]");
	const failed = await run(bash, { command: "exit 3" });
	assert.ok(failed.isError);
	assert.equal(failed.content.at(-1).text, "[Approved by user]");
	assert.equal(await last(run(write, { path: ".note", content: "one" })), "[Approved by user]");
	answer = async () => allow;
	assert.equal(await last(run(bash, { command: "true" })), "[Allowed by reviewer]");
	await assert.rejects(run(bash, { command: "sleep 5", timeout: 0.1 }), /timed out[^]*\n\n\[Allowed by reviewer\]$/);
	assert.equal(await last(run(edit, { path: ".note", edits: [{ oldText: "one", newText: "two" }] })), "[Allowed by reviewer]");
	assert.doesNotMatch(await last(run(write, { path: "note", content: "one" })), /Approved|Allowed/);
});

test("a slow reviewer hands over to the user", async () => {
	const clock = spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const timeout = new AbortController();
		setTimeout(() => timeout.abort(), 20);
		return timeout.signal;
	});
	answer = (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
	try {
		await assert.rejects(run(bash, { command: "true" }), /denied by user/);
	} finally {
		clock.mockRestore();
	}
	assert.match(dialogs[0], /^Reviewer: No verdict: the reviewer took too long/);
});

test("the reviewer and the session file get a requested change, but no other text of the file", async () => {
	writeFileSync(join(outside, "config"), "TOKEN=secret\nport=1\n");
	await assert.rejects(run(edit, { path: "../outside/config", edits: [{ oldText: "port=1", newText: "port=2" }] }), /denied by user/);
	await assert.rejects(run(write, { path: "../outside/config", content: "port=2\n" }), /denied by user/);
	assert.deepEqual(reviews.map(({ action }) => JSON.parse(action.input)), [
		{ file: join(outside, "config"), edits: [{ oldText: "port=1", newText: "port=2" }] },
		{ file: join(outside, "config"), content: "port=2\n", replacesExistingFile: true },
	]);
	assert.doesNotMatch(JSON.stringify([reviews, entries]), /secret/);
	assert.match(dialogs[1], /-TOKEN=secret/, "the user sees the whole change");
});

test("a hard link in the project is reviewed", async () => {
	writeFileSync(join(outside, "linked"), "one");
	linkSync(join(outside, "linked"), join(project, "linked"));
	await assert.rejects(run(write, { path: "linked", content: "two" }), /denied by user/);
	assert.equal(readFileSync(join(outside, "linked"), "utf8"), "one");
});

test("an interrupt during the review neither runs the command nor asks", async () => {
	const stop = new AbortController();
	answer = async () => (stop.abort(), allow);
	await assert.rejects(run(bash, { command: `touch ${outside}/stopped` }, stop.signal), /denied/);
	assert.equal(existsSync(join(outside, "stopped")), false);
	assert.deepEqual(dialogs, []);
});

test("parallel calls show one dialog at a time", async () => {
	let open = 0;
	approve = async () => {
		assert.equal(++open, 1);
		await new Promise((next) => setTimeout(next, 20));
		open--;
		return true;
	};
	await Promise.all([1, 2, 3].map((n) => run(bash, { command: `echo ${n}` })));
	assert.equal(dialogs.length, 3);
});

test("ordinary project files change without a review", async () => {
	await run(write, { path: "src/new/a.txt", content: "one" });
	await run(edit, { path: "src/new/a.txt", edits: [{ oldText: "one", newText: "two" }] });
	assert.equal(readFileSync(join(project, "src/new/a.txt"), "utf8"), "two");
	assert.deepEqual([reviews, dialogs], [[], []]);
});

test("other files are reviewed, also behind links", async () => {
	symlinkSync(outside, join(project, "link"));
	symlinkSync(join(outside, "missing"), join(project, "broken"));
	for (const path of ["../outside/new/x", "link/x", ".git/hooks/post-commit", ".envrc", "flake.nix"]) {
		await assert.rejects(run(write, { path, content: "x" }), /denied by user/, path);
		assert.equal(JSON.parse(reviews.pop().action.input).content, "x");
		assert.equal(existsSync(join(project, path)), false);
	}
	assert.equal(existsSync(join(outside, "new")), false, "no directory before approval");
	await assert.rejects(run(write, { path: "broken", content: "x" }), /broken link/);
	approve = async () => true;
	await run(write, { path: "link/x", content: "x" });
	assert.equal(readFileSync(join(outside, "x"), "utf8"), "x");
	assert.ok(dialogs.at(-1).includes(`File: ${outside}/x`));
	// The file changes while the user reads the diff.
	approve = async () => (writeFileSync(join(outside, "x"), "other"), true);
	await assert.rejects(run(write, { path: "link/x", content: "y" }), /changed after preview/);
	assert.equal(readFileSync(join(outside, "x"), "utf8"), "other");
});

test("reads outside the project are reviewed, also behind links and other spellings", async () => {
	writeFileSync(join(project, "inside"), "INSIDE");
	writeFileSync(join(outside, "key"), "KEY");
	symlinkSync(join(outside, "key"), join(project, "key"));
	assert.equal((await run(read, { path: "inside" })).content[0].text, "INSIDE");
	assert.deepEqual(reviews, []);
	for (const path of ["../outside/key", "key", `file://${outside}/key`]) {
		await assert.rejects(run(read, { path }), /read denied by user/, path);
		assert.equal(JSON.parse(reviews.pop().action.input).path, join(outside, "key"));
		assert.ok(dialogs.pop().includes(`Path: ${outside}/key`));
	}
	await assert.rejects(run(read, { path: "~/missing" }), /read denied by user/);
	answer = async () => allow;
	const { content } = await run(read, { path: "key" });
	assert.deepEqual(content.map(({ text }) => text), ["KEY", "[Allowed by reviewer]"]);
});

test("project files exclude siblings with the same prefix", () => {
	assert.equal(isProjectFile("/a/b/c.ts", "/a/b"), true);
	assert.equal(isProjectFile("/a/bc/c.ts", "/a/b"), false);
	assert.equal(isProjectFile("/a/b/x/.env", "/a/b"), false);
	// The project itself can be in a hidden directory.
	assert.equal(isProjectFile("/a/.config/b/c.ts", "/a/.config/b"), true);
});

test("the history has the user's messages and the latest calls, without tool output or the agent's prose", () => {
	const message = (role, content) => ({ type: "message", message: { role, content } });
	const call = (n) => ({ type: "toolCall", name: "bash", arguments: { command: String(n) } });
	const history = reviewHistory([
		message("user", [{ type: "text", text: "first" }, { type: "image", data: "" }]),
		message("assistant", [{ type: "text", text: "PROSE" }, { type: "thinking", thinking: "THOUGHT" }, ...Array.from({ length: 120 }, (_, n) => call(n))]),
		message("toolResult", [{ type: "text", text: "OUTPUT" }]),
		{ type: "custom_message", customType: "subagent", content: "SUBAGENT" },
		message("user", "second"),
		message("assistant", [{ ...call("denied"), id: "denied" }, call("x".repeat(9000))]),
		{ type: "message", message: { role: "toolResult", toolCallId: "denied", isError: true, content: [{ type: "text", text: "OUTPUT" }] } },
	]);
	assert.doesNotMatch(JSON.stringify(history), /PROSE|THOUGHT|OUTPUT|SUBAGENT/);
	assert.deepEqual(history.filter(({ kind }) => kind === "user").map(({ text }) => text), ["first", "second"]);
	const calls = history.filter(({ kind }) => kind === "call");
	assert.equal(calls.length, 100);
	assert.equal(calls[0].input, '{"command":"22"}');
	assert.deepEqual(calls.filter(({ failed }) => failed).map(({ input }) => input), ['{"command":"denied"}']);
	assert.match(calls.at(-1).input, /^.{4000} \[cut\]$/);
});
