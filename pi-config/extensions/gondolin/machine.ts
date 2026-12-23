import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VM, type VMOptions } from "@earendil-works/gondolin";

// A mounted ext4 disk must never have two writers. Concurrent sessions get
// distinct slots, reusing the first free one on the next launch.
export function reserveDisk(project: string) {
	const key = createHash("sha256").update(fs.realpathSync(project)).digest("hex");
	const dir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "pi-gondolin", key);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (let slot = 0; ; slot++) {
		const disk = path.join(dir, `${slot}.ext4`);
		const lock = fs.openSync(`${disk}.lock`, "a", 0o600);
		const result = spawnSync("flock", ["-n", "0"], { stdio: [lock, "ignore", "inherit"] });
		if (result.status === 0) return { disk, release: () => fs.closeSync(lock) };
		fs.closeSync(lock);
		if (result.status !== 1) throw result.error ?? new Error(`Cannot lock ${disk}`);
	}
}

function createDisk(disk: string) {
	// Publish only a fully formatted disk. Never run mkfs on an existing path.
	const dir = fs.mkdtempSync(`${disk}-`);
	try {
		const image = path.join(dir, "cache.ext4");
		execFileSync("mkfs.ext4", ["-q", "-F", "-E", "lazy_journal_init=1", image, "32G"]);
		fs.renameSync(image, disk);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
}

// Gondolin 0.14 only exposes the root drive. Append a raw virtio disk and
// a software-only display via its QEMU launcher hook. No host GPU or sockets.
// Without the clock (rtc) the guest kernel waits 1.2 s for it at every boot.
export async function boot(project: string, disk: string, vfs: VMOptions["vfs"]) {
	if (!fs.existsSync(disk)) createDisk(disk);
	if (!fs.lstatSync(disk).isFile()) throw new Error(`Not a regular guest disk: ${disk}`);
	const dir = fs.mkdtempSync("/tmp/pi-qemu-");
	try {
		// Keep host paths out of shell and QEMU option syntax.
		fs.symlinkSync(disk, path.join(dir, "disk"));
		const qemuPath = path.join(dir, "qemu-system-x86_64");
		fs.writeFileSync(qemuPath, `#!/bin/sh
exec /usr/bin/qemu-system-x86_64 "$@" \\
  -drive file=${dir}/disk,format=raw,if=none,id=cache,discard=unmap \\
  -device virtio-blk-device,drive=cache \\
  -machine rtc=on \\
  -global virtio-mmio.force-legacy=false -device virtio-gpu-device -device virtio-mouse-device -device virtio-keyboard-device
`, { mode: 0o700 });
		const vm = await VM.create({
			sessionLabel: `pi ${path.basename(project)}`,
			sandbox: { imagePath: "pi-dev:nix", qemuPath, machineType: "microvm", autoRestart: false },
			rootfs: { mode: "cow", size: "16G" },
			tmpfs: {}, // Keep build scratch space on the disposable disk, not in RAM.
			memory: "4G",
			cpus: 4,
			env: { XDG_CACHE_HOME: "/cache", NIX_SSL_CERT_FILE: "/run/gondolin/ca-certificates.crt" },
			vfs,
		});
		return await initialize(vm);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
}

async function initialize(vm: VM) {
	try {
		// Gondolin extracts APKs without running pre-install scripts or OpenRC.
		const setup = await vm.exec(["/usr/bin/sudo", "-n", "/bin/sh", "-ec", `
			mount -o discard /dev/vdb /mnt
			mkdir -p /mnt/nix /mnt/cache /nix /cache
			mount --bind /mnt/nix /nix
			mount --bind /mnt/cache /cache
			# Migrate caches created before the switch to an ordinary guest user.
			if [ "$(stat -c %u /cache)" != "$(id -u pi)" ]; then chown -Rh pi:pi /cache; fi
			su-exec pi mkdir -p /cache/direnv/data
			addgroup -S nixbld
			for n in 0 1 2 3; do
				adduser -SH -G nixbld nixbld$n
				addgroup nixbld$n nixbld
			done
			export NIX_SSL_CERT_FILE=/run/gondolin/ca-certificates.crt
			unset NIX_REMOTE
			nix store info
			rm -f /nix/var/nix/daemon-socket/socket
			nix-daemon </dev/null >/var/log/nix-daemon.log 2>&1 &
			for i in $(seq 100); do
				[ -S /nix/var/nix/daemon-socket/socket ] && break
				sleep .05
			done
			su-exec pi nix store info --store daemon || { cat /var/log/nix-daemon.log >&2; exit 1; }
		`]);
		if (setup.exitCode !== 0) throw new Error(`Guest setup failed: ${setup.stderr}`);
		return vm;
	} catch (error) {
		await vm.close();
		throw error;
	}
}
