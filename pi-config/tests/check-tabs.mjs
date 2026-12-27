// Run from the repository root: node pi-config/tests/check-tabs.mjs [binary]. Requires tmux.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";

const home = await mkdtemp(join(tmpdir(), "pi-tabs-"));
const config = join(home, "config");
const resume = Promise.withResolvers();
const folded = Promise.withResolvers();
const shutdown = Promise.withResolvers();
const prompts = [];
let cancelled = 0;
const chunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
function tool(id, toolName, rawInput, status, rawOutput, toolResponse) {
	const _meta = { claudeCode: { toolName } };
	return [
		{ sessionUpdate: "tool_call", toolCallId: id, status: "pending", title: toolName, rawInput: {}, _meta },
		// Claude reports its usage before the complete arguments.
		{ sessionUpdate: "usage_update", used: 420_000 },
		{ sessionUpdate: "tool_call_update", toolCallId: id, title: toolName, rawInput, _meta },
		[
			{ sessionUpdate: "tool_call_update", toolCallId: id, _meta: { claudeCode: { toolName, toolResponse } } },
			{ sessionUpdate: "tool_call_update", toolCallId: id, status, rawOutput, _meta },
		],
	];
}
async function claude(prompt, res) {
	const send = (...updates) => {
		for (const update of updates.flat(2)) res.write(`${JSON.stringify(update)}\n`);
	};
	if (prompt === "tools") {
		const bash = tool("t1", "Bash", { command: "touch HOST_LEAK; echo ran" }, "completed", "BASH_RESULT");
		const edit = tool("t2", "Edit", { file_path: "/workspace/a.txt" }, "completed", "Updated", {
			structuredPatch: [{ oldStart: 7, newStart: 7, lines: [" keep", "-OLD_LINE", "+NEW_LINE"] }],
		});
		const failed = tool("t3", "WebFetch", { url: "https://example.org" }, "failed", "FETCH_FAILED");
		const read = tool("t5", "Read", { file_path: "/workspace/b.txt" }, "completed", "1\tone\n2\ttwo");
		// Parallel calls whose results arrive in another order.
		send(chunk("Working. "), ...[bash, edit, failed, read].flatMap((call) => call.slice(0, 3)));
		send({ sessionUpdate: "usage_update", used: 420_000 }, failed[3], edit[3], bash[3], read[3], chunk("SECOND_STREAM"));
		await resume.promise;
		send(chunk("_FINISHED"));
	} else if (prompt === "lookups") {
		// Separate messages, as in a real turn. All calls share a line from the first one on.
		const call = (id, name, args, status = "completed") => tool(`l${id}`, name, args, status, `OUT_${id}`);
		send(call(1, "Bash", { command: "one" }), call(2, "Bash", { command: "two" }));
		send(call(3, "Bash", { command: "three" }, "failed"), call(4, "Read", { file_path: "/a" }));
		send(call(5, "Bash", { command: "running" }).slice(0, 3));
		await folded.promise;
		send(call(5, "Bash", { command: "running" })[3], chunk("BREAK"));
		send(call(6, "Bash", { command: "alone" }), chunk("LOOKED"));
	} else if (prompt.startsWith("report")) {
		send(chunk("REPORT_1\nREPORT_2\nREPORT_3"));
	} else if (prompt === "hang") {
		send(tool("t4", "Bash", { command: "sleep 99" }).slice(0, 3), { sessionUpdate: "usage_update", used: 1 });
		return;
	} else send(chunk(`ANSWER<${prompt}>`));
	res.end();
}
const server = createServer(async (req, res) => {
	let data = "";
	for await (const part of req) data += part;
	if (req.url === "/shutdown") {
		shutdown.resolve();
		res.end();
		return;
	}
	if (req.url === "/acp") {
		const prompt = JSON.parse(data)
			.map((block) => block.text)
			.join("+");
		prompts.push(prompt);
		res.on("close", () => {
			if (!res.writableEnded) cancelled++;
		});
		await claude(prompt, res);
		return;
	}
	assert.doesNotMatch(data, /SECOND_STREAM|ANSWER</);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const last = JSON.parse(data).messages.at(-1);
	const delegate = last.role === "user" && /^DELEGATE (.*)/.exec(typeof last.content === "string" ? last.content : last.content[0].text);
	const content = Array.from({ length: 90 }, (_, i) => `Line ${i + 1} of MAIN`).join("\n");
	const call = { index: 0, id: `s${prompts.length}`, type: "function", function: { name: "subagent", arguments: delegate?.[1] } };
	for (const [delta, finish_reason] of [
		[delegate ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: last.role === "tool" || data.includes("REPORT_3") ? "DELEGATED" : content }, null],
		[{}, delegate ? "tool_calls" : "stop"],
	]) {
		const event = {
			id: "mock",
			object: "chat.completion.chunk",
			model: "local",
			choices: [{ index: 0, delta, finish_reason }],
		};
		res.write(`data: ${JSON.stringify(event)}\n\n`);
	}
	res.end("data: [DONE]\n\n");
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const url = `http://127.0.0.1:${server.address().port}`;
const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TAB_PROBE: url };
const tmux = (...args) => execFileSync("tmux", ["-S", join(home, "socket"), ...args], { encoding: "utf8", env });
const keys = (...names) => tmux("send-keys", ...names);
function type(text) {
	tmux("send-keys", "-l", text);
	keys("Enter");
}
async function until(done, describe) {
	const deadline = Date.now() + 8000;
	for (;;) {
		await setImmediate();
		const result = done();
		if (result) return result;
		if (Date.now() > deadline) throw new Error(describe());
	}
}
let frame;
const see = (...patterns) =>
	until(
		() => {
			frame = tmux("capture-pane", "-p");
			return patterns.every((pattern) => pattern.test(frame)) && frame;
		},
		() => `Missing ${patterns}:\n${frame}`,
	);
const inMain = /\[Pi · main/;
const noTabs = /^(?![\s\S]*Pi · main)/;
try {
	await mkdir(join(config, "extensions"), { recursive: true });
	for (const name of ["vim-editor.ts", "compact-tool-calls.ts", "transcript.ts", "working.ts", "send-now.ts"])
		await symlink(resolve("pi-config/extensions", name), join(config, "extensions", name));
	const mock = { baseUrl: `${url}/v1`, api: "openai-completions", apiKey: "dummy", models: [{ id: "local" }] };
	await writeFile(join(config, "models.json"), JSON.stringify({ providers: { mock } }));
	await writeFile(
		join(config, "settings.json"),
		JSON.stringify({ tuiMode: "fullscreen", quietStartup: true }),
	);
	await writeFile(
		join(config, "keybindings.json"),
		JSON.stringify({ "app.interrupt": "ctrl+q" }),
	);
	const binary = resolve(process.argv[2] ?? "build/pi-extensions");
	const args = ["--no-session", "-e", resolve("pi-config/tests/tab-probe.ts"), "--provider", "mock", "--model", "local"];
	tmux("new-session", "-d", "-x", "90", "-y", "30", "-c", home, binary, ...args);
	try {
		await see(/INSERT/);
		type("/listeners");
		const baseline = /LISTENERS=[\d,]+;/.exec(await see(/LISTENERS=[\d,]+;/))[0];
		type("first");
		await see(/Line 90 of MAIN/);

		type("/tab claude");
		await see(/\[Claude · a1\]/, /INSERT/);
		type("tools");
		await see(/Ran 1 shell command\n/, /OLD_LINE/, /NEW_LINE/, /Read 1 file\n/, /WebFetch/, /FETCH_FAILED/, /SECOND_STREAM/, /42\.0%/);
		console.log(frame);
		type("queued");
		await see(/queued/);
		keys("-l", "child draft");
		type("");
		assert.deepEqual(prompts, ["tools"]);
		console.log("PASS: native cards for parallel, failed and edited tools");

		keys("M-h");
		await see(/\[Pi · main\].*Claude · a1 ….*\n\s*\n/);
		keys("-l", "main draft");
		keys("PageUp");
		await see(/Jump to latest/);
		keys("Escape");
		const anchor = /Line \d+ of MAIN/.exec(await see(/main draft[\s\S]*NORMAL/))[0];
		resume.resolve();
		await see(inMain, /Claude · a1 •/);
		tmux("resize-window", "-x", "70", "-y", "26");
		const restored = await see(/main draft[\s\S]*NORMAL/);
		assert.ok(restored.includes(anchor), restored);
		assert.doesNotMatch(restored, /SECOND_STREAM/);
		keys("M-l");
		await see(/\[Claude · a1\]/, /SECOND_STREAM_FINISHED/, /ANSWER<queued>/, /ANSWER<child draft>/);
		assert.deepEqual(prompts, ["tools", "queued", "child draft"]);
		keys("Escape");
		await see(/NORMAL/);
		keys("M-h");
		await see(inMain, /NORMAL/);
		keys("M-l");
		await see(/\[Claude · a1\]/);
		keys("i");
		await see(/INSERT/);
		console.log("PASS: hidden streaming, queued prompts, drafts, scroll anchor and resize");

		tmux("resize-window", "-x", "70", "-y", "50");
		type("lookups");
		await see(/● Reading 1 file, running 4 shell commands… · 1 failed\n\s+⎿\s+\$ running\n/);
		assert.doesNotMatch(frame, /OUT_|Bash\(/);
		folded.resolve();
		await see(/\n\s+Read 1 file, ran 4 shell commands · 1 failed\n[\s\S]*BREAK[\s\S]*\n\s+Ran 1 shell command\n[\s\S]*LOOKED/);
		assert.doesNotMatch(frame, /OUT_|Bash\(|⎿\s+\$/);
		// Alternate columns, because a second click on the same word would select it.
		let column = 5;
		const click = (text) => {
			column = column === 1 ? 5 : 1;
			const row = frame.split("\n").findIndex((line) => line.includes(text)) + 1;
			assert.ok(row, `No ${text} to click:\n${frame}`);
			tmux("send-keys", "-l", `\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`);
		};
		click("ran 4");
		// The cards appear, still collapsed.
		await see(/▾ Read 1 file, ran 4 shell commands · 1 failed\n● Bash\(one\)[\s\S]*OUT_2[\s\S]*OUT_3[\s\S]*Read\(\/a\)\n.*1 line\n[\s\S]*OUT_5[\s\S]*LOOKED/);
		click("Read(/a)");
		await see(/▾ Read 1[\s\S]*OUT_4/);
		click("Read(/a)");
		await see(/▾ Read 1[\s\S]*Read\(\/a\)\n.*1 line\n/);
		click("Read(/a)");
		await see(/▾ Read 1[\s\S]*Bash\(one\)[\s\S]*OUT_4/);
		click("ran 4");
		await see(/\n  Read 1 file, ran 4/);
		assert.doesNotMatch(frame, /OUT_/);
		// Closing the line keeps the state of its cards.
		click("ran 4");
		await see(/▾ Read 1[\s\S]*OUT_4/);
		keys("C-o");
		await see(/▾ Read 1[\s\S]*OUT_4[\s\S]*OUT_5/);
		keys("C-o");
		await see(/\n  Read 1 file, ran 4 shell commands/);
		tmux("resize-window", "-x", "70", "-y", "26");
		console.log("PASS: lookups share a line from the first call on, which opens and closes apart from their cards");

		type("!pwd");
		await see(/GUEST_ONLY pwd/);
		type("/compact");
		type("/new");
		await see(/history is fixed/);
		type("after bash");
		await see(/ANSWER<[\s\S]*after bash>/);
		assert.match(prompts.at(-1), /GUEST_ONLY[\s\S]*\+after bash$/);
		type("/tab nope");
		await see(/Unknown conversation nope/);
		console.log("PASS: guest-only shell and fixed history");

		type("hang");
		await see(/sleep 99/, /Running a command · \d+s/);
		type("while busy");
		await see(/Steering: while busy/);
		keys("-l", "right now");
		const ctrlEnter = "\x1b[13;5u";
		keys("-l", ctrlEnter);
		await see(/ANSWER<while busy\s+right now>/);
		assert.equal(cancelled, 1);
		keys("-l", "idle too");
		keys("-l", ctrlEnter);
		await see(/ANSWER<idle too>/);
		console.log("PASS: Ctrl+Enter interrupts the turn and sends the queued message and the draft");

		type("hang");
		await see(/idle too>[\s\S]*sleep 99/, /Running a command · \d+s/);
		type("/tab claude");
		await see(/\[Claude · a2\]/);
		type("7*6*5 meanwhile");
		await see(/^ *7\*6\*5 meanwhile/m, /ANSWER<.*meanwhile>/, /Claude · a1 …/);
		type("/close");
		await see(inMain, /main draft/, /Claude · a1 …/);
		keys("M-l");
		await see(/\[Claude · a1 …\]/);
		type("/close");
		await see(noTabs, /main draft/);
		await until(
			() => cancelled === 2,
			() => "The cancelled turn kept running",
		);
		keys("d", "d", "i");
		for (let i = 3; i < 7; i++) {
			type("/tab claude");
			await see(new RegExp(`\\[Claude · a${i}\\]`), /INSERT/);
			type(`turn ${i}`);
			await see(new RegExp(`ANSWER<turn ${i}>`));
			type(i % 2 ? "/close" : "/reset");
			if (i % 2 === 0) {
				// /reset is a main command. Claude receives the text here.
				await see(/ANSWER<\/reset>/);
				type("/tab main");
				await see(inMain);
				type("/reset");
			}
			await see(noTabs);
		}
		keys("C-End");
		type("/listeners");
		await until(
			() => tmux("capture-pane", "-p").split(baseline).length > 1,
			() => `Listeners changed from ${baseline}:\n${tmux("capture-pane", "-p")}`,
		);
		assert.ok(!prompts.includes("blocked"));
		console.log("PASS: closing during a turn, repeated tabs and reset release their listeners");

		type("/tab claude");
		await see(/\[Claude · a7\]/, /INSERT/);
		type("hang");
		await see(/sleep 99/);
		keys("C-q");
		await see(/\[Claude · a7\]/, /aborted/i);
		await until(
			() => cancelled === 3,
			() => "The interrupted turn kept running",
		);
		type("after interrupt");
		await see(/ANSWER<after interrupt>/);

		type("/close");
		await see(noTabs);
		const delegate = (args) => type(`DELEGATE ${JSON.stringify(args)}`);
		delegate({ agent: "claude", write: true, task: "report" });
		await see(/● Subagent\(claude, write: report\)\n  ⎿ {8}a8 · opus\n  ⎿ {8}a8 \(claude\):\n {11}REPORT_1\n {11}… \+2 lines\n[\s\S]*DELEGATED/);
		keys("C-o");
		await see(/ {11}REPORT_1\s*\n {11}REPORT_2\s*\n {11}REPORT_3\s*\n/);
		keys("C-o");
		await see(/REPORT_1\n {11}… \+2 lines/);
		delegate({ agent: "pi", task: "unavailable" });
		await see(/● Subagent\(pi: unavailable\)\n  ⎿ {8}Not scripted\n/);
		delegate({ agent: "claude", background: true, task: "report later" });
		await see(/● Subagent\(claude, background: report later\)\n  ⎿ {8}a9 · opus\n  ⎿ {8}Started a9 /);
		await see(/REPORT_3/);
		console.log("PASS: subagent calls show their scope, result, failure and background start");

		delegate({ agent: "claude", background: true, task: "hang" });
		await see(/Started a10 /, /1 subagent running · \/tab/);
		type("/tab a10");
		await see(/\[Claude · a10 …\]/, /sleep 99/);
		keys("C-q");
		await see(/\[Claude · a10\]/);
		await until(
			() => cancelled === 4,
			() => "The interrupted subagent kept running",
		);
		type("resumed");
		await see(/ANSWER<resumed>/);
		type("/tab main");
		await see(inMain);
		assert.doesNotMatch(frame, /Failed/);
		type("/close a10");
		await see(noTabs);
		type("/tab claude");
		await see(/\[Claude · a11\]/, /INSERT/);
		console.log("PASS: a tab opens during a delegated turn and interrupts it without waking main");
		type("/quit");
		await shutdown.promise;
		await until(
			() => {
				try {
					tmux("has-session");
				} catch {
					return true;
				}
			},
			() => "Pi did not exit",
		);
		console.log("PASS: /quit in a tab shuts main down");
	} finally {
		try {
			tmux("kill-server");
		} catch {
			// Pi and its terminal already exited.
		}
	}
} finally {
	resume.resolve();
	folded.resolve();
	server.closeAllConnections();
	server.close();
	await rm(home, { recursive: true, force: true });
}
