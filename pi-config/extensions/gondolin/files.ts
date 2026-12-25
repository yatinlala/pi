// Read and write guest files with commands. Outside the mounts, Gondolin's own vm.fs.readFile, readFileStream and
// writeFile wait until no command runs in the guest, so they would hang for as long as Claude is open.
import type { VM } from "@earendil-works/gondolin";

/** The contents of a guest file in chunks. Leaving the loop stops the read. */
export async function* readGuestFile(vm: VM, path: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
	const done = new AbortController();
	const process = vm.exec(["/bin/cat", "--", path], {
		signal: signal ? AbortSignal.any([signal, done.signal]) : done.signal,
		stdout: "pipe",
		stderr: "pipe",
	});
	// Stopping early rejects the result, which nothing reads then.
	process.result.catch(() => {});
	let errors = "";
	try {
		for await (const { stream, data } of process.output()) {
			if (stream === "stdout") yield data;
			else errors += data;
		}
		const { exitCode } = await process.result;
		if (exitCode !== 0) throw new Error(errors.trim() || `Cannot read ${path}: exit code ${exitCode}`);
	} finally {
		done.abort();
	}
}

/** Create or overwrite a guest file. */
export async function writeGuestFile(vm: VM, path: string, content: string | Buffer): Promise<void> {
	const result = await vm.exec(["/bin/sh", "-c", 'cat > "$1"', "sh", path], { stdin: content });
	if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Cannot write ${path}: exit code ${result.exitCode}`);
}
