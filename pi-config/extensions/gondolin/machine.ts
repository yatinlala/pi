import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { VM, type VMOptions } from "@earendil-works/gondolin";

const STORAGE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "pi-gondolin");
const MEMORY = "4G";

// A mounted ext4 disk must never have two writers. Concurrent sessions get
// distinct slots, reusing the first free one on the next launch.
export function reserveDisk(project: string) {
	const key = createHash("sha256").update(fs.realpathSync(project)).digest("hex");
	const dir = path.join(STORAGE, "projects", key);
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
//
// virtiofsd serves the host's Nix store read-only and exits with QEMU. It needs
// guest memory in a shared file (memfd).
export async function boot(project: string, disk: string, vfs: VMOptions["vfs"]) {
	if (!fs.existsSync(disk)) createDisk(disk);
	if (!fs.lstatSync(disk).isFile()) throw new Error(`Not a regular guest disk: ${disk}`);
	const dir = fs.mkdtempSync("/tmp/pi-qemu-");
	try {
		// Keep host paths out of shell and QEMU option syntax.
		fs.symlinkSync(disk, path.join(dir, "disk"));
		// Nix ignores store files that its database does not list. A running host
		// keeps changing its database, so the guest gets a copy.
		const packages = path.join(dir, "db.sqlite");
		execFileSync("sqlite3", ["-cmd", ".timeout 5000", "file:/nix/var/nix/db/db.sqlite?mode=ro", `VACUUM INTO '${packages}'`]);
		const qemuPath = path.join(dir, "qemu-system-x86_64");
		fs.writeFileSync(qemuPath, `#!/bin/sh
/usr/lib/virtiofsd --socket-path ${dir}/store.sock --shared-dir /nix/store --readonly --cache always </dev/null >${dir}/virtiofsd.log 2>&1 &
for i in $(seq 100); do [ -S ${dir}/store.sock ] && break; sleep .02; done
exec /usr/bin/qemu-system-x86_64 "$@" \\
  -drive file=${dir}/disk,format=raw,if=none,id=cache,discard=unmap \\
  -device virtio-blk-device,drive=cache \\
  -object memory-backend-memfd,id=mem,share=on,size=${MEMORY} -machine memory-backend=mem \\
  -chardev socket,id=store,path=${dir}/store.sock -device vhost-user-fs-device,chardev=store,tag=host-store \\
  -machine rtc=on \\
  -global virtio-mmio.force-legacy=false -device virtio-gpu-device -device virtio-mouse-device -device virtio-keyboard-device
`, { mode: 0o700 });
		const vm = await VM.create({
			sessionLabel: `pi ${path.basename(project)}`,
			sandbox: { imagePath: "pi-dev:nix", qemuPath, machineType: "microvm", autoRestart: false },
			rootfs: { mode: "cow", size: "16G" },
			tmpfs: {}, // Keep build scratch space on the disposable disk, not in RAM.
			memory: MEMORY,
			cpus: 4,
			env: { XDG_CACHE_HOME: "/cache", NIX_SSL_CERT_FILE: "/run/gondolin/ca-certificates.crt" },
			vfs,
		});
		return await initialize(vm, fs.readFileSync(packages));
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
}

// Print the versions of Nix and of the nix-direnv that the given direnvrc loads.
const VERSIONS = 'nix --version; source "$1" >/dev/null 2>&1; echo "nix-direnv ${NIX_DIRENV_VERSION:-not found}"';

/** Describes how the guest's Nix or nix-direnv version differs from the host's, or returns undefined if they match. */
export async function versionMismatch(vm: VM): Promise<string | undefined> {
	const direnvrc = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "direnv", "direnvrc");
	const [host, guest] = await Promise.all([
		promisify(execFile)("bash", ["-c", VERSIONS, "bash", direnvrc], { cwd: "/", timeout: 10_000 }),
		vm.exec(["/bin/bash", "-c", VERSIONS, "bash", "/etc/pi/nix-direnv"], { signal: AbortSignal.timeout(10_000) }),
	]);
	const guestLines = guest.stdout.trim().split("\n");
	const differences = host.stdout.trim().split("\n")
		.flatMap((line, index) => line === guestLines[index] ? [] : [`host ${line}, VM ${guestLines[index]}`]);
	if (!differences.length) return undefined;
	return `Host and VM versions differ: ${differences.join("; ")}. Dev shells may load slowly after each VM start. Update the older one: the VM's versions are set in pi-config/extensions/gondolin/build.sh.`;
}

// The guest's /nix/store is an overlay: host packages below, the guest's own
// above. The guest layer starts empty on every boot, so it never refers to
// packages that the host has since removed. Clients, including root, must use
// the daemon: opening /nix as a plain local store would bypass the layering.
async function initialize(vm: VM, packages: Buffer) {
	try {
		await vm.fs.writeFile("/tmp/db.sqlite", packages);
		await vm.fs.writeFile("/tmp/schema", fs.readFileSync("/nix/var/nix/db/schema"));
		// Gondolin extracts APKs without running pre-install scripts or OpenRC.
		const setup = await vm.exec(["/usr/bin/sudo", "-n", "/bin/sh", "-ec", `
			mount -o discard /dev/vdb /mnt
			rm -rf /mnt/nix /mnt/upper /mnt/work
			mkdir -p /mnt/nix/store /mnt/upper /mnt/work /mnt/cache /nix /cache /host/nix/store /host/nix/var/nix/db
			mv /tmp/db.sqlite /tmp/schema /host/nix/var/nix/db/
			modprobe overlay
			modprobe virtiofs
			mount -t virtiofs -o ro host-store /host/nix/store
			mount --bind /mnt/nix /nix
			mount -t overlay overlay -o lowerdir=/host/nix/store,upperdir=/mnt/upper,workdir=/mnt/work /nix/store
			printf 'store = daemon\\nextra-experimental-features = local-overlay-store read-only-local-store\\n' >> /etc/nix/nix.conf
			store='local-overlay://?lower-store=/host%3Fread-only%3Dtrue&upper-layer=/mnt/upper'
			mount --bind /mnt/cache /cache
			chown pi:pi /cache
			su-exec pi mkdir -p /cache/direnv/data
			addgroup -S nixbld
			for n in 0 1 2 3; do
				adduser -SH -G nixbld nixbld$n
				addgroup nixbld$n nixbld
			done
			export NIX_SSL_CERT_FILE=/run/gondolin/ca-certificates.crt
			unset NIX_REMOTE
			nix store info --store "$store"
			rm -f /nix/var/nix/daemon-socket/socket
			# Not nix-daemon --store: its worker processes would not get the store, read
			# "store = daemon" above and connect back to the daemon without end.
			nix daemon --store "$store" </dev/null >/var/log/nix-daemon.log 2>&1 &
			for i in $(seq 100); do
				[ -S /nix/var/nix/daemon-socket/socket ] && break
				sleep .05
			done
			# A real query: nix store info only does a handshake, without a working store.
			timeout 10 su-exec pi nix path-info --all --store daemon >/dev/null || { cat /var/log/nix-daemon.log >&2; exit 1; }
		`]);
		if (setup.exitCode !== 0) throw new Error(`Guest setup failed: ${setup.stderr}`);
		return vm;
	} catch (error) {
		await vm.close();
		throw error;
	}
}
