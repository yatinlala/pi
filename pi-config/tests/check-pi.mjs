// Exercise the packaged background tool and its return to an idle parent with a local model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = await mkdtemp(join(tmpdir(), "pi-child-"));
const config = join(root, "config");
const project = join(root, "project");
const cache = join(root, "cache");
const parentDone = Promise.withResolvers();
let requests = 0;
let delivered = false;
const server = createServer(async (req, res) => {
	let data = "";
	for await (const chunk of req) data += chunk;
	const { messages, model, tools } = JSON.parse(data);
	const names = tools.map((t) => t.function.name).sort();
	const child = names.includes("read");
	const last = messages.at(-1);
	const call = (name, args) => ({
		tool_calls: [
			{ index: 0, id: `call_${requests}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
		],
	});
	let delta;
	if (model === "worker") {
		assert.deepEqual(names, ["bash", "edit", "find", "grep", "ls", "read", "write"]);
		assert.match(JSON.stringify(messages), /Complete the task in \/workspace.*PROJECT_RULES/);
		delta = last.role === "tool" ? { content: "WORKER_OK" } : call("bash", { command: "cat probe.txt > copy.txt" });
	} else if (child) {
		assert.deepEqual(names, ["find", "grep", "ls", "read"]);
		if (last.role === "tool") {
			assert.match(JSON.stringify(last.content), /GUEST_MARKER/);
			await parentDone.promise;
			delta = { content: "CHILD_OK" };
		} else {
			delta = call("read", { path: "/workspace/probe.txt" });
		}
	} else if (requests === 0) {
		assert.ok(names.includes("subagent"));
		delta = call("subagent", { agent: "pi", task: "Inspect probe.txt", background: true });
	} else if (JSON.stringify(last.content).includes("CHILD_OK")) {
		delta = call("subagent_models", { agent: "pi", search: "work" });
	} else if (JSON.stringify(last.content).includes("mock/worker |")) {
		assert.doesNotMatch(JSON.stringify(last.content), /mock\/local/);
		delta = call("subagent", { agent: "pi", model: "mock/worker", write: true, task: "Copy probe.txt" });
	} else if (JSON.stringify(last.content).includes("WORKER_OK")) {
		delivered = true;
		delta = { content: "PARENT_OK" };
	} else {
		assert.match(JSON.stringify(last.content), /Started a1/);
		delta = { content: "PARENT_CONTINUED" };
	}
	requests++;
	assert.ok(requests <= 9);
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [part, reason] of [
		[{ role: "assistant", ...delta }, null],
		[{}, delta.tool_calls ? "tool_calls" : "stop"],
	]) {
		res.write(
			`data: ${JSON.stringify({ id: `mock${requests}`, object: "chat.completion.chunk", model: "local", choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`,
		);
	}
	res.end("data: [DONE]\n\n");
});
try {
	await mkdir(join(config, "extensions"), { recursive: true });
	await symlink(resolve("pi-config/extensions/gondolin"), join(config, "extensions/gondolin"));
	await mkdir(cache);
	await symlink(join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "gondolin"), join(cache, "gondolin"));
	await mkdir(project);
	await writeFile(join(project, "probe.txt"), "GUEST_MARKER");
	await writeFile(join(project, "AGENTS.md"), "PROJECT_RULES");
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	await writeFile(
		join(config, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					models: [{ id: "local" }, { id: "worker" }],
				},
			},
		}),
	);
	const pi = spawn(
		resolve(process.argv[2] ?? "build/pi-extensions"),
		["--no-session", "--mode", "rpc", "--provider", "mock", "--model", "local", "--tools", "subagent,subagent_models"],
		{
			cwd: project,
			env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: config, XDG_CACHE_HOME: cache, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "inherit"],
			timeout: 90000,
		},
	);
	const send = (obj) => pi.stdin.write(JSON.stringify(obj) + "\n");
	const exit = new Promise((resolve) => pi.on("exit", resolve));
	try {
		send({ type: "prompt", message: "local integration check" });
		for await (const line of createInterface({ input: pi.stdout })) {
			const event = JSON.parse(line);
			if (event.type === "extension_ui_request") assert.notEqual(event.method, "confirm");
			if (event.type === "extension_error" || event.success === false || event.isError || event.notifyType === "error")
				throw new Error(line);
			if (event.type === "agent_end") {
				if (delivered) {
					pi.stdin.end();
					break;
				}
				assert.match(line, /PARENT_CONTINUED/);
				parentDone.resolve();
			}
		}
		assert.equal(await exit, 0);
		assert.ok(delivered);
		assert.equal(requests, 9);
		assert.equal(await readFile(join(project, "copy.txt"), "utf8"), "GUEST_MARKER");
		console.log(
			"PASS: packaged Pi started a background child, read a guest file, continued, then woke with the result, found another model and let it change the project",
		);
	} finally {
		pi.kill();
		await exit;
	}
} finally {
	server.close();
	await rm(root, { recursive: true, force: true });
}
