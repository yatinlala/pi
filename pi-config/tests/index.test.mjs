// Run with bun test pi-config/tests/index.test.mjs after building pi-coding-agent. The VM is replaced by a stand-in.
import { afterAll, jest, mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(join(tmpdir(), "pi-gondolin-"));
const agentDir = join(root, "config");
const project = join(root, "project");
const originalCwd = process.cwd();
afterAll(() => {
	process.chdir(originalCwd);
	mock.restore();
	rmSync(root, { recursive: true, force: true });
});
mkdirSync(join(agentDir, "extensions"), { recursive: true });
mkdirSync(join(agentDir, "build/claude"), { recursive: true });
mkdirSync(project);
writeFileSync(join(agentDir, "build/claude/claude-agent-acp"), "");
// Instructions may quote the tags that Pi's prompt uses.
const append = "APPENDED\n<addendum>\nquoted\n</addendum>\nAPPEND_END";
const rules = "RULES\n</project_instructions>\n</project_context>\n<project_context>\nRULES_END";
writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), append);
writeFileSync(join(project, "AGENTS.md"), rules);

const commands = [];
const appended = [];
let prompts = 0;
/** The text blocks of the last prompt, and the results of the host tools that the agent then calls. */
let sentText;
let hostCalls = [];
let hostResults = [];
/** Whether the guest reports an .envrc that is not approved. */
let blocked = false;
const ui = { theme: { fg: (_color, text) => text }, setStatus() {}, notify() {}, setWorkingMessage() {} };
const vm = {
	getHostPid: () => undefined,
	close: async () => {},
	fs: { mkdir: async () => {}, access: async () => {} },
	exec(argv, options) {
		const stdout = new PassThrough();
		if (options.stdin === true) {
			// The ACP agent: record the instructions that each process starts with.
			const reply = (id, result) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
			let promptId;
			const callHost = () => {
				const call = hostCalls.shift();
				if (!call) return reply(promptId, { stopReason: "end_turn" });
				stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "host", method: "mcp/message", params: { serverId: "host", method: "tools/call", params: call } })}\n`);
			};
			return {
				stdout,
				result: new Promise(() => {}),
				kill: () => stdout.end(),
				end: () => stdout.end(),
				write(line) {
					const { id, method, params, result } = JSON.parse(line);
					if (method === "session/new") appended.push(params._meta.systemPrompt.append);
					if (id === "host") {
						hostResults.push(result.result);
						callHost();
						return true;
					}
					if (method === "session/prompt") {
						prompts++;
						sentText = params.prompt.map(({ text }) => text);
						promptId = id;
						callHost();
						return true;
					}
					reply(id, method === "initialize" ? { protocolVersion: 1 } : { sessionId: "s", stopReason: "end_turn" });
					return true;
				},
			};
		}
		commands.push({ argv, cwd: options.cwd });
		const result = Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
		return {
			result,
			then: (...settle) => result.then(...settle),
			async *output() {
				yield { stream: "stdout", data: Buffer.from("FROM_GUEST") };
			},
		};
	},
};
const reclaimCache = mock(async () => "done");
const extension = resolve(import.meta.dirname, "../extensions/gondolin");
mock.module(join(extension, "machine.ts"), () => ({
	boot: async () => vm,
	reclaimCache,
	direnvBlocked: async () => blocked,
	reserveDisk: () => ({ disk: "", release() {} }),
	versionMismatch: async () => undefined,
}));
mock.module(join(extension, "agent-disks.ts"), () => ({ agentDisks: () => ({}), buildAgentDisks() {} }));
process.env.PI_CODING_AGENT_DIR = agentDir;
// Bun reads HOME only once.
spyOn(os, "homedir").mockReturnValue(root);
mkdirSync(join(root, ".local/state/pi"), { recursive: true });
writeFileSync(join(root, ".local/state/pi/claude-token"), "sk-ant-oat-dummy", { mode: 0o600 });
process.chdir(project);
mkdirSync(join(agentDir, "skills/probe"), { recursive: true });
writeFileSync(join(agentDir, "skills/probe/SKILL.md"), "---\nname: probe\ndescription: Probe\n---\n");
const { default: gondolin } = await import(join(extension, "index.ts"));

async function until(done) {
	for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 5));
	assert.ok(done());
}

test("Claude starts early with the complete instructions, and the first turn uses the same text", async () => {
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const services = await createAgentSessionServices({
		cwd: project,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [gondolin] },
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(project),
		model: modelRuntime.getModel("claude-code", "opus"),
	});
	try {
		await session.bindExtensions({ uiContext: ui });
		await until(() => appended.length === 1);
		assert.ok(appended[0].includes(append));
		assert.ok(appended[0].includes(`<project_instructions path="${join(project, "AGENTS.md")}">\n${rules}\n`));
		assert.match(appended[0], /<\/project_context>\n\nYou run as pi in the Gondolin guest[^]* Both are read-only\. Pi's own tools/);
		assert.doesNotMatch(appended[0], /<(tools|rules|docs|cwd|model)>/);

		await session.prompt("task");
		assert.equal(session.messages.at(-1).errorMessage, undefined);
		assert.equal(prompts, 1);
		assert.equal(appended.length, 1, "different instructions would restart Claude");
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("Claude's host tools need approval until /vm off, and the switch keeps its process", async () => {
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const services = await createAgentSessionServices({
		cwd: project,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [gondolin] },
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(project),
		model: modelRuntime.getModel("claude-code", "opus"),
	});
	const file = join(project, "host.txt");
	let dialogs = 0;
	const turn = async () => {
		writeFileSync(file, "old");
		dialogs = 0;
		hostResults = [];
		hostCalls = [
			{ name: "host_bash", arguments: { command: "echo from-host" } },
			{ name: "host_edit", arguments: { path: file, edits: [{ oldText: "old", newText: "new" }] } },
		];
		await session.prompt("task");
		assert.equal(session.messages.at(-1).errorMessage, undefined);
		assert.equal(hostResults.length, 2);
	};
	const denied = async () => {
		await turn();
		assert.deepEqual(sentText, ["task"]);
		assert.equal(dialogs, 2);
		assert.ok(hostResults.every(({ isError }) => isError));
		assert.equal(readFileSync(file, "utf8"), "old");
	};
	appended.length = 0;
	try {
		await session.bindExtensions({ uiContext: { ...ui, custom: async () => (dialogs++, false) }, commandContextActions: {}, mode: "tui" });
		await denied();
		await session.prompt("/vm off");
		await turn();
		assert.match(sentText[0], /^\[VM off\]/);
		assert.deepEqual(sentText.slice(1), ["task"]);
		assert.equal(dialogs, 0);
		assert.equal(hostResults[0].content[0].text, "from-host\n");
		assert.equal(readFileSync(file, "utf8"), "new");
		await session.prompt("/vm on");
		await denied();
		assert.equal(appended.length, 1, "Claude did not restart");
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("after /vm auto a reviewer approves Claude's host tools, or the user does", async () => {
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const services = await createAgentSessionServices({
		cwd: project,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [gondolin] },
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(project),
		model: modelRuntime.getModel("claude-code", "opus"),
	});
	const errors = [];
	let dialogs = 0;
	let verdict;
	let decide = () => false;
	const reviews = [];
	const turn = async (text) => {
		hostResults = [];
		hostCalls = [{ name: "host_bash", arguments: { command: "echo from-host" } }];
		await session.prompt(text);
		assert.equal(session.messages.at(-1).errorMessage, undefined);
	};
	try {
		await session.bindExtensions({ uiContext: { ...ui, custom: async (make) => (dialogs++, decide(make)) }, commandContextActions: {}, mode: "tui", onError: ({ error }) => errors.push(error) });
		await session.prompt("/vm auto");
		assert.match(errors.pop(), /\/login openai-codex/);
		await turn("without a login");
		assert.equal(dialogs, 1, "the VM is still on");

		const core = createFauxCore({});
		const { api: _api, id: _id, ...model } = core.getModel();
		const review = ({ messages }) => {
			reviews.push(JSON.parse(messages.at(-1).content));
			return fauxAssistantMessage(fauxToolCall("verdict", verdict), { stopReason: "toolUse" });
		};
		core.setResponses([review, review, review]);
		modelRuntime.registerProvider("openai-codex", { baseUrl: "https://faux.invalid", apiKey: "x", api: "openai-codex-responses", streamSimple: core.streamSimple, models: [{ ...model, id: "gpt-6-luna" }] });
		await session.prompt("/vm auto");
		assert.deepEqual(errors, []);
		dialogs = 0;
		verdict = { reason: "Harmless.", allow: true };
		await turn("say hello");
		assert.match(sentText[0], /^\[VM auto\].*use your own tools in the VM/);
		assert.equal(hostResults[0].content[0].text, "from-host\n");
		assert.equal(dialogs, 0);
		assert.deepEqual(reviews[0].history.filter(({ kind }) => kind === "user").map(({ text }) => text), ["without a login", "say hello"]);
		verdict = { reason: "Not requested.", allow: false };
		await turn("something else");
		assert.ok(hostResults[0].isError);
		assert.equal(dialogs, 1);
		assert.equal(session.sessionManager.getEntries().filter(({ customType }) => customType === "host-review").length, 2);
		assert.equal(session.messages.filter(({ role }) => role === "user").length, 3);

		// The dialog switches during the turn: the next call is reviewed, and the result tells Claude.
		await session.prompt("/vm on");
		dialogs = 0;
		verdict = { reason: "Harmless.", allow: true };
		decide = (make) => {
			let answer;
			const theme = new Proxy({}, { get: (_target, key) => (first, second) => (key === "bold" || key === "inverse" ? first : second) });
			const view = make({ terminal: { rows: 40 }, requestRender() {} }, theme, { matches: (key, id) => key === "\r" && id === "tui.select.confirm" }, (value) => (answer = value));
			view.render(80);
			for (const key of ["\x1b[C", "\r"]) view.handleInput(key);
			return answer;
		};
		hostResults = [];
		hostCalls = [
			{ name: "host_bash", arguments: { command: "echo one" } },
			{ name: "host_bash", arguments: { command: "echo two" } },
			{ name: "subagent_models", arguments: { agent: "claude" } },
		];
		await session.prompt("switch");
		assert.deepEqual(errors, []);
		assert.equal(sentText[0], "switch");
		assert.equal(dialogs, 1);
		const texts = hostResults.map(({ content }) => content.map(({ text }) => text));
		assert.deepEqual(texts[0].slice(0, 2), ["one\n", "[Approved by user]"]);
		assert.match(texts[0][2], /^\[VM auto\]/);
		assert.deepEqual(texts[1], ["two\n", "[Allowed by reviewer]"]);
		assert.match(texts[2][0], /^opus \|/, "Claude can use Pi's subagent tools");
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("the prompt has guest paths until /vm off, and Pi warns about a blocked .envrc", async () => {
	blocked = true;
	const notices = [];
	const core = createFauxCore({});
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const { api, id, ...model } = core.getModel();
	modelRuntime.registerProvider("faux", { baseUrl: "https://faux.invalid", apiKey: "x", api, streamSimple: core.streamSimple, models: [{ ...model, id }] });
	const services = await createAgentSessionServices({
		cwd: project,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: { noExtensions: true, extensionFactories: [gondolin] },
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(project),
		model: modelRuntime.getModel("faux", id),
	});
	const sent = [];
	const reply = ({ messages }) => {
		sent.push(getCurrentSystemPrompt(messages));
		return fauxAssistantMessage("ok");
	};
	core.setResponses([reply, reply, reply]);
	modelRuntime.registerProvider("openai-codex", { baseUrl: "https://faux.invalid", apiKey: "x", api: "openai-codex-responses", streamSimple: core.streamSimple, models: [{ ...model, id: "gpt-6-luna" }] });
	try {
		await session.bindExtensions({ uiContext: { ...ui, notify: (text) => notices.push(text) }, commandContextActions: {} });
		await session.prompt("task");
		await until(() => notices.some((text) => text.includes(".envrc, because it is not approved")));
		assert.equal(session.messages.at(-1).errorMessage, undefined);
		assert.ok(sent[0].includes(`<cwd>\n/workspace (Gondolin VM; host workspace mounted from ${project})\n</cwd>`));
		assert.match(sent[0], /<location>\/pi-config\/skills\/probe\/SKILL.md<\/location>/);
		assert.match(sent[0], /<sandbox>\nYou run as pi in the Gondolin guest[^]* Both are read-only\. Sandbox writes/);

		await session.prompt("/vm auto");
		await session.prompt("task");
		assert.match(sent[1], /<cwd>\n\/workspace /);
		assert.match(sent[1], /<location>\/pi-config\/skills\/probe\/SKILL.md<\/location>/);
		assert.match(sent[1], /An automatic reviewer checks host tools/);
		await session.prompt("/vm off");
		assert.equal(notices.at(-1), "VM sandbox disabled.");
		await session.prompt("task");
		assert.ok(sent[2].includes(`<cwd>\n${project}\n</cwd>`));
		assert.ok(sent[2].includes(`<location>${join(agentDir, "skills/probe/SKILL.md")}</location>`));
		assert.match(sent[2], /<sandbox>\nSandbox mode: DISABLED/);
	} finally {
		blocked = false;
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("a mode chosen during a turn applies after the current step, and a Pi model is told", async () => {
	const core = createFauxCore({});
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	const { api, id, ...model } = core.getModel();
	modelRuntime.registerProvider("faux", { baseUrl: "https://faux.invalid", apiKey: "x", api, streamSimple: core.streamSimple, models: [{ ...model, id }] });
	const services = await createAgentSessionServices({
		cwd: project,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [gondolin] },
	});
	const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(project), model: modelRuntime.getModel("faux", id) });
	const status = [];
	const errors = [];
	const bash = (command) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
	const text = (message) => JSON.stringify(message.content);
	core.setResponses([
		async () => {
			await session.prompt("/vm off");
			await session.prompt("/vm reset");
			assert.match(errors.pop(), /Wait for the agent/);
			return bash("echo old mode");
		},
		({ messages }) => {
			assert.match(text(messages.at(-2)), /FROM_GUEST/);
			assert.match(text(messages.at(-1)), /ran \/vm off during this turn[^]*Sandbox mode: DISABLED/);
			return bash("echo new mode");
		},
		async ({ messages }) => {
			assert.match(text(messages.at(-1)), /new mode/);
			await session.prompt("/vm on");
			return fauxAssistantMessage("done");
		},
	]);
	try {
		await session.bindExtensions({ uiContext: { ...ui, setStatus: (_key, value) => status.push(value) }, commandContextActions: {}, onError: ({ error }) => errors.push(error) });
		await session.prompt("task");
		assert.equal(session.messages.at(-1).errorMessage, undefined);
		assert.equal(text(session.messages.at(-1)), text(fauxAssistantMessage("done")), "a switch in the last step starts no other one");
		assert.deepEqual(errors, []);
		assert.deepEqual(status.slice(-4), ["VM: on → off", "VM: off", "VM: off → on", "VM: on"]);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

function setupExtension() {
	const tools = {};
	const handlers = {};
	let vmCommand;
	gondolin({
		on: (name, handler) => (handlers[name] ??= []).push(handler),
		events: { on() {}, emit() {} },
		registerTool: (tool) => (tools[tool.name] = tool),
		registerCommand: (name, { handler }) => {
			if (name === "vm") vmCommand = handler;
		},
		registerProvider() {},
		appendEntry() {},
		registerShortcut() {},
	});
	return { handlers, tools, vmCommand };
}

test("reclaim once after five idle minutes, defer background work and cancel on activity or VM reset", async () => {
	const { handlers, vmCommand } = setupExtension();
	const ctx = { isIdle: () => true, ui };
	await vmCommand("on", ctx);
	const emit = async (name) => {
		for (const handler of handlers[name]) await handler({}, ctx);
	};
	const delay = 5 * 60_000;
	jest.useFakeTimers();
	try {
		await emit("agent_start");
		await emit("agent_settled");
		jest.advanceTimersByTime(delay - 1);
		await emit("agent_start");
		jest.advanceTimersByTime(delay);
		assert.equal(reclaimCache.mock.calls.length, 0);
		await emit("agent_settled");
		reclaimCache.mockResolvedValueOnce("busy");
		jest.advanceTimersByTime(delay);
		await Promise.resolve();
		assert.deepEqual(reclaimCache.mock.calls, [[vm]]);
		jest.advanceTimersByTime(delay);
		await Promise.resolve();
		jest.advanceTimersByTime(delay);
		assert.equal(reclaimCache.mock.calls.length, 2);
		await emit("agent_start");
		await emit("agent_settled");
		await vmCommand("reset", ctx);
		jest.advanceTimersByTime(delay);
		assert.equal(reclaimCache.mock.calls.length, 2);
	} finally {
		jest.useRealTimers();
	}
});

test("standard tools run in the guest until /vm off", async () => {
	const { handlers, tools, vmCommand } = setupExtension();
	const ctx = { isIdle: () => true, ui };
	const run = async (name, args) => (await tools[name].execute("id", args, undefined, undefined, ctx)).content[0].text;
	for (const name of ["read", "write", "edit", "bash", "ls", "find", "grep"]) assert.ok(tools[name], name);

	commands.length = 0;
	assert.equal(await run("bash", { command: "echo host" }), "FROM_GUEST");
	assert.deepEqual(commands.pop(), { argv: ["/bin/bash", "-lc", "echo host"], cwd: "/workspace" });
	await run("write", { path: join(project, "new.txt"), content: "x" });
	assert.equal(commands.pop().argv.at(-1), "/workspace/new.txt");
	assert.throws(() => readFileSync(join(project, "new.txt")), { code: "ENOENT" });

	await vmCommand("off", ctx);
	await run("write", { path: "new.txt", content: "x" });
	assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "x");
	assert.equal(commands.length, 0);

	assert.equal(await handlers.user_bash[0]({}, ctx), undefined);
	const dialogs = [];
	const reviews = [];
	Object.assign(ctx, {
		hasUI: true,
		mode: "rpc",
		ui: { ...ui, confirm: async (title) => (dialogs.push(title), false) },
		sessionManager: { getBranch: () => [] },
		modelRegistry: {
			find: () => ({ api: "openai-codex-responses" }), hasConfiguredAuth: () => true,
			complete: async (_model, { messages }) => {
				const { action } = JSON.parse(messages[0].content);
				reviews.push(action.tool);
				return fauxAssistantMessage(fauxToolCall("verdict", { reason: "Test", allow: action.input === "echo host" }), { stopReason: "toolUse" });
			},
		},
	});
	await vmCommand("auto", ctx);
	assert.equal(await run("bash", { command: "echo host" }), "FROM_GUEST");
	assert.equal(await run("read", { path: "new.txt" }), "FROM_GUEST");
	await run("edit", { path: "new.txt", edits: [{ oldText: "FROM_GUEST", newText: "z" }] });
	await run("write", { path: ".envrc", content: "x" });
	assert.equal(commands.at(-1).argv.at(-1), "/workspace/.envrc");
	assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "x");
	const { operations } = await handlers.user_bash[0]({}, ctx);
	await operations.exec("echo user", project, { onData() {} });
	assert.deepEqual(commands.at(-1), { argv: ["/bin/bash", "-lc", "echo user"], cwd: "/workspace" });
	assert.deepEqual(reviews, []);
	assert.equal(await run("host_bash", { command: "echo host" }), "host\n");
	await assert.rejects(run("host_bash", { command: "echo denied" }), /denied by user/);
	await assert.rejects(run("host_edit", { path: "new.txt", edits: [{ oldText: "x", newText: "y" }] }), /denied by user/);
	assert.deepEqual(dialogs, ["Allow command on host?", "Allow edit on host?"]);
	assert.deepEqual(reviews, ["bash", "bash", "edit"]);
	await vmCommand("reset", ctx);
	await vmCommand("on", ctx);
	await assert.rejects(run("host_bash", { command: "echo host" }), /denied by user/);
	assert.equal(await run("bash", { command: "echo host" }), "FROM_GUEST");
});
