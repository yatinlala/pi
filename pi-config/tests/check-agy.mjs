// Linux host: bun pi-config/tests/check-agy.mjs. Runs the installed agy in the guest with a fake Gemini API and no login.
// Requires a Pi build and the pi-dev:nix image.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installAgy, openAgy } from "../extensions/gondolin/agy.ts";
import { createClaudeBridge } from "../extensions/gondolin/bridge.ts";
import { createHostEndpoint, createHostServer } from "../extensions/gondolin/host-mcp.ts";
import { boot } from "../extensions/gondolin/machine.ts";
import { ReadonlyProvider, RealFSProvider } from "../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js";
import { hostTools } from "../extensions/gondolin/host-bash.ts";

// The fake Gemini API gets only requests that Gondolin decrypts.
process.env.GONDOLIN_TLS_INTERCEPT_HOSTS = "*";
const root = await mkdtemp(join(tmpdir(), "pi-agy-"));
const project = join(root, "project");
const login = join(root, "login");
await mkdir(project);
await writeFile(join(project, "probe.txt"), "PROBE_MARKER\n");

/** What the fake model does next: a tool call, a text or "hang", which never answers. */
let steps = [];
let seen = "";
let system = "";
let requested = "";
let broken = false;
const hanging = Promise.withResolvers();
const reply = (part) =>
	new Response(
		`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } })}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
let approve = async () => true;
const ui = { confirm: () => approve() };
const endpoint = createHostEndpoint(createHostServer(hostTools({ events: { emit() {} } }), () => ({ hasUI: true, mode: "rpc", ui })));
const httpHooks = {
	// Never forward a request.
	async onRequest(request) {
		const host = await endpoint.onRequest(request);
		if (host) return host;
		if (!request.url.includes("streamGenerateContent")) return new Response("{}", { status: 404 });
		const body = await request.json();
		if (broken) return new Response("BROKEN", { status: 400 });
		if (!body.tools?.length) return reply({ text: "Title" });
		seen = JSON.stringify(body.contents);
		system = JSON.stringify(body);
		requested = `${new URL(request.url).pathname} ${JSON.stringify(body.generationConfig)}`;
		const step = steps.shift();
		if (step === "hang") {
			hanging.resolve();
			return new Promise(() => {});
		}
		return reply(typeof step === "string" ? { text: step } : { functionCall: { name: step[0], args: step[1] } });
	},
};
const vm = await boot(
	project,
	join(root, "vm.ext4"),
	{ "/workspace": new RealFSProvider(project), "/opt/agy": new ReadonlyProvider(new RealFSProvider(installAgy())) },
	httpHooks,
);
const open = (env, options) => createClaudeBridge(() => openAgy(async () => vm, { login, env, ...options }), "Antigravity");
// The API key and the subscription both have this model.
const model = { id: "gemini-4-hydrogen", provider: "antigravity", api: "antigravity-acp" };
const messages = [];
let clock = 0;
/** Send a message and run the displayed tool calls, as Pi does. */
async function ask(bridge, text, signal = AbortSignal.timeout(25_000), reasoning = "low", use = model) {
	messages.push({ role: "user", content: text, timestamp: ++clock });
	const cards = [];
	for (;;) {
		const answer = await bridge.stream(use, { messages }, { signal, reasoning }).result();
		messages.push(answer);
		if (answer.stopReason !== "toolUse") return { answer, cards };
		for (const call of answer.content.filter(({ type }) => type === "toolCall")) {
			const tool = bridge.tools.find(({ name }) => name === call.name);
			const result = await tool.execute(call.id, call.arguments).catch((error) => ({ error: error.message }));
			cards.push({ name: call.name, args: call.arguments, text: result.error ?? result.content[0].text, failed: "error" in result, diff: result.details?.diff });
			messages.push({ role: "toolResult", toolCallId: call.id, content: [], timestamp: ++clock });
		}
	}
}
try {
	const signedOut = open([]);
	const missing = await ask(signedOut, "Hello");
	assert.match(missing.answer.errorMessage, /^Sign in once on the host: .*agy login --no-browser$/);
	await mkdir(join(login, ".gemini/antigravity-cli"), { recursive: true });
	const refused = await ask(signedOut, "Hello");
	assert.match(refused.answer.errorMessage, /Authentication required\nSign in once on the host: /);
	const retried = await ask(signedOut, "Hello");
	assert.match(retried.answer.errorMessage, /Authentication required/, "signing in must not need a new conversation");
	await signedOut.close();
	console.log("PASS: without a login, the error says how to sign in");

	messages.length = 0;
	await writeFile(join(login, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini" }));
	const key = ["GEMINI_API_KEY=dummy"];
	const bridge = open(key, { readOnly: true });
	const run = (command) => ["run_command", { CommandLine: command, toolSummary: "Run", WaitMsBeforeAsync: 5000 }];
	steps = [
		["read_file", { Path: "/workspace/probe.txt" }],
		run("grep -rn PROBE /workspace"),
		run("echo oops; exit 3"),
		["run_command", { CommandLine: "sleep 1; echo LATE; exit 4", toolSummary: "Run", WaitMsBeforeAsync: 100 }],
		["manage_task", { Action: "list" }],
		["write_file", { Path: "/workspace/new.txt", Content: "x" }],
		"WAITING",
		// agy asks again when the command ends.
		"FIRST_ANSWER",
	];
	const { answer, cards } = await ask(bridge, "Review probe.txt");
	assert.equal(answer.errorMessage, undefined);
	assert.match(answer.content.at(-1).text, /FIRST_ANSWER$/);
	assert.deepEqual(cards.map(({ name, failed }) => [name, failed]), [["claude_read", false], ["claude_bash", false], ["claude_bash", true], ["claude_bash", true], ["claude_write", true]], "agy's own task list has no card");
	assert.equal(cards[0].args.path, "/workspace/probe.txt");
	assert.match(cards[0].text, /PROBE_MARKER/);
	assert.equal(cards[1].args.command, "grep -rn PROBE /workspace");
	assert.equal(cards[1].text, "/workspace/probe.txt:1:PROBE_MARKER\n");
	assert.match(cards[2].text, /^oops\n+Command exited with code 3$/);
	assert.match(cards[3].text, /^LATE\n+Command exited with code 4$/, "a command that outlives agy's wait still shows its failure");
	assert.match(cards[4].text, /read-only file system/);
	assert.equal(existsSync(join(project, "new.txt")), false);
	const other = await vm.exec(["/bin/touch", "/workspace/other.txt"]);
	assert.equal(other.exitCode, 0, "the project must stay writable for other agents");
	console.log("PASS: agy reads and searches the project, its calls show as cards, and it cannot write");

	steps = ["hang"];
	const stop = new AbortController();
	const cancelled = ask(bridge, "Second", stop.signal);
	await hanging.promise;
	stop.abort();
	assert.equal((await cancelled).answer.stopReason, "aborted");
	steps = ["THIRD_ANSWER"];
	const third = await ask(bridge, "Third");
	assert.equal(third.answer.content.at(-1)?.text, "THIRD_ANSWER", third.answer.errorMessage);
	assert.match(seen, /Review probe\.txt/);
	console.log("PASS: a cancelled turn keeps the conversation");

	messages.length = 0;
	let rules = "PI_RULES";
	const writer = open(key, { instructions: () => rules });
	await writeFile(join(project, "AGENTS.md"), "PROJECT_RULES");
	steps = [
		["write_file", { Path: "/workspace/new.txt", Content: "one\ntwo\n" }],
		["edit_file", { Path: "/workspace/new.txt", Target: "two", Replacement: "three" }],
		run("echo four >> new.txt"),
		"WRITTEN",
	];
	// The user can send a message while agy starts.
	void writer.warm(model.id);
	const written = await ask(writer, "Implement");
	assert.equal(written.answer.content.at(-1)?.text, "WRITTEN", written.answer.errorMessage);
	assert.deepEqual(written.cards.map(({ name, failed }) => [name, failed]), [["claude_write", false], ["claude_edit", false], ["claude_bash", false]]);
	assert.deepEqual(written.cards[0].args, { path: "/workspace/new.txt", content: "one\ntwo\n" });
	assert.equal(written.cards[1].diff, " 1 one\n-2 two\n+2 three");
	assert.equal(await readFile(join(project, "new.txt"), "utf8"), "one\nthree\nfour\n");
	assert.match(system, /PI_RULES/);
	assert.match(system, /PROJECT_RULES/);
	console.log("PASS: agy writes with the project's and Pi's rules, and its edits have a diff");

	const low = requested;
	steps = ["HIGHER"];
	await ask(writer, "Think", undefined, "high");
	assert.match(low, /hydrogen/);
	assert.notEqual(requested, low, "the thinking level must reach the model");
	steps = ["OTHER_MODEL"];
	await ask(writer, "Switch", undefined, "high", { ...model, id: "gemini-4-carbon" });
	assert.match(requested, /carbon.*HIGH/, "another model must keep the level");
	rules = "NEW_RULES";
	steps = ["RESTARTED"];
	const restarted = await ask(writer, "Again");
	assert.equal(restarted.answer.content.at(-1)?.text, "RESTARTED", restarted.answer.errorMessage);
	assert.match(system, /NEW_RULES/);
	assert.match(seen, /Implement/);
	await writer.close();
	console.log("PASS: thinking levels and new rules keep the conversation");

	messages.length = 0;
	const agy = openAgy(async () => vm, { login, env: key, mcpServers: { host: endpoint.server } });
	const main = createClaudeBridge(() => ({ ...agy, prompt: (blocks, use, signal, ...rest) => endpoint.during(signal, () => agy.prompt(blocks, use, signal, ...rest)) }), "Antigravity");
	const onHost = join(root, "host.txt");
	await writeFile(onHost, "old\n");
	const callHost = (ToolName, Arguments) => ["call_mcp_tool", { ServerName: "host", ToolName, Arguments }];
	steps = [callHost("host_bash", { command: `cat ${onHost}` }), callHost("host_edit", { path: onHost, edits: [{ oldText: "old", newText: "new" }] }), "ON_HOST"];
	const hosted = await ask(main, "Use the host");
	assert.equal(hosted.answer.content.at(-1)?.text, "ON_HOST", hosted.answer.errorMessage);
	assert.deepEqual(hosted.cards.map(({ name, failed }) => [name, failed]), [["claude_host_bash", false], ["claude_host_edit", false]]);
	assert.equal(hosted.cards[0].args.command, `cat ${onHost}`);
	assert.equal(hosted.cards[0].text, "old\n\n[Approved by user]");
	assert.equal(await readFile(onHost, "utf8"), "new\n");
	assert.match(system, /# host\\nInstructions: instructions\.md\\nLazy:\\nhost_bash\\nhost_edit/);
	approve = async () => false;
	steps = [callHost("host_bash", { command: `rm ${onHost}` }), "DENIED"];
	const denied = await ask(main, "Again");
	assert.deepEqual(denied.cards.map(({ name, failed }) => [name, failed]), [["claude_host_bash", true]]);
	assert.match(denied.cards[0].text, /denied by user/);
	assert.equal(existsSync(onHost), true);
	await main.close();
	console.log("PASS: agy uses the host tools after approval");

	broken = true;
	const failed = await ask(bridge, "Fourth");
	assert.equal(failed.answer.stopReason, "error");
	assert.match(failed.answer.errorMessage, /agent executor error/);
	await bridge.close();
	console.log("PASS: a failed model request is an error");
} finally {
	await vm.close();
	await rm(root, { recursive: true, force: true });
}
