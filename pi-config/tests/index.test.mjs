// Run with bun test pi-config/tests/index.test.mjs after building pi-coding-agent. The VM is replaced by a stand-in.
import { afterAll, mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createFauxCore, fauxAssistantMessage, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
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
	fs: { mkdir: async () => {} },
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
const extension = resolve(import.meta.dirname, "../extensions/gondolin");
mock.module(join(extension, "machine.ts"), () => ({
	boot: async () => vm,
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
	core.setResponses([reply, reply]);
	try {
		await session.bindExtensions({ uiContext: { ...ui, notify: (text) => notices.push(text) }, commandContextActions: {} });
		await session.prompt("task");
		await until(() => notices.some((text) => text.includes(".envrc, because it is not approved")));
		assert.equal(session.messages.at(-1).errorMessage, undefined);
		assert.ok(sent[0].includes(`<cwd>\n/workspace (Gondolin VM; host workspace mounted from ${project})\n</cwd>`));
		assert.match(sent[0], /<location>\/pi-config\/skills\/probe\/SKILL.md<\/location>/);
		assert.match(sent[0], /<sandbox>\nYou run as pi in the Gondolin guest[^]* Both are read-only\. Sandbox writes/);

		await session.prompt("/vm off");
		await session.prompt("task");
		assert.ok(sent[1].includes(`<cwd>\n${project}\n</cwd>`));
		assert.ok(sent[1].includes(`<location>${join(agentDir, "skills/probe/SKILL.md")}</location>`));
		assert.match(sent[1], /<sandbox>\nSandbox mode: DISABLED/);
	} finally {
		blocked = false;
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

test("standard tools run in the guest until /vm off", async () => {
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
		registerShortcut() {},
	});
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
	await vmCommand("on", ctx);
	assert.equal(await run("bash", { command: "echo host" }), "FROM_GUEST");
});
