// Antigravity (agy) in the guest over ACP. Google's terms forbid using its login outside the unmodified
// CLI, so the guest gets the login itself, and not a placeholder as for Claude. It gets it when agy first runs.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import type { VM } from "@earendil-works/gondolin";
import { startAcp } from "./acp.mjs";
import type { AcpUpdate, Conversation } from "./bridge.ts";
import { allowGuestTool } from "./claude.mjs";
import { writeGuestFile } from "./files.ts";
import { createIdlePool } from "./idle.mjs";

const BINARY = path.join(os.homedir(), ".local/bin/agy");
const LOGIN = path.join(os.homedir(), ".local/state/pi/agy");
// With an unreachable keyring, agy keeps this login in a file of its own, apart from the one of the desktop session.
// The guest needs the same setting: without any keyring address, agy looks for another file.
const NO_KEYRING = "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent";
const signIn = `Sign in once on the host: mkdir -p -m 700 ${LOGIN} && env HOME=${LOGIN} ${NO_KEYRING} ${BINARY} login --no-browser`;

export const agyInstalled = fs.existsSync(BINARY);
/** The models of the subscription. Each has the thinking levels low to xhigh. */
export const agyModels = { "gemini-helium": "Gemini Helium", "gemini-4-hydrogen": "Gemini Hydrogen" };

/** agy's own report of how much of the subscription is used. It runs on the host and asks no model. */
export async function agyLimits() {
	const env = { ...process.env, HOME: LOGIN, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
	const { stdout } = await promisify(execFile)(BINARY, ["--log-file", "/dev/null", "usage", "--json"], { env, timeout: 20_000 });
	const buckets: { window: string; remaining_fraction?: number }[] = JSON.parse(stdout).command.data.groups[0].buckets;
	return buckets
		.map(({ window, remaining_fraction = 0 }) => ({ used: (1 - remaining_fraction) * 100, seconds: window === "weekly" ? 604_800 : 5 * 3600 }))
		.sort((a, b) => a.seconds - b.seconds);
}

/** A directory to mount at /opt/agy, with agy and the glibc that it needs in the Alpine guest. Undefined without agy. */
export function installAgy(): string | undefined {
	if (!agyInstalled) return undefined;
	const dir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "pi-gondolin/agy");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const libraries = ["ld-linux-x86-64.so.2", "libc.so.6", "libm.so.6", "libresolv.so.2", "libpthread.so.0", "libdl.so.2", "librt.so.1"];
	// Copies only newer files, and never writes into one that another guest runs.
	execFileSync("cp", ["-uL", "--remove-destination", "--reflink=auto", BINARY, ...libraries.map((name) => `/usr/lib/${name}`), dir]);
	return dir;
}

// This empty file tells agy which kind of login it has. agy looks for it in ~/.gemini, also with --gemini-dir.
const COPY_LOGIN = `mkdir -p "$0" ~/.gemini && tar -C "$0" -xf - && { [ ! -e "$0/antigravity-unified-session" ] || cp "$0/antigravity-unified-session" ~/.gemini/; }`;

// The login shell loads the project's approved direnv environment, as in Pi's bash tool.
// Calling the loader directly keeps agy's glibc out of the environment of its commands.
const AGY = ["/bin/bash", "-lc", `${NO_KEYRING} exec /opt/agy/ld-linux-x86-64.so.2 --library-path /opt/agy /opt/agy/agy acp --disable-telemetry --gemini-dir "$0"`];
// Only this process and its commands see the project read-only.
const READ_ONLY = ["/usr/bin/sudo", "-nE", "/usr/bin/unshare", "-m", "/bin/sh", "-c", 'mount -o remount,bind,ro /workspace && exec su-exec pi "$@"', "sh"];

type Options = {
	/** The project is read-only for agy. */
	readOnly?: boolean;
	/** Added to agy's own rules. It reads the project's AGENTS.md itself. */
	instructions?: () => string;
	/** Stops this conversation's process when many are idle. */
	pool?: ReturnType<typeof createIdlePool>;
	login?: string;
	env?: string[];
};

/** One Antigravity conversation in the guest. */
export function openAgy(ensureVm: () => Promise<VM>, { readOnly = false, instructions = () => "", pool = createIdlePool(), login = LOGIN, env = [] }: Options = {}): Conversation {
	// Its login, rules and history.
	const home = `/tmp/agy-${randomBytes(16).toString("hex")}`;
	let live: { agent: ReturnType<typeof startAcp>; rules: string } | undefined;
	/** The session to resume, once it has a turn. */
	let session: string | undefined;
	let turns = 0;
	/** Starts and stops, one at a time: a prompt can arrive while `warm` still starts the process. */
	let queue: Promise<unknown> = Promise.resolve();
	function start() {
		const started = queue.then(launch, launch);
		queue = started;
		return started;
	}
	function stop() {
		const halt = async () => live?.agent.stop();
		const stopped = queue.then(halt, halt);
		queue = stopped;
		return stopped;
	}
	async function launch() {
		const rules = instructions();
		if (live?.agent.alive && live.rules === rules) return live.agent;
		await live?.agent.stop();
		if (!agyInstalled) throw new Error(`Install Antigravity at ${BINARY} and restart Pi.`);
		if (!fs.existsSync(path.join(login, ".gemini"))) throw new Error(signIn);
		const vm = await ensureVm();
		if (!session) {
			const files = execFileSync("tar", ["-C", path.join(login, ".gemini"), "-cf", "-", "."], { maxBuffer: 64 * 1024 * 1024 });
			const copied = await vm.exec(["/bin/sh", "-c", COPY_LOGIN, home], { stdin: files });
			if (copied.exitCode !== 0) throw new Error(`Cannot copy the Antigravity login: ${copied.stderr}`);
		}
		await writeGuestFile(vm, `${home}/GEMINI.md`, rules);
		const argv = ["/usr/bin/env", ...env, ...(readOnly ? READ_ONLY : []), ...AGY, home];
		live = { rules, agent: startAcp(vm, argv, { resume: session, metadata: undefined, permission: allowGuestTool }) };
		return live.agent;
	}
	return {
		async prompt(blocks, model, signal, onUpdate, thinking) {
			// agy sends a failed model request as a warning in an answer, and then ends the turn normally.
			let warning: AgyUpdate | undefined;
			function show(update: AgyUpdate) {
				// Its command's own card shows the output and the end.
				if (update.name === "manage_task" && update.rawInput?.Action !== "send_input") return;
				if (warning && (update.content || update.toolCallId)) {
					onUpdate(describe(warning));
					warning = undefined;
				}
				if (textOf(update)?.startsWith("\n⚠ ")) warning = update;
				else onUpdate(describe(update));
			}
			turns++;
			pool.remove(stop);
			try {
				const run = async () => (await start()).prompt(blocks, signal, show, { model, thought_level: thinking });
				await run().catch(async (error) => {
					// agy could not fetch its models. It has not received the prompt yet, so a new process can.
					if (signal.aborted || !/Unknown model ID/.test(error.message)) throw error;
					await setTimeout(1000, undefined, { signal });
					await run();
				});
			} catch (error) {
				if (signal.aborted || !(error instanceof Error) || !/authentication required|not signed in/i.test(error.message)) throw error;
				throw new Error(`${error.message}\n${signIn}`);
			} finally {
				turns--;
				session = live?.agent.sessionId;
				if (!turns && live?.agent.alive) pool.add(stop);
			}
			if (warning) throw new Error(textOf(warning)!.trim());
		},
		async warm() {
			(await start()).warm();
			if (!turns) pool.add(stop);
		},
		async close() {
			pool.remove(stop);
			await stop();
		},
	};
}

type AgyUpdate = Omit<AcpUpdate, "content"> & {
	name?: string;
	kind?: string;
	content?: AcpUpdate["content"] | { content?: { text?: string }; newText?: string; oldText?: string }[];
};

const textOf = ({ content }: AgyUpdate) => (Array.isArray(content) ? undefined : content?.text);

/** Describe agy's tool calls as Claude's, which the bridge draws with Pi's cards. */
function describe({ name, content, ...update }: AgyUpdate): AcpUpdate {
	if (!update.toolCallId) return { ...update, content: Array.isArray(content) ? undefined : content };
	const [tool, rawInput] = describeInput(name, update.rawInput ?? {});
	const call: AcpUpdate = { ...update, rawInput, _meta: { claudeCode: { toolName: tool } } };
	if (!Array.isArray(content)) return call;
	// While an edit runs, this is only the replaced part.
	const [edit] = content;
	if (update.status === "completed" && edit?.newText !== undefined) call.diff = generateDiffString(edit.oldText ?? "", edit.newText).diff;
	const text = content.map((part) => part.content?.text ?? "").join("\n").replaceAll("\r\n", "\n");
	const [, code, output] = /^(?:Duration: .*\n)?Command exited with code (\d+)\.\n\n(?:Command output:\n|No output from the command\.$)([^]*)$/.exec(text) ?? [];
	call.rawOutput = output ?? text;
	// As Pi's own bash tool reports it.
	if (code && code !== "0") Object.assign(call, { status: "failed", rawOutput: `${output}\nCommand exited with code ${code}` });
	return call;
}

function describeInput(name: string | undefined, input: NonNullable<AcpUpdate["rawInput"]>): [string | undefined, AcpUpdate["rawInput"]] {
	const { Path: path, StartLine: offset, EndLine: end } = input;
	switch (name) {
		case "run_command": return ["Bash", { command: input.CommandLine }];
		case "read_file": return ["Read", { path, offset, limit: end && Number(end) - Number(offset ?? 1) + 1 }];
		case "write_file": return ["Write", { path, content: input.Content }];
		case "edit_file": return ["Edit", { path }];
		default: return [name, input];
	}
}
