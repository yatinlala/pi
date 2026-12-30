// Run without a VM: bun test ./pi-config/tests/claude.test.mjs
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createClaudeRunner } from "../extensions/gondolin/claude.mjs";
import { createHostEndpoint, createHostServer } from "../extensions/gondolin/host-mcp.ts";
import { hostTools } from "../extensions/gondolin/host-bash.ts";
import { createIdlePool } from "../extensions/gondolin/idle.mjs";

const prompt = [{ type: "text", text: "task" }];
const endpoint = "https://api.anthropic.com/v1/messages";
const token = "dummy-host-token";
const signal = new AbortController().signal;

function request(bearer, url = endpoint, method = "POST", headers = {}) {
	return new Request(url, { method, headers: { authorization: bearer, ...headers } });
}

const answers = {
	initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } },
	"session/new": { sessionId: "s" },
	"session/prompt": { stopReason: "end_turn" },
};
/** A guest that runs ACP agents. `replies` replaces the answer to a method. Without a result, the agent does not answer. */
function guest(replies = {}) {
	const agents = [];
	return {
		agents,
		exec(args, options) {
			const stdout = new PassThrough();
			const agent = {
				args,
				options,
				methods: [],
				bearer: `Bearer ${args.find((arg) => arg.startsWith("CLAUDE_CODE_OAUTH_TOKEN=")).split("=")[1]}`,
				send: (message) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
				kill: () => stdout.end(),
			};
			agents.push(agent);
			return {
				stdout,
				result: new Promise(() => {}),
				kill: agent.kill,
				end: agent.kill,
				write(line) {
					const message = JSON.parse(line);
					const { id, method = "answer" } = message;
					agent.methods.push(method);
					const result = method in replies ? replies[method](agent, message) : (answers[method] ?? {});
					if (id !== undefined && result) agent.send({ id, result });
					return true;
				},
			};
		},
	};
}

test("ACP streams only current updates and cancels an unresponsive prompt", async () => {
	const controller = new AbortController();
	const events = [];
	const vm = guest({
		"session/prompt"({ send }) {
			for (const sessionId of ["other", "s"]) {
				const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: sessionId } };
				send({ method: "session/update", params: { sessionId, update } });
			}
		},
	});
	const turn = createClaudeRunner().conversation().prompt(vm, token, prompt, controller.signal, (update) => {
		events.push([update.sessionUpdate, update.content.text]);
		controller.abort();
	});
	await assert.rejects(turn, { name: "AbortError" });
	assert.deepEqual(events, [["agent_message_chunk", "s"]]);
	assert.equal(vm.agents[0].methods.at(-1), "session/cancel");
});

test("only an active delegation can authorize an HTTPS Messages POST", async () => {
	const runner = createClaudeRunner();
	const controller = new AbortController();
	const vm = guest({ initialize() {} });
	const conversation = runner.conversation();
	const pending = conversation.prompt(vm, token, prompt, controller.signal);
	await assert.rejects(conversation.prompt(vm, token, prompt, controller.signal), /already running/);
	await setImmediate();
	const [{ args, options, bearer }] = vm.agents;
	assert.equal(options.stdin, true);
	assert.ok(!args.some((arg) => arg.includes(token)));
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
	const next = conversation.prompt(vm, token, prompt, signal);
	await setImmediate();
	const fresh = vm.agents[1];
	assert.notEqual(fresh.bearer, bearer);
	assert.equal(runner.onRequest(request(bearer)), undefined);
	fresh.kill();
	await assert.rejects(next, /ACP closed/);
	assert.equal(runner.onRequest(request(fresh.bearer)).status, 403);
});

test("a conversation keeps its process, and its bearer works only during turns", async () => {
	const runner = createClaudeRunner();
	let during;
	const vm = guest({
		"session/new": () => ({ sessionId: `s${vm.agents.length}` }),
		"session/resume"(agent, { params }) {
			agent.resumed = params.sessionId;
			return {};
		},
		"session/prompt"({ bearer, resumed = "s1", send }) {
			during = runner.onRequest(request(bearer));
			const message = { type: "system", subtype: "api_retry", attempt: 1 };
			send({ method: "_claude/sdkMessage", params: { sessionId: resumed, message } });
			return { stopReason: "end_turn" };
		},
	});
	const { agents } = vm;
	const updates = [];
	const ask = (conversation, options) =>
		conversation.prompt(vm, token, prompt, signal, (update) => updates.push(update), options);
	const first = runner.conversation();
	for (let turn = 0; turn < 2; turn++) {
		await ask(first);
		assert.equal(during.headers.get("authorization"), `Bearer ${token}`);
		const idle = request(agents[0].bearer);
		assert.equal(runner.onRequest(idle).status, 403);
		assert.equal(idle.headers.get("authorization"), agents[0].bearer);
	}
	assert.equal(updates[0].sdk.attempt, 1);
	assert.deepEqual(agents[0].methods, ["initialize", "session/new", "session/prompt", "session/prompt"]);

	await ask(first, { model: "sonnet" });
	assert.equal(agents[0].methods.at(-1), "session/close");
	await ask(first, { model: "sonnet", append: "rules" });
	agents[2].kill();
	await setImmediate();
	await ask(first, { model: "sonnet", append: "rules" });
	// Another conversation has its own process and stops no other.
	await ask(runner.conversation());
	assert.equal(agents[3].methods.at(-1), "session/prompt");
	await ask(first, { model: "sonnet", append: "rules" });
	assert.deepEqual(agents.map(({ resumed }) => resumed), [undefined, "s1", "s1", "s1", undefined]);
	assert.equal(new Set(agents.map(({ bearer }) => bearer)).size, 5);
	await first.close();
	assert.equal(agents[3].methods.at(-1), "session/close");
	assert.equal(agents[4].methods.at(-1), "session/prompt");
	assert.equal(runner.onRequest(request(agents[3].bearer)), undefined);
});

test("conversations run at the same time, and only the longest idle process is stopped", async () => {
	const runner = createClaudeRunner(createIdlePool(1));
	const vm = guest({
		"session/prompt"(agent, { id }) {
			agent.finish = () => agent.send({ id, result: { stopReason: "end_turn" } });
		},
	});
	const { agents } = vm;
	const ask = (conversation, key) => conversation.prompt(vm, key, prompt, signal, () => {});
	const [first, second] = [runner.conversation(), runner.conversation()];
	const turns = [ask(first, "one"), ask(second, "two")];
	await setImmediate();
	const sent = () => agents.map(({ bearer }) => runner.onRequest(request(bearer))?.headers.get("authorization"));
	assert.deepEqual(sent(), ["Bearer one", "Bearer two"]);
	agents[0].finish();
	await turns[0];
	assert.deepEqual(sent(), [null, "Bearer two"], "the end of one turn leaves the other's token usable");
	assert.equal(agents[0].methods.at(-1), "session/prompt");
	agents[1].finish();
	await turns[1];
	await setImmediate();
	assert.equal(agents[0].methods.at(-1), "session/close");
	assert.equal(agents[1].methods.at(-1), "session/prompt");
	// The stopped conversation continues in one new process, also if a prompt arrives while that starts.
	void first.warm(vm, { model: "opus" });
	const next = ask(first, "one");
	await setImmediate();
	assert.equal(agents.length, 3);
	assert.ok(agents[2].methods.includes("session/resume"));
	agents[2].finish();
	await next;
});

test("a warm process serves the first turn and survives a confirmed cancellation", async () => {
	const runner = createClaudeRunner();
	let promptId;
	const vm = guest({
		"session/prompt"(_agent, { id }) {
			if (promptId !== undefined) return { stopReason: "end_turn" };
			promptId = id;
		},
		"session/cancel": ({ send }) => void send({ id: promptId, result: { stopReason: "cancelled" } }),
	});
	const main = runner.conversation();
	await main.warm(vm, { model: "opus" });
	await setImmediate();
	const [{ bearer, methods }] = vm.agents;
	assert.deepEqual(methods, ["initialize", "session/new"]);
	assert.equal(runner.onRequest(request(bearer)).status, 403);

	const controller = new AbortController();
	const updates = [];
	const cancelled = main.prompt(vm, token, prompt, controller.signal, (update) => updates.push(update));
	await setImmediate();
	controller.abort();
	await assert.rejects(cancelled, { name: "AbortError" });
	assert.deepEqual(updates, [{ sessionUpdate: "cancelled" }]);
	assert.equal(runner.onRequest(request(bearer)).status, 403);
	await main.prompt(vm, token, prompt, signal, () => {});
	assert.equal(vm.agents.length, 1);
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
		const received = [];
		const modes = [];
		let promptId;
		const vm = guest({
			initialize(_agent, { params }) {
				assert.deepEqual(params.clientCapabilities, {});
				return answers.initialize;
			},
			"session/new"(_agent, { params }) {
				assert.deepEqual(params.mcpServers, []);
				return answers["session/new"];
			},
			"session/set_mode"(_agent, { params }) {
				modes.push(params.modeId);
				return {};
			},
			"session/prompt"({ send }, { id }) {
				promptId = id;
				for (const [index, [kind, options, sessionId = "s"]] of requests.entries())
					send({
						id: `p${index}`,
						method: "session/request_permission",
						params: { sessionId, toolCall: { toolCallId: "t", kind }, options: options.map((o) => ({ kind: o, optionId: o })) },
					});
				send({ id: "fs", method: "fs/read_text_file", params: { sessionId: "s", path: "/etc/passwd" } });
			},
			answer({ send }, { id, result, error }) {
				if (id !== "fs") return void received.push(result.outcome.optionId ?? result.outcome.outcome);
				assert.equal(error.code, -32601);
				send({ id: promptId, result: { stopReason: "end_turn" } });
			},
		});
		await createClaudeRunner().conversation(mode).prompt(vm, token, prompt, signal, () => {});
		assert.deepEqual(received, outcomes, mode);
		assert.deepEqual(modes, mode === "interactive" ? ["default"] : []);
	}
});

test("host tools over HTTP need the bearer, approval and a running turn", async () => {
	let decide = () => true;
	const ctx = { hasUI: true, mode: "rpc", ui: { confirm: async (_title, _text, { signal }) => decide(signal) } };
	const endpoint = createHostEndpoint(createHostServer(hostTools({ events: { emit() {} } }), () => ctx));
	const { serverUrl: url, headers: { Authorization: authorization } } = endpoint.server;
	const send = (message, headers = { authorization }) => endpoint.onRequest(new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }) }));
	const bash = async (command = "echo from-host") => (await (await send({ id: 1, method: "tools/call", params: { name: "host_bash", arguments: { command } } })).json()).result;

	assert.equal(await endpoint.onRequest(new Request("https://api.anthropic.com/v1/messages")), undefined);
	assert.equal((await send({ id: 1, method: "tools/list" }, {})).status, 403);
	assert.equal((await send({ method: "notifications/roots/list_changed" })).status, 202);
	const list = await (await send({ id: "a", method: "tools/list" })).json();
	assert.equal(list.id, "a");
	assert.deepEqual(list.result.tools.map(({ name }) => name), ["host_bash", "host_edit"]);
	assert.match((await bash()).content[0].text, /only during a turn/);
	await endpoint.during(signal, async () => {
		assert.equal((await bash()).content[0].text, "from-host\n");
		assert.equal((await bash("exit 3")).isError, true);
	});
	assert.match((await bash()).content[0].text, /only during a turn/);

	// The turn ends while the dialog is open.
	const opened = Promise.withResolvers();
	const answer = Promise.withResolvers();
	decide = (dialog) => (opened.resolve(dialog), answer.promise);
	let late;
	await endpoint.during(signal, async () => {
		late = bash();
		await opened.promise;
	});
	assert.equal((await opened.promise).aborted, true);
	answer.resolve(true);
	assert.match((await late).content[0].text, /denied by user/, "a late approval does not run the command");
});

test("host tools need approval and a running turn, and cancelling the turn cancels the dialog", async () => {
	let decide;
	const dialogs = [];
	const ctx = { hasUI: true, mode: "rpc", ui: { confirm: async (_title, text, { signal }) => (dialogs.push(text), decide(signal)) } };
	const host = createHostServer(hostTools({ events: { emit() {} } }), () => ctx);
	const replies = new Map();
	let promptId;
	const call = (agent, id, command, name = "host_bash") =>
		agent.send({ id, method: "mcp/message", params: { serverId: "host", requestId: id, method: "tools/call", params: { name, arguments: { command } } } });
	const vm = guest({
		"session/new"(agent, { params }) {
			assert.deepEqual(params.mcpServers, [{ type: "acp", name: "host", serverId: "host" }]);
			agent.send({ id: "list", method: "mcp/message", params: { serverId: "host", requestId: "list", method: "tools/list" } });
			call(agent, "early", "echo early");
			return answers["session/new"];
		},
		"session/prompt"(agent, { id }) {
			promptId = id;
			call(agent, "bash", "echo from-host");
		},
		answer(agent, { id, result }) {
			replies.set(id, result);
			if (id === "bash") call(agent, "unknown", "echo no", "bash");
			if (id === "unknown") agent.send({ id: promptId, result: { stopReason: "end_turn" } });
		},
	});
	const conversation = createClaudeRunner().conversation("interactive", host);
	decide = () => true;
	await conversation.prompt(vm, token, prompt, signal, () => {});
	assert.deepEqual(replies.get("list").result.tools.map(({ name }) => name), ["host_bash", "host_edit"]);
	assert.match(replies.get("early").result.content[0].text, /only during a turn/);
	assert.equal(replies.get("bash").result.content[0].text, "from-host\n");
	assert.equal(replies.get("unknown").error.code, -32602);
	assert.equal(dialogs.length, 1);

	decide = () => false;
	await conversation.prompt(vm, token, prompt, signal, () => {});
	assert.equal(replies.get("bash").result.isError, true);
	assert.match(replies.get("bash").result.content[0].text, /denied by user/);

	const controller = new AbortController();
	let dialog;
	decide = (signal) => {
		dialog = signal;
		controller.abort();
		return true;
	};
	await assert.rejects(conversation.prompt(vm, token, prompt, controller.signal, () => {}), { name: "AbortError" });
	assert.equal(dialog.aborted, true);
	assert.match(replies.get("bash").result.content[0].text, /denied by user/, "a late approval does not run the command");
	await conversation.close();
});
