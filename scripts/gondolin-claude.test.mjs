// Run without a VM: node --test scripts/gondolin-claude.test.mjs
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createClaudeRunner } from "../pi-config/extensions/gondolin/claude.mjs";

const prompt = [{ type: "text", text: "task" }];
const endpoint = "https://api.anthropic.com/v1/messages";

test("ACP streams only current updates and cancels an unresponsive prompt", async () => {
	const stdout = new PassThrough();
	const controller = new AbortController();
	const events = [];
	const methods = [];
	const send = (message) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
	const vm = {
		exec: () => ({
			stdout,
			result: new Promise(() => {}),
			kill: () => stdout.end(),
			write(line) {
				const { method, id } = JSON.parse(line);
				methods.push(method);
				if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
				if (method === "session/new") send({ id, result: { sessionId: "current" } });
				if (method === "session/prompt") {
					for (const sessionId of ["other", "current"])
						send({
							method: "session/update",
							params: {
								sessionId,
								update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: sessionId } },
							},
						});
				}
				return true;
			},
		}),
	};
	const { prompt: run } = createClaudeRunner().conversation();
	await assert.rejects(
		run(vm, token, prompt, controller.signal, (update) => {
			events.push([update.sessionUpdate, update.content.text]);
			controller.abort();
		}),
		{ name: "AbortError" },
	);
	assert.deepEqual(events, [["agent_message_chunk", "current"]]);
	assert.equal(methods.at(-1), "session/cancel");
	assert.ok(stdout.writableEnded);
});
const token = "dummy-host-token";

function request(bearer, url = endpoint, method = "POST", headers = {}) {
	return new Request(url, { method, headers: { authorization: bearer, ...headers } });
}

test("only an active delegation can authorize an HTTPS Messages POST", async () => {
	const runner = createClaudeRunner();
	const controller = new AbortController();
	let stdout;
	let bearer;
	const vm = {
		exec(args, options) {
			assert.equal(options.stdin, true);
			assert.ok(!args.some((arg) => arg.includes(token)));
			bearer = `Bearer ${args.find((arg) => arg.startsWith("CLAUDE_CODE_OAUTH_TOKEN=")).split("=")[1]}`;
			stdout = new PassThrough();
			return { stdout, write: () => true, kill: () => stdout.end(), result: new Promise(() => {}) };
		},
	};
	const pending = runner.conversation().prompt(vm, token, prompt, controller.signal);
	await assert.rejects(runner.conversation().prompt(vm, token, prompt, controller.signal), /already running/);
	await setImmediate();
	for (const url of [endpoint, `${endpoint}?beta=true`]) {
		const result = runner.onRequest(request(bearer, url));
		assert.equal(result.headers.get("authorization"), `Bearer ${token}`);
	}
	for (const denied of [
		request(bearer, "http://api.anthropic.com/v1/messages"),
		request(bearer, "https://api.anthropic.com:8443/v1/messages"),
		request(bearer, "https://example.org/v1/messages"),
		request(bearer, `${endpoint}/other`),
		request(bearer, `${endpoint}?other=true`),
		request(bearer, endpoint, "GET"),
		request(bearer, endpoint, "POST", { host: "example.org" }),
	]) {
		assert.equal(runner.onRequest(denied).status, 403);
		assert.equal(denied.headers.get("authorization"), bearer);
	}
	controller.abort();
	assert.equal(runner.onRequest(request(bearer)).status, 403);
	await assert.rejects(pending, { name: "AbortError" });
	const stale = bearer;
	const next = runner.conversation().prompt(vm, token, prompt, new AbortController().signal);
	await setImmediate();
	assert.notEqual(stale, bearer);
	assert.equal(runner.onRequest(request(stale)), undefined);
	stdout.end();
	await assert.rejects(next, /ACP closed/);
	assert.equal(runner.onRequest(request(bearer)).status, 403);
});

test("a conversation keeps its process, and its bearer works only during turns", async () => {
	const runner = createClaudeRunner();
	const processes = [];
	let during;
	const vm = {
		exec(args) {
			const stdout = new PassThrough();
			const exit = Promise.withResolvers();
			const send = (message) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
			const process = { methods: [], bearer: `Bearer ${args.find((arg) => arg.startsWith("CLAUDE_CODE_OAUTH_TOKEN=")).split("=")[1]}` };
			processes.push(process);
			process.crash = () => stdout.end();
			return {
				stdout,
				result: exit.promise,
				kill: () => stdout.end(),
				end: () => exit.resolve({ ok: true }),
				write(line) {
					const { method, id, params } = JSON.parse(line);
					process.methods.push(method);
					let result = {};
					if (method === "initialize")
						result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
					if (method === "session/new") result = { sessionId: `s${processes.length}` };
					if (method === "session/resume") process.resumed = params.sessionId;
					if (method === "session/prompt") {
						during = runner.onRequest(request(process.bearer));
						const message = { type: "system", subtype: "api_retry", attempt: 1 };
						send({ method: "_claude/sdkMessage", params: { sessionId: process.resumed ?? "s1", message } });
						result = { stopReason: "end_turn" };
					}
					if (id !== undefined) send({ id, result });
					return true;
				},
			};
		},
	};
	const updates = [];
	const ask = (conversation, options) =>
		conversation.prompt(vm, token, prompt, new AbortController().signal, (update) => updates.push(update), options);
	const first = runner.conversation();
	for (let turn = 0; turn < 2; turn++) {
		await ask(first);
		assert.equal(during.headers.get("authorization"), `Bearer ${token}`);
		const idle = request(processes[0].bearer);
		assert.equal(runner.onRequest(idle).status, 403);
		assert.equal(idle.headers.get("authorization"), processes[0].bearer);
	}
	assert.equal(updates[0].retry.attempt, 1);
	assert.deepEqual(processes[0].methods, ["initialize", "session/new", "session/prompt", "session/prompt"]);

	await ask(first, { model: "sonnet" });
	assert.equal(processes[0].methods.at(-1), "session/close");
	await ask(first, { model: "sonnet", append: "rules" });
	processes[2].crash();
	await setImmediate();
	await ask(first, { model: "sonnet", append: "rules" });
	// Only the conversation that ran last keeps a process.
	await ask(runner.conversation());
	assert.equal(processes[3].methods.at(-1), "session/close");
	await ask(first);
	assert.deepEqual(processes.map(({ resumed }) => resumed), [undefined, "s1", "s1", "s1", undefined, "s1"]);
	assert.equal(new Set(processes.map(({ bearer }) => bearer)).size, 6);
	await first.close();
	assert.equal(processes[5].methods.at(-1), "session/close");
	assert.equal(runner.onRequest(request(processes[5].bearer)), undefined);
});

test("a warm process serves the first turn and survives a confirmed cancellation", async () => {
	const runner = createClaudeRunner();
	const methods = [];
	let starts = 0;
	let answerPrompt = false;
	let bearer;
	const vm = {
		exec(args) {
			starts++;
			bearer = `Bearer ${args.find((arg) => arg.startsWith("CLAUDE_CODE_OAUTH_TOKEN=")).split("=")[1]}`;
			const stdout = new PassThrough();
			let promptId;
			const reply = (id, result) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
			return {
				stdout,
				result: new Promise(() => {}),
				kill: () => stdout.end(),
				end: () => stdout.end(),
				write(line) {
					const { method, id } = JSON.parse(line);
					methods.push(method);
					if (method === "initialize") reply(id, { protocolVersion: 1 });
					else if (method === "session/new") reply(id, { sessionId: "s" });
					else if (method === "session/cancel") reply(promptId, { stopReason: "cancelled" });
					else if (answerPrompt) reply(id, { stopReason: "end_turn" });
					else promptId = id;
					return true;
				},
			};
		},
	};
	const main = runner.conversation();
	await main.warm(vm, { model: "opus" });
	await setImmediate();
	assert.deepEqual(methods, ["initialize", "session/new"]);
	assert.equal(runner.onRequest(request(bearer)).status, 403);
	// Another conversation must not take the process away before its own turn.
	await runner.conversation().warm(vm, { model: "opus" });
	assert.equal(starts, 1);

	const controller = new AbortController();
	const updates = [];
	const cancelled = main.prompt(vm, token, prompt, controller.signal, (update) => updates.push(update));
	await setImmediate();
	controller.abort();
	await assert.rejects(cancelled, { name: "AbortError" });
	assert.deepEqual(updates, [{ sessionUpdate: "cancelled" }]);
	assert.equal(runner.onRequest(request(bearer)).status, 403);
	answerPrompt = true;
	await main.prompt(vm, token, prompt, new AbortController().signal, () => {});
	assert.equal(starts, 1);
	await main.close();
});

test("interactive turns allow guest tools once and delegated turns allow nothing", async () => {
	const requests = [
		["execute", ["allow_always", "allow_once", "reject_once"]],
		["edit", ["allow_always", "reject_once"]],
		["switch_mode", ["allow_once", "reject_once"]],
		["other", ["allow_once", "reject_once"]],
		["execute", ["allow_once", "reject_once"], "other"],
	];
	const expected = {
		interactive: ["allow_once", "cancelled", "reject_once", "reject_once", "reject_once"],
		delegated: ["reject_once", "reject_once", "reject_once", "reject_once", "reject_once"],
	};
	for (const [mode, outcomes] of Object.entries(expected)) {
		const stdout = new PassThrough();
		const answers = [];
		const exit = Promise.withResolvers();
		const methods = [];
		let promptId;
		const send = (message) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		const vm = {
			exec: () => ({
				stdout,
				result: exit.promise,
				kill: () => stdout.end(),
				end: () => exit.resolve({ ok: true }),
				write(line) {
					const { method, id, params, result, error } = JSON.parse(line);
					if (method) methods.push(method === "session/set_mode" ? params.modeId : method);
					if (method === "initialize") {
						assert.deepEqual(params.clientCapabilities, {});
						send({ id, result: { protocolVersion: 1 } });
					} else if (method === "session/new") {
						assert.deepEqual(params.mcpServers, []);
						send({ id, result: { sessionId: "s" } });
					} else if (method === "session/set_mode") send({ id, result: {} });
					else if (method === "session/prompt") {
						promptId = id;
						for (const [index, [kind, options, sessionId = "s"]] of requests.entries())
							send({
								id: `p${index}`,
								method: "session/request_permission",
								params: { sessionId, toolCall: { toolCallId: "t", kind }, options: options.map((o) => ({ kind: o, optionId: o })) },
							});
						send({ id: "fs", method: "fs/read_text_file", params: { sessionId: "s", path: "/etc/passwd" } });
					} else if (id === "fs") {
						assert.equal(error.code, -32601);
						send({ id: promptId, result: { stopReason: "end_turn" } });
					} else answers.push(result.outcome.optionId ?? result.outcome.outcome);
					return true;
				},
			}),
		};
		await createClaudeRunner().conversation(mode).prompt(vm, token, prompt, new AbortController().signal, () => {});
		assert.deepEqual(answers, outcomes, mode);
		assert.equal(methods.includes("default"), mode === "interactive");
	}
});
