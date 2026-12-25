// Search the guest's files with its own ripgrep and fd, instead of one VM call per file.
import path from "node:path";
import { createInterface } from "node:readline";
import type { VM } from "@earendil-works/gondolin";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";

const SKIP = [".git", "node_modules"];
/** Reads through the workspace mount wait for the host, so more threads than CPUs help. */
const THREADS = "16";

type RgText = { text?: string; bytes?: string };
type RgEvent = { type: string; data: { path: RgText; lines: RgText; line_number: number } };
const decode = ({ text, bytes = "" }: RgText) => text ?? Buffer.from(bytes, "base64").toString();

/** Files below `root` that match `pattern`. A pattern with '/' is relative to `root`, another one matches file names. */
export async function guestFind(vm: VM, root: string, pattern: string, limit: number): Promise<string[]> {
	const relative = pattern.replace(/^(?:\.\/)+/, "");
	const byPath = relative.includes("/");
	const escapedRoot = root.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
	const glob = byPath && !relative.startsWith("/") ? `${escapedRoot}/${relative}` : relative;
	const result = await vm.exec([
		"/usr/bin/fd", "--glob", "--hidden", "--case-sensitive", "--color=never", "--type=f", "--type=l",
		`--threads=${THREADS}`, `--max-results=${limit}`, ...SKIP.map((name) => `--exclude=${name}`),
		...(byPath ? ["--full-path"] : []), "--", glob, root,
	]);
	if (!result.ok) throw new Error(result.stderr.trim() || `fd exited with code ${result.exitCode}`);
	return result.stdout.split("\n").filter(Boolean).map((file) => path.relative(root, file));
}

/** Pi's grep tool in the guest. `root` is a guest path. */
export async function guestGrep(vm: VM, root: string, params: GrepToolInput, signal?: AbortSignal) {
	const isDirectory = (await vm.fs.stat(root, { signal })).isDirectory();
	const context = Math.max(0, Math.floor(params.context ?? 0));
	const limit = Math.max(1, Math.floor(params.limit ?? 100));
	const args = ["--no-config", "--json", "--hidden", `--threads=${THREADS}`, `--context=${context}`];
	if (params.ignoreCase) args.push("--ignore-case");
	if (params.literal) args.push("--fixed-strings");
	if (params.glob) args.push("--glob", params.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
	// The last matching glob wins, so these stay excluded.
	if (isDirectory) args.push(...SKIP.map((name) => `--glob=!${name}`));
	const done = new AbortController();
	const process = vm.exec(["/usr/bin/rg", ...args, "--", params.pattern, isDirectory ? "." : root], {
		cwd: isDirectory ? root : undefined,
		signal: signal ? AbortSignal.any([signal, done.signal]) : done.signal,
		stdout: "pipe",
	});
	// Stopping at a limit rejects the result, which nothing reads then.
	process.result.catch(() => {});

	const output: string[] = [];
	const details: GrepToolDetails = {};
	let bytes = 0;
	let matches = 0;
	let stopped = false;
	/** The last line of context after the last allowed match. */
	let end: { path: string; line: number } | undefined;
	for await (const json of createInterface({ input: process.stdout!, crlfDelay: Infinity })) {
		const { type, data }: RgEvent = JSON.parse(json);
		if (type !== "match" && type !== "context") continue;
		const file = decode(data.path);
		// Only another match proves that the limit cut results off.
		if (end && type === "match") details.matchLimitReached = limit;
		if (end && (file !== end.path || data.line_number > end.line)) {
			if (!details.matchLimitReached) continue;
			stopped = true;
			break;
		}
		const isMatch = type === "match" && !end;
		const { text, wasTruncated } = truncateLine(decode(data.lines).replace(/\r?\n?$/, ""));
		if (wasTruncated) details.linesTruncated = true;
		const separator = isMatch ? ":" : "-";
		const name = isDirectory ? path.normalize(file) : path.basename(file);
		const row = `${name}${separator}${data.line_number}${separator} ${text}`;
		output.push(row);
		bytes += Buffer.byteLength(row) + 1;
		if (isMatch && ++matches === limit) end = { path: file, line: data.line_number + context };
		if (bytes > DEFAULT_MAX_BYTES + 1) {
			stopped = true;
			break;
		}
	}
	signal?.throwIfAborted();
	if (stopped) done.abort();
	else {
		const { exitCode, stderr } = await process.result;
		if (exitCode !== 0 && exitCode !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${exitCode}`);
	}
	if (!matches) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };

	const truncation = truncateHead(output.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	if (truncation.truncated) details.truncation = truncation;
	const notices = [
		details.matchLimitReached && `${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`,
		truncation.truncated && `${formatSize(DEFAULT_MAX_BYTES)} limit reached`,
		details.linesTruncated && "Some lines truncated. Use read tool to see full lines",
	].filter(Boolean);
	const text = truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "");
	return { content: [{ type: "text" as const, text }], details: Object.keys(details).length ? details : undefined };
}
