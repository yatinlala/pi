// Run on the host with node or bun: pi-config/tests/check-phone.mjs. Requires the pi-dev:nix image and pi-config/build/phone.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { boot } from "../extensions/gondolin/machine.ts";
import { ReadonlyProvider, RealFSProvider } from "../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js";

const root = mkdtempSync("/var/tmp/pi-phone-");
const project = join(root, "project");
mkdirSync(project);
const vm = await boot(project, join(root, "vm.ext4"), {
	"/workspace": new RealFSProvider(project),
	"/pi-config": new ReadonlyProvider(new RealFSProvider(realpathSync(resolve(import.meta.dirname, "..")))),
});
async function phone(command) {
	const { exitCode, stdout, stderr } = await vm.exec(["/bin/bash", "-lc", command], { cwd: "/workspace", signal: AbortSignal.timeout(150_000) });
	assert.equal(exitCode, 0, `${command}: ${stdout}${stderr}`);
	return stdout;
}
try {
	const started = Date.now();
	assert.match(await phone("phone start --width 720 --height 1280"), /^Android \d+ \(API \d+\), Physical size: 720x1280$/m);
	console.log(`Started in ${Math.round((Date.now() - started) / 1000)} s`);
	await phone("adb shell am start -W -a android.settings.SETTINGS");
	const search = /^(\d+ \d+) Search.*$/m.exec(await phone("phone ui"));
	assert.ok(search, "Settings has no search field");
	await phone(`phone tap ${search[1]}; sleep 2; phone type "it's a & b"; sleep 1`);
	assert.match(await phone("phone ui"), /it's a & b/);
	await phone("phone screenshot s.png");
	assert.equal(readFileSync(join(project, "s.png"), "latin1").slice(1, 4), "PNG");
	assert.match(await phone(`adb shell 'printf "HEAD / HTTP/1.0\\r\\nHost: example.com\\r\\n\\r\\n" | nc -w 10 example.com 80'`), /^HTTP\/1/);
	await phone("phone stop");
	assert.equal(await phone("phone status 2>/dev/null || echo stopped"), "stopped\n");
	console.log("PASS: the phone starts, takes input, shows its screen, has network access and stops");
} finally {
	await vm.close();
	rmSync(root, { recursive: true });
}
