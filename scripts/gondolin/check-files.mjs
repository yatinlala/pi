// Read and write guest files while a command runs in the VM. Run on the host: node scripts/gondolin/check-files.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RealFSProvider } from "../../pi-config/extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js";

const extension = resolve(import.meta.dirname, "../../pi-config/extensions/gondolin");
process.env.GONDOLIN_NATIVE_BIN ??= join(
	extension,
	"node_modules/@earendil-works/gondolin-native-linux-x64/bin/gondolin",
);
const { boot } = await import(join(extension, "machine.ts"));
const { readGuestFile, writeGuestFile } = await import(join(extension, "files.ts"));

const root = await mkdtemp(join(tmpdir(), "pi-files-"));
// Fail instead of hanging, which is the bug this guards against.
const deadline = setTimeout(() => {
	console.error("FAIL: a guest file operation hung");
	process.exit(1);
}, 45_000);
try {
	const project = join(root, "project");
	await mkdir(project);
	const vm = await boot(project, join(root, "disk.ext4"), { "/workspace": new RealFSProvider(project) }, {});
	try {
		const read = async (path) => Buffer.concat(await Array.fromAsync(readGuestFile(vm, path)));
		const stop = new AbortController();
		const running = vm.exec(["/bin/sleep", "1000"], { signal: stop.signal });
		running.result.catch(() => {});

		const large = Buffer.alloc(20 * 1024 * 1024, "0123456789abcdef\0\xff", "latin1");
		for (const content of ["", "héllo\n", "x".repeat(5748), large]) {
			for (const path of ["/tmp/a file", "/workspace/-file"]) {
				await writeGuestFile(vm, path, content);
				assert.ok((await read(path)).equals(Buffer.from(content)), `${path}, ${content.length} long`);
			}
		}
		assert.ok((await readFile(join(project, "-file"))).equals(large));

		for await (const chunk of readGuestFile(vm, "/tmp/a file")) {
			assert.ok(chunk.length < large.length);
			break;
		}
		await assert.rejects(read("/tmp/missing"), /No such file/);
		await assert.rejects(writeGuestFile(vm, "/etc/hosts", "x"), /Permission denied/);
		await assert.rejects(writeGuestFile(vm, "/etc/hosts", large), /Permission denied/);
		await assert.rejects(Array.fromAsync(readGuestFile(vm, "/tmp/a file", AbortSignal.abort())));
		stop.abort();
		console.log("PASS: guest files can be read and written while a command runs");
	} finally {
		await vm.close();
	}
} finally {
	clearTimeout(deadline);
	await rm(root, { recursive: true, force: true });
}
