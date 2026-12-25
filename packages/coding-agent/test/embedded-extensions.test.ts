import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddedExtension } from "../src/core/extensions/embedded-factories.ts";
import { fingerprintExtension } from "../src/core/extensions/extension-fingerprint.ts";
import { loadExtensions } from "../src/core/extensions/loader.ts";

const { embeddedFactories } = vi.hoisted(() => ({ embeddedFactories: new Map<string, EmbeddedExtension>() }));
vi.mock("../src/core/extensions/embedded-factories.ts", () => ({ embeddedFactories }));

describe("embedded extensions", () => {
	let agentDir: string;
	let extensionsDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-embedded-"));
		extensionsDir = join(agentDir, "extensions");
		mkdirSync(join(extensionsDir, "tool", "node_modules"), { recursive: true });
		writeFileSync(
			join(extensionsDir, "tool", "index.ts"),
			`import { name } from "./name.ts";\nexport default (pi) => pi.registerCommand(name, { handler: async () => {} });`,
		);
		writeFileSync(join(extensionsDir, "tool", "name.ts"), `export const name = "disk";`);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		embeddedFactories.set("tool/index.ts", {
			factory: (pi) => pi.registerCommand("embedded", { handler: async () => {} }),
			fingerprint: fingerprintExtension(extensionsDir, "tool/index.ts"),
		});
	});

	afterEach(() => {
		embeddedFactories.clear();
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function loadedCommands(): Promise<string[]> {
		const { extensions, errors } = await loadExtensions([join(extensionsDir, "tool", "index.ts")], agentDir);
		expect(errors).toEqual([]);
		return extensions.flatMap((extension) => [...extension.commands.keys()]);
	}

	it("uses the embedded copy while the source is unchanged", async () => {
		writeFileSync(join(extensionsDir, "tool", "node_modules", "dependency.js"), "");
		// An editor's lock file points nowhere.
		symlinkSync("user@host.1", join(extensionsDir, "tool", ".#name.ts"));
		expect(await loadedCommands()).toEqual(["embedded"]);
	});

	it("includes hidden source directories in the fingerprint", async () => {
		mkdirSync(join(extensionsDir, "tool", ".internal"));
		writeFileSync(join(extensionsDir, "tool", ".internal", "helper.ts"), "export const value = 1;");
		expect(await loadedCommands()).toEqual(["disk"]);
	});

	it("loads from disk once any file of the extension changed", async () => {
		writeFileSync(join(extensionsDir, "tool", "name.ts"), `export const name = "edited";`);
		expect(await loadedCommands()).toEqual(["edited"]);
	});
});
