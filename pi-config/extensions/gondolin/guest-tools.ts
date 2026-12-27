// Make Pi's standard tools operate in the guest.
import path from "node:path";
import type { VM } from "@earendil-works/gondolin";
import {
	type BashOperations,
	createGrepTool,
	type FindOperations,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { readGuestFile, writeGuestFile } from "./files.ts";
import { GUEST_WORKSPACE, toGuestPath } from "./paths.ts";
import { guestFind, guestGrep } from "./search.ts";

const imageTypes: Record<string, string | undefined> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

/** Options for Pi's tools, by tool name. */
export function guestOptions(vm: VM, localCwd: string) {
	const guest = (file: string) => toGuestPath(localCwd, file);
	const exists = (file: string) => vm.fs.access(guest(file)).then(() => true, () => false);
	const read: ReadOperations = {
		readFile: async (file) => Buffer.concat(await Array.fromAsync(readGuestFile(vm, guest(file)))),
		access: (file) => vm.fs.access(guest(file)),
		detectImageMimeType: async (file) => imageTypes[path.extname(file.trim()).toLowerCase()],
		createReadStream: (file, { signal }) => readGuestFile(vm, guest(file), signal),
	};
	const write: WriteOperations = {
		writeFile: (file, content) => writeGuestFile(vm, guest(file), content),
		mkdir: (dir) => vm.fs.mkdir(guest(dir), { recursive: true }),
	};
	const ls: LsOperations = {
		exists,
		stat: (file) => vm.fs.stat(guest(file)),
		readdir: (dir) => vm.fs.listDir(guest(dir)),
	};
	const find: FindOperations = { exists, glob: (pattern, cwd, { limit }) => guestFind(vm, guest(cwd), pattern, limit) };
	const bash: BashOperations = {
		async exec(command, cwd, { onData, signal, timeout, env }) {
			const limit = timeout && timeout > 0 ? AbortSignal.timeout(Math.ceil(timeout * 1000)) : undefined;
			try {
				signal?.throwIfAborted();
				const proc = vm.exec(["/bin/bash", "-lc", command], {
					cwd: guest(cwd),
					env: sessionEnv(env),
					signal: AbortSignal.any([signal, limit].filter((item) => item !== undefined)),
					stdout: "pipe",
					stderr: "pipe",
				});
				for await (const chunk of proc.output()) onData(chunk.data);
				return { exitCode: (await proc).exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (limit?.aborted) throw new Error(`timeout:${timeout}`);
				throw error;
			}
		},
	};
	return {
		read: { operations: read },
		write: { operations: write },
		edit: { operations: { ...read, ...write } },
		bash: { operations: bash },
		ls: { operations: ls },
		find: { operations: find },
	};
}

/** Pi's grep operations cannot run ripgrep elsewhere, so this replaces the execution. */
export const guestGrepTool = (vm: VM, localCwd: string) => ({
	...createGrepTool(GUEST_WORKSPACE),
	execute: (_id: string, params: GrepToolInput, signal?: AbortSignal) =>
		guestGrep(vm, toGuestPath(localCwd, params.path ?? "."), params, signal),
});

/** Pi supplies the entire host environment. Never pass credentials, desktop sockets or toolchain settings to the guest. */
function sessionEnv(env: NodeJS.ProcessEnv = {}) {
	const names = ["PI_SESSION_ID", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
	return Object.fromEntries(names.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])));
}
