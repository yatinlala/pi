// Read-only disks with the agents' programs, shared by all guests. A guest starts and runs a program of this size
// much faster from a disk than from a mounted host directory.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STORAGE } from "./machine.ts";

const DISKS = path.join(STORAGE, "agents");

// Another Pi may build the same disk, so this takes a lock. Only a complete disk gets its final name. Older versions
// can go: a running guest keeps its open file. The build outlives this Pi and yields to other disk users.
const BUILD = `
	exec 9>"$2/$1.lock"; flock -n 9 || exit 0
	[ ! -e "$4" ] || exit 0
	rm -f "$2/$1.tmp"
	size=$(( $(du -sLm --apparent-size "$3" | cut -f1) * 105 / 100 + 16 ))
	mkfs.ext4 -q -F -O ^has_journal -m 0 -d "$3" "$2/$1.tmp" "\${size}M" || { rm -f "$2/$1.tmp"; exit 1; }
	rm -f "$2/$1-"*.ext4
	mv "$2/$1.tmp" "$4"
`;

/** Where the disk for the current files of `source` is, or will be. */
function diskPath(name: string, source: string): string {
	const files = fs.readdirSync(source).sort().map((file) => {
		const { size, mtimeMs } = fs.statSync(path.join(source, file));
		return [file, size, mtimeMs];
	});
	const version = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);
	return path.join(DISKS, `${name}-${version}.ext4`);
}

/** The disks that are ready, by agent. Until one is, the guest runs that agent from its mounted directory. */
export function agentDisks(sources: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(sources).map(([name, source]) => [name, diskPath(name, source)]).filter(([, disk]) => fs.existsSync(disk)),
	);
}

/** Build the missing disks in the background, for the next guests. */
export function buildAgentDisks(sources: Record<string, string>): void {
	fs.mkdirSync(DISKS, { recursive: true, mode: 0o700 });
	for (const [name, source] of Object.entries(sources)) {
		const disk = diskPath(name, source);
		if (fs.existsSync(disk)) continue;
		const build = spawn("nice", ["ionice", "-c", "3", "sh", "-c", BUILD, "sh", name, DISKS, source, disk], { detached: true, stdio: "ignore" });
		// Without the disk, agents only start more slowly.
		build.on("error", () => {});
		build.unref();
	}
}
