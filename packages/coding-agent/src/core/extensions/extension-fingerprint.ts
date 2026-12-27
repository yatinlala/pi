/** Detects whether the extensions on disk are still the ones that a build embedded. */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Hash every file in `dir`. An extension can import from any other, so they are only valid together.
 * Emacs lock files and installed dependencies are left out: the lockfile stands for the latter.
 */
export function fingerprintExtensions(dir: string): string {
	const hash = createHash("sha256");
	const add = (parent: string) => {
		for (const name of readdirSync(parent).sort()) {
			if (name === "node_modules" || name.startsWith(".#")) continue;
			const file = path.join(parent, name);
			if (statSync(file).isDirectory()) {
				add(file);
				continue;
			}
			const content = readFileSync(file);
			hash.update(`${path.relative(dir, file)}\0${content.length}\0`).update(content);
		}
	};
	add(dir);
	return hash.digest("hex");
}
