// Search the guest's files with its own ripgrep and fd, instead of one VM call per file.
import path from "node:path";
import type { VM } from "@earendil-works/gondolin";
import type { GrepOperations } from "@earendil-works/pi-coding-agent";

const SKIP = [".git", "node_modules"];
/** Reads through the workspace mount wait for the host, so more threads than CPUs help. */
const THREADS = "16";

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

/** Pi handles the ripgrep protocol. Only filesystem access and process execution run in the VM. */
export function guestGrep(vm: VM, guestPath: (file: string) => string): GrepOperations {
	return {
		isDirectory: async (file) => (await vm.fs.stat(guestPath(file))).isDirectory(),
		spawn(flags, pattern, target) {
			const cwd = target.kind === "directory" ? guestPath(target.cwd) : undefined;
			// The last matching glob wins, so these stay excluded.
			if (cwd) flags.push(...SKIP.map((name) => `--glob=!${name}`));
			const file = target.kind === "file" ? guestPath(target.file) : ".";
			const child = vm.exec(["/usr/bin/rg", ...flags, `--threads=${THREADS}`, "--", pattern, file], { cwd, stdout: "pipe" });
			return { stdout: child.stdout!, result: child.result, kill: () => child.kill() };
		},
	};
}
