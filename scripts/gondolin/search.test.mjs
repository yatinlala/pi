// Run with bun test scripts/gondolin/search.test.mjs after building pi-coding-agent.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { createFindTool, createGrepTool } from "@earendil-works/pi-coding-agent";
import { guestFind, guestGrep } from "../../pi-config/extensions/gondolin/search.ts";

// Exercise the guest argv with real fd and rg, without starting a VM.
const vm = {
	fs: { stat },
	exec([binary, ...args], options) {
		if (!options) {
			const result = spawnSync(basename(binary), args, { encoding: "utf8" });
			if (result.error) throw result.error;
			return { ...result, ok: result.status === 0, exitCode: result.status };
		}
		const child = spawn(basename(binary), args, { cwd: options.cwd });
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.result = new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (exitCode) => resolve({ exitCode, stderr }));
		});
		return child;
	},
};

const host = "/host/checkout";
const guest = (file) => file.replace(host, import.meta.dir);

test("find returns paths relative to the translated search root", async () => {
	const find = createFindTool(host, { operations: {
		exists: () => true,
		glob: (pattern, root, { limit }) => guestFind(vm, guest(root), pattern, limit),
	} });
	const result = await find.execute("find", { path: host, pattern: "search.test.mjs" });
	assert.equal(result.content[0].text, "search.test.mjs");
});

test("grep reports an extra match even inside trailing context", async () => {
	const grep = createGrepTool(host, { operations: guestGrep(vm, guest) });
	const result = await grep.execute("grep", { path: host, glob: "search.test.mjs", pattern: "^import", limit: 1, context: 2 });
	assert.equal(result.details.matchLimitReached, 1);
	assert.match(result.content[0].text, /:2: import .*\nsearch.test.mjs-3- import .*\nsearch.test.mjs-4- import /);
});
