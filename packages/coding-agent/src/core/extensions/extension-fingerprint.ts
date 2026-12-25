/** Tells whether an extension on disk is still the one a build embedded. */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Hash the file or directory in `extensionsDir` that holds the entry `key` (a path relative to it).
 * Emacs lock files and installed dependencies are left out: the lockfile stands for the latter.
 */
export function fingerprintExtension(extensionsDir: string, key: string): string {
	const hash = createHash("sha256");
	const add = (file: string, name: string) => {
		if (statSync(file).isDirectory()) {
			for (const child of readdirSync(file).sort()) {
				if (child !== "node_modules" && !child.startsWith(".#")) add(path.join(file, child), `${name}/${child}`);
			}
			return;
		}
		const content = readFileSync(file);
		hash.update(`${name}\0${content.length}\0`).update(content);
	};
	const root = key.split(/[\\/]/)[0]!;
	add(path.join(extensionsDir, root), root);
	return hash.digest("hex");
}
