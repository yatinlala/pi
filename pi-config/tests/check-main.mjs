// Use Claude as the main model of the packaged Pi, with a real VM and a scripted ACP agent.
// Run from the repository root: node pi-config/tests/check-main.mjs [binary]. Requires tmux and the pi-dev:nix image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

// It answers with what it received, so that the terminal shows the whole path.
const agent = String.raw`#!/usr/bin/python3
import json, sys, time
with open("/tmp/claude-starts", "a+") as f: f.write("x"); f.seek(0); starts = len(f.read())
def send(**m): print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
def update(**u): send(method="session/update", params={"sessionId": "s", "update": u})
for line in sys.stdin:
    m = json.loads(line); p = m.get("params", {}); r = {}
    if m["method"] == "initialize": r = {"protocolVersion": 1, "agentCapabilities": {"loadSession": True, "sessionCapabilities": {"resume": {}}}}
    if m["method"] in ("session/new", "session/resume"):
        r = {"sessionId": "s"}; opened = time.time(); how = m["method"][8:]
        options = p["_meta"]["claudeCode"]["options"]; model = options["model"]; summary = "tools" in options
        rules = "PROJECT_RULE" in p["_meta"]["systemPrompt"]["append"]
    if m["method"] == "session/prompt":
        text = "|".join(b["text"] for b in p["prompt"])
        if summary: update(sessionUpdate="agent_message_chunk", content={"type": "text", "text": "SUMMARY_TEXT"})
        else:
            meta = {"claudeCode": {"toolName": "Bash"}}
            update(sessionUpdate="tool_call", toolCallId="t%d" % len(text), status="pending", title="x", rawInput={}, _meta=meta)
            update(sessionUpdate="tool_call_update", toolCallId="t%d" % len(text), rawInput={"command": "touch PI_RAN_THIS"}, _meta=meta)
            update(sessionUpdate="tool_call_update", toolCallId="t%d" % len(text), status="completed", rawOutput="SHOWN_ONLY", _meta=meta)
            seen = " ".join(w for w in ("first", "MOCK_REPLY", "SUMMARY_TEXT") if w in text)
            update(sessionUpdate="agent_message_chunk", content={"type": "text", "text": f"<{how} {model} rules={rules} seen={seen} last={text.split('|')[-1]} starts={starts} warm={time.time() - opened > .1}>"})
        r = {"stopReason": "end_turn"}
    send(id=m["id"], result=r)
`;
const root = await mkdtemp(join(tmpdir(), "pi-main-"));
const config = join(root, "config");
const project = join(root, "project");
const cache = join(root, "cache");
const state = join(root, ".local/state/pi");
let tools;
const server = createServer(async (req, res) => {
	let data = "";
	for await (const chunk of req) data += chunk;
	tools = JSON.parse(data).tools.map((tool) => tool.function.name);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const choices = [{ index: 0, delta: { role: "assistant", content: "MOCK_REPLY" }, finish_reason: "stop" }];
	res.end(`data: ${JSON.stringify({ id: "m", object: "chat.completion.chunk", model: "local", choices })}\n\ndata: [DONE]\n\n`);
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const env = { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: config, XDG_CACHE_HOME: cache, PI_OFFLINE: "1" };
const tmux = (...args) =>
	execFileSync("tmux", ["-S", join(root, "socket"), ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] });
const keys = (...names) => tmux("send-keys", ...names);
function type(text) {
	tmux("send-keys", "-l", text);
	keys("Enter");
}
async function switchTo(name) {
	type(`/model ${name}`);
	// The first Enter accepts the suggested model. An Enter in an empty editor does nothing.
	await setTimeout(300);
	keys("Enter");
}
async function see(pattern) {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const frame = tmux("capture-pane", "-p");
		if (pattern.test(frame)) return frame;
		if (Date.now() > deadline) throw new Error(`Missing ${pattern}:\n${frame}`);
		await setTimeout(50);
	}
}
try {
	for (const path of [join(config, "extensions"), join(config, "build/claude"), project, cache, state])
		await mkdir(path, { recursive: true });
	for (const name of ["gondolin", "vim-editor.ts", "compact-tool-calls.ts", "transcript.ts", "working.ts", "send-now.ts", "usage.ts"])
		await symlink(resolve("pi-config/extensions", name), join(config, "extensions", name));
	// The scripted agent sends no API request, so this stands in for the headers of a reply.
	const limits = { "anthropic-ratelimit-unified-5h-utilization": "0.12", "anthropic-ratelimit-unified-7d-utilization": "0.4" };
	await writeFile(
		join(config, "extensions/reply.ts"),
		`export default (pi) => pi.on("agent_start", () => pi.events.emit("claude:reply", new Headers(${JSON.stringify(limits)})));`,
	);
	await symlink(join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "gondolin"), join(cache, "gondolin"));
	await writeFile(join(config, "build/claude/claude-agent-acp"), agent, { mode: 0o755 });
	await writeFile(join(state, "claude-token"), "sk-ant-oat-dummy", { mode: 0o600 });
	await writeFile(join(project, "AGENTS.md"), "PROJECT_RULE");
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
	const mock = { baseUrl, api: "openai-completions", apiKey: "dummy", models: [{ id: "local" }] };
	const reviewer = { baseUrl, api: "openai-codex-responses", apiKey: "dummy", models: [{ id: "gpt-6-luna" }] };
	await writeFile(join(config, "models.json"), JSON.stringify({ providers: { mock, "openai-codex": reviewer } }));
	const enabledModels = ["mock/local", "claude-code/opus", "claude-code/sonnet"];
	const settings = { tuiMode: "fullscreen", quietStartup: true, enabledModels, compaction: { keepRecentTokens: 1 } };
	await writeFile(
		join(config, "settings.json"),
		JSON.stringify({ ...settings, defaultProvider: "claude-code", defaultModel: "opus" }),
	);
	await writeFile(join(config, "trust.json"), JSON.stringify({ [project]: true }));
	const binary = resolve(process.argv[2] ?? "build/pi-extensions");
	tmux("new-session", "-d", "-x", "110", "-y", "36", "-c", project, binary, "--no-session");
	try {
		await see(/opus[\s\S]*VM: on/);
		// Claude starts by itself. Then the first message needs no other process.
		await setTimeout(1500);
		type("first");
		console.log((await see(/<new opus rules=True seen=first last=first starts=1 warm=True>/)).replace(/\n\s*\n+/g, "\n"));
		type("second");
		await see(/<new opus rules=True seen= last=second starts=1 warm=True>/);
		await see(/VM: on Usage: 5h 12% week 40%/);
		console.log("PASS: Claude is the default model, keeps its conversation, gets the project rules and shows its usage");

		await switchTo("mock/local");
		await see(/ local\s[\s\S]*VM: on *\n/);
		type("/vm off");
		await see(/VM sandbox disabled\./);
		type("/vm auto");
		await see(/VM: auto/);
		type("!pwd");
		await see(/\n\s*\/workspace\s*\n/);
		console.log("PASS: /vm auto restores the guest shell after /vm off");
		type("ask the other model");
		await see(/MOCK_REPLY/);
		for (const name of ["bash", "host_bash", "host_edit"]) assert.equal(tools.filter((tool) => tool === name).length, 1, name);
		assert.deepEqual(
			tools.filter((name) => name.startsWith("claude")),
			[],
		);
		keys("C-l");
		await see(/opus[\s\S]*sonnet[\s\S]*set as default/);
		tmux("send-keys", "-l", "sonnet");
		await see(/→.*sonnet/);
		keys("C-s");
		await see(/ sonnet\s/);
		type("third");
		await see(/<resume sonnet rules=True seen=MOCK_REPLY last=third starts=2 /);
		const saved = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
		assert.equal(`${saved.defaultProvider}/${saved.defaultModel}`, "claude-code/sonnet");
		console.log("PASS: the model selector switches both ways, saves the default and passes on the other model's turns");

		type("/compact");
		await see(/[Cc]ompacted/);
		type("/vm reset");
		await see(/VM ready/);
		await setTimeout(1500);
		type("fourth");
		await see(/<new sonnet rules=True seen=.*SUMMARY_TEXT last=fourth starts=1 warm=True>/);
		await assert.rejects(readFile(join(project, "PI_RAN_THIS")), { code: "ENOENT" });
		console.log("PASS: /compact and a VM reset continue from Pi's transcript, and Pi ran none of Claude's tools");
		type("/quit");
		await setTimeout(300);
	} finally {
		try {
			tmux("kill-server");
		} catch {
			// Pi and its terminal already exited.
		}
	}
} finally {
	server.closeAllConnections();
	server.close();
	await rm(root, { recursive: true, force: true });
}
