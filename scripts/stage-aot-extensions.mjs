// Stage local extension sources and generate static imports for Bun AOT.
import { cpSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fingerprintExtensions } from "../packages/coding-agent/src/core/extensions/extension-fingerprint.ts";
import { readPiManifest } from "../packages/coding-agent/src/core/pi-manifest.ts";

const [source, stage, registry] = process.argv.slice(2);

rmSync(stage, { recursive: true, force: true });
// Follow source links so build adjustments cannot modify installed files.
cpSync(source, stage, { recursive: true, dereference: true });

const entries = new Set();
for (const entry of readdirSync(stage, { withFileTypes: true })) {
	const entryPath = path.resolve(stage, entry.name);
	if (entry.isFile() && /\.(ts|js)$/.test(entry.name)) {
		entries.add(entryPath);
	} else if (entry.isDirectory()) {
		const declared = readPiManifest(path.join(entryPath, "package.json"))?.extensions ?? [];
		const existing = declared.map((file) => path.resolve(entryPath, file)).filter(existsSync);
		if (existing.length === 0) {
			const index = ["index.ts", "index.js"].map((file) => path.join(entryPath, file)).find(existsSync);
			if (index) existing.push(index);
		}
		for (const file of existing) {
			entries.add(file);
		}
	}
}

const imports = [];
const factories = [];
for (const entry of entries) {
	const key = path.relative(stage, entry);
	if (key.startsWith("../") || key === "..") {
		throw new Error(`Extension entry is outside the staged directory: ${key}`);
	}
	const binding = `extension${imports.length}`;
	const specifier = `./${path.relative(path.dirname(registry), entry)}`;
	imports.push(`import ${binding} from ${JSON.stringify(specifier)};`);
	factories.push(`  [${JSON.stringify(key)}, ${binding}],`);
}
const fingerprint = `export const embeddedFingerprint = "${fingerprintExtensions(source)}";`;
writeFileSync(registry, [...imports, "export const embeddedFactories = new Map([", ...factories, "]);", fingerprint, ""].join("\n"));
