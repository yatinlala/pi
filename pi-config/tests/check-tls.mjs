// Run on the host with node or bun: pi-config/tests/check-tls.mjs. Requires the pi-dev:nix image and network access.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../extensions/gondolin/machine.ts";
import { RealFSProvider } from "../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js";

const root = mkdtempSync(join(tmpdir(), "pi-tls-"));
const project = join(root, "project");
mkdirSync(project);
const seen = new Set();
const vm = await boot(project, join(root, "vm.ext4"), { "/workspace": new RealFSProvider(project) }, {
	// Never forward a request.
	onRequest(request) {
		const { host } = new URL(request.url);
		seen.add(host);
		return new Response(`hook ${host}`);
	},
});
const curl = async (url) => {
	const { stdout, stderr } = await vm.exec(["curl", "-sv", "-m", "15", url]);
	return { body: stdout, issuer: /issuer: (.*)/.exec(stderr)?.[1] };
};
try {
	const hosts = ["api.anthropic.com", "pi-host.invalid"];
	for (const host of hosts) assert.deepEqual(await curl(`https://${host}/`), { body: `hook ${host}`, issuer: "CN=gondolin-mitm-ca" });
	const site = await curl("https://example.com/");
	assert.match(site.body, /Example Domain/);
	assert.doesNotMatch(site.issuer, /gondolin/);
	// This public name has the address 127.0.0.1.
	assert.deepEqual(await curl("https://localtest.me/"), { body: "", issuer: undefined });
	assert.deepEqual([...seen], hosts);
	console.log("PASS: only Pi's hosts are decrypted, other sites keep their certificate, internal addresses are blocked");
} finally {
	await vm.close();
	rmSync(root, { recursive: true });
}
