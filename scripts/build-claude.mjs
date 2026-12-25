// Install both musl binaries on the dedicated read-only mount. Execute them only inside Gondolin.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";

const registry = "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64-musl";
const update = process.env.PI_UPDATE_CLAUDE === "1";
const directory = "pi-config/build/claude";
const pin = `${directory}/claude.json`;
const binary = `${directory}/claude`;
const adapter = "claude-agent-acp";
const adapterUrl =
	"https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.120.0/claude-agent-acp-linux-x64-musl.tar.gz";
const adapterArchiveHash = "56fd2f00077733fb2ac6b9e5a4f10b66696093ba73a326668db15e27ef65b004";
const adapterHash = "721de0745ad31a6faabb8d7411a1ec27b0b142c4941e87b61f79a0e464639edd";
const release = existsSync(pin)
	? JSON.parse(await readFile(pin, "utf8"))
	: {
			version: "2.1.358",
			integrity: "sha512-4tCEWyxuCRkLzTjMtkGpLcbHZPBKBbZ0Wv/EgXGQEln1CGYOmo1Vv6lJ50dzXUAMryX0qF7YQp/BMDDna7eqxA==",
			sha256: "ef4c574a90b1cfe128cd39f4a607567fad10312e130db64057e9a60ed3c4c3ac",
		};
if (update) {
	const latest = JSON.parse(execFileSync("curl", ["-fsS", `${registry}/latest`], { encoding: "utf8" }));
	if (!/^\d+\.\d+\.\d+$/.test(latest.version) || !latest.dist.integrity.startsWith("sha512-")) {
		throw new Error("Invalid Claude Code release metadata");
	}
	if (release.version === latest.version && release.integrity !== latest.dist.integrity) {
		throw new Error("Claude Code archive integrity changed for the same version");
	}
	if (release.version !== latest.version) {
		release.version = latest.version;
		release.integrity = latest.dist.integrity;
		delete release.sha256;
	}
}
console.log(`Claude Code ${release.version}`);
const adapterPath = `${directory}/${adapter}`;
const reuseAdapter = existsSync(adapterPath) && (await digest(adapterPath, "sha256", "hex")) === adapterHash;
const reuseCli = existsSync(binary) && (await digest(binary, "sha256", "hex")) === release.sha256;
if (!update && reuseAdapter && reuseCli) process.exit(0);
await mkdir(directory, { recursive: true });
const stage = await mkdtemp("pi-config/build/.claude-");
try {
	const candidate = `${stage}/package/claude`;
	await mkdir(`${stage}/package`);
	if (reuseCli) await link(binary, candidate);
	else {
		const archive = `${stage}/claude.tgz`;
		const url = `${registry}/-/claude-code-linux-x64-musl-${release.version}.tgz`;
		execFileSync("curl", ["-fsS", "--retry", "2", url, "-o", archive]);
		if (`sha512-${await digest(archive, "sha512", "base64")}` !== release.integrity) {
			throw new Error("Claude Code archive failed integrity verification");
		}
		execFileSync("tar", ["-xzf", archive, "-C", stage, "package/claude"]);
		await chmod(candidate, 0o555);
	}
	const sha256 = await digest(candidate, "sha256", "hex");
	if (release.sha256 && sha256 !== release.sha256) throw new Error("Claude Code binary checksum mismatch");
	const stagedAdapter = `${stage}/package/${adapter}`;
	if (reuseAdapter) await link(adapterPath, stagedAdapter);
	else {
		const archive = `${stage}/adapter.tgz`;
		execFileSync("curl", ["-fsSL", "--retry", "2", adapterUrl, "-o", archive]);
		if ((await digest(archive, "sha256", "hex")) !== adapterArchiveHash)
			throw new Error("ACP archive checksum mismatch");
		// Ignore the bundled CLI. Always use the separately verified Anthropic release.
		execFileSync("tar", ["-xzf", archive, "-C", `${stage}/package`, adapter]);
		if ((await digest(stagedAdapter, "sha256", "hex")) !== adapterHash) throw new Error("ACP binary checksum mismatch");
		await chmod(stagedAdapter, 0o555);
	}
	if (update)
		execFileSync("bun", ["scripts/check-gondolin-claude.mjs", `${stage}/package`], { stdio: "inherit" });
	await writeFile(`${stage}/claude.json`, `${JSON.stringify({ ...release, sha256 }, null, 2)}\n`);
	if (!reuseAdapter) await rename(stagedAdapter, adapterPath);
	if (!reuseCli) await rename(candidate, binary);
	await rename(`${stage}/claude.json`, pin);
} finally {
	await rm(stage, { recursive: true, force: true });
}

async function digest(file, algorithm, encoding) {
	const hash = createHash(algorithm);
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest(encoding);
}
