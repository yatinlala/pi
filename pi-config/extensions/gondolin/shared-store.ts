// The shared package disk: cache.nixos.org packages that every project VM reads.
// Project VMs cannot write to it. They only leave the names of packages they
// fetched; this module downloads those itself, in a VM without project files.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { RealFSProvider, type VM } from "@earendil-works/gondolin";
import { boot, STORAGE } from "./machine.ts";

const SHARED_DISK = path.join(STORAGE, "shared.ext4");
// Names come from untrusted guests.
const PACKAGE_NAME = /^[0-9a-z]{32}-[0-9a-zA-Z+._?=-]{1,211}$/;

/** Returns the shared disk, creating one without packages on first use. */
export async function sharedDisk(): Promise<string> {
	if (!fs.existsSync(SHARED_DISK)) await updateSharedDisk();
	return SHARED_DISK;
}

/** Saves the names of packages on a project's own disk for the next update. */
export async function recordPackages(vm: VM, disk: string): Promise<void> {
	const result = await vm.exec(["/bin/ls", "/mnt/upper"], { signal: AbortSignal.timeout(5000) });
	if (result.exitCode !== 0) throw new Error(`Cannot list guest packages: ${result.stderr}`);
	fs.writeFileSync(`${disk}.packages`, result.stdout);
}

function recordedPackages(): string[] {
	const files = fs.globSync(path.join(STORAGE, "projects/*/*.packages"));
	const names = files.flatMap((file) => fs.readFileSync(file, "utf8").split("\n"));
	return [...new Set(names)].filter((name) => PACKAGE_NAME.test(name) && !name.endsWith(".drv"));
}

/**
 * Adds recorded packages that cache.nixos.org has. Works on a copy and renames
 * it into place, so running VMs keep the disk they opened.
 */
export async function updateSharedDisk(): Promise<void> {
	fs.mkdirSync(STORAGE, { recursive: true, mode: 0o700 });
	const work = fs.mkdtempSync(path.join(STORAGE, "update-"));
	try {
		const disk = path.join(work, "shared.ext4");
		const empty = path.join(work, "workspace");
		fs.mkdirSync(empty);
		if (fs.existsSync(SHARED_DISK)) execFileSync("cp", ["--reflink=auto", "--sparse=always", SHARED_DISK, disk]);
		fs.writeFileSync(path.join(empty, "names"), recordedPackages().map((name) => `/nix/store/${name}\n`).join(""));
		const vm = await boot(empty, disk, { mounts: { "/workspace": new RealFSProvider(empty) } });
		try {
			// Missing packages are reported as null. The copy checks signatures.
			// Unmounting is required: readers skip the ext4 and SQLite journals.
			const result = await vm.exec(["/bin/bash", "-euo", "pipefail", "-c", `
				cache=https://cache.nixos.org
				if [ -s /workspace/names ]; then
					nix path-info --json --store $cache --stdin < /workspace/names > /tmp/info
					jq -r 'to_entries[] | select(.value != null) | .key' /tmp/info > /tmp/available
					[ ! -s /tmp/available ] || nix copy --from $cache --stdin < /tmp/available
				fi
				sudo pkill nix-daemon
				# The last SQLite connection to close writes the journal back.
				sudo nix path-info --store local --all >/dev/null
				for i in $(seq 100); do sudo umount /nix 2>/dev/null && break; sleep .05; done
				[ ! -s /mnt/nix/var/nix/db/db.sqlite-wal ]
				sudo umount /cache /mnt
			`]);
			if (result.exitCode !== 0) throw new Error(`Shared store update failed: ${result.stderr}`);
		} finally {
			await vm.close();
		}
		fs.renameSync(disk, SHARED_DISK);
	} finally {
		fs.rmSync(work, { recursive: true });
	}
}
