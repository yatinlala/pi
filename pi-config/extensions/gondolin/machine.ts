import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type HttpHooks, ReadonlyProvider, RealFSProvider, type VirtualProvider, VM } from "@earendil-works/gondolin";

export const STORAGE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "pi-gondolin");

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

const EXTENSION = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "extensions/gondolin");
// The only hosts that need the HTTP hooks. Others get an untouched connection, so guests see their real certificates.
process.env.GONDOLIN_TLS_INTERCEPT_HOSTS = "api.anthropic.com,pi-host.invalid";

// Gondolin only exposes the root drive. This launcher adds the disk it is named
// after, the agents' read-only disks, a balloon that returns freed guest memory to
// the host, and a software-only display. No host GPU or sockets. Gondolin's file
// server takes 100 ms to set up each queue, and more than one does not read files faster.
const launcher = (agents: Record<string, string>) => `#!/bin/sh
for arg; do
  shift
  case $arg in vhost-user-fs-device,*) arg=\${arg%num-request-queues=*}num-request-queues=1 ;; esac
  set -- "$@" "$arg"
done
exec /usr/bin/qemu-system-x86_64 "$@" \\
  -drive "file=\${0%.qemu-x86_64},format=raw,if=none,id=cache,discard=unmap" \\
  -device virtio-blk-device,drive=cache \\
${Object.entries(agents).map(([name, disk]) => `  -drive "file=\${0%/projects/*}/agents/${path.basename(disk)},format=raw,if=none,id=${name},readonly=on" \\
  -device virtio-blk-device,drive=${name},serial=${name} \\
`).join("")}  -device virtio-balloon-device,free-page-reporting=on \\
  -global virtio-mmio.force-legacy=false -device virtio-gpu-device -device virtio-mouse-device -device virtio-keyboard-device
`;

/** Start a guest. `agents` has a disk for each agent, by name, to use instead of its mounted directory. */
export async function boot(project: string, disk: string, mounts: Record<string, VirtualProvider>, httpHooks?: HttpHooks, agents: Record<string, string> = {}) {
	// Gondolin with tls-intercept-hosts.patch, built by build.sh. The extension can be a link.
	process.env.GONDOLIN_NATIVE_BIN ??= path.resolve(fs.realpathSync(EXTENSION), "../../build/gondolin-daemon/bin/gondolin");
	if (!fs.existsSync(disk)) createDisk(disk);
	const qemuPath = `${disk}.qemu-x86_64`;
	// Gondolin checks QEMU's features again whenever this file changes.
	const qemu = launcher(agents);
	if (!fs.existsSync(qemuPath) || fs.readFileSync(qemuPath, "utf8") !== qemu) fs.writeFileSync(qemuPath, qemu, { mode: 0o700 });
	// Each disk has its own /cache, but an environment approved in one guest of this project is approved in all.
	const approvals = path.join(path.dirname(disk), "direnv");
	fs.mkdirSync(approvals, { recursive: true, mode: 0o700 });
	const gitIdentity = ["user.name", "user.email"].map((key) => hostGitConfig(project, key));
	const approved = approvedOnHost(project);
	const vm = await VM.create({
		sessionLabel: `pi ${path.basename(project)}`,
		httpHooks,
		sandbox: { imagePath: "pi-dev:nix", vmm: "qemu", qemuPath, machineType: "microvm", autoRestart: false },
		tmpfs: {}, // Keep build scratch space on the disposable disk, not in RAM.
		memory: "8G",
		cpus: 6,
		env: { XDG_CACHE_HOME: "/cache", RUSTUP_HOME: "/cache/rustup", CARGO_HOME: "/cache/cargo", NIX_SSL_CERT_FILE: "/run/gondolin/ca-certificates.crt" },
		vfs: { mounts: { ...mounts, "/host/direnv": new RealFSProvider(approvals), "/host/nix/store": new ReadonlyProvider(new RealFSProvider("/nix/store")) } },
	});
	return initialize(vm, copyNixDatabase(), gitIdentity, approved);
}

/** The host's value of a git setting in `project`, or "" if it is unset. */
function hostGitConfig(project: string, key: string): string {
	return execFileSync("git", ["config", "--default", "", "--get", key], { cwd: project, encoding: "utf8" }).trim();
}

/** Whether the user has approved the project's current .envrc with direnv on the host. */
function approvedOnHost(project: string): boolean {
	// Without its own .envrc, direnv would report one from a parent directory, which the guest does not have.
	if (!fs.existsSync(path.join(project, ".envrc"))) return false;
	return isApproved(execFileSync("direnv", ["status", "--json"], { cwd: project, encoding: "utf8" }));
}

/** Whether `direnv status --json` found an approved .envrc. direnv reports 0 for approved, 1 for not approved and 2 for denied. */
const isApproved = (status: string) => JSON.parse(status).state.foundRC?.allowed === 0;

/** Whether the project has an .envrc that the guest does not load because nobody approved it. */
export async function direnvBlocked(vm: VM): Promise<boolean> {
	const result = await vm.exec(["/bin/sh", "-c", "[ ! -e .envrc ] || direnv status --json"], { cwd: "/workspace", signal: AbortSignal.timeout(10_000) });
	if (result.exitCode !== 0) throw new Error(`direnv status failed: ${result.stderr}`);
	return result.stdout !== "" && !isApproved(result.stdout);
}

/** Request the size of the inactive file cache once. Defer if background work keeps the guest busy. */
export async function reclaimCache(vm: VM): Promise<"busy" | "done"> {
	const result = await vm.exec(["/usr/bin/sudo", "-n", "/usr/bin/python3", "-I", "-c", `
import os
if os.getloadavg()[0] >= 0.25:
    print("busy")
else:
    with open("/proc/meminfo") as info:
        kb = next(int(line.split()[1]) for line in info if line.startswith("Inactive(file):"))
    if kb:
        try:
            with open("/sys/devices/system/node/node0/reclaim", "w") as reclaim:
                reclaim.write(f"{kb}K")
        except BlockingIOError:
            pass  # EAGAIN means the kernel reclaimed less than requested.
`], { signal: AbortSignal.timeout(30_000) });
	if (result.exitCode !== 0) throw new Error(result.stderr || `Guest reclaim exited with ${result.exitCode}`);
	return result.stdout.trim() === "busy" ? "busy" : "done";
}

// Nix ignores store files that its database does not list. A running host keeps
// changing its database, so the guest gets a copy.
function copyNixDatabase(): Buffer {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-nix-db-"));
	try {
		const copy = path.join(dir, "db.sqlite");
		execFileSync("sqlite3", ["-cmd", ".timeout 5000", "file:/nix/var/nix/db/db.sqlite?mode=ro", `VACUUM INTO '${copy}'`]);
		return fs.readFileSync(copy);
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
async function initialize(vm: VM, packages: Buffer, gitIdentity: string[], approved: boolean) {
	try {
		await vm.fs.writeFile("/tmp/db.sqlite", packages);
		await vm.fs.writeFile("/tmp/schema", fs.readFileSync("/nix/var/nix/db/schema"));
		// Gondolin extracts APKs without running pre-install scripts or OpenRC.
		const setup = await vm.exec(["/usr/bin/sudo", "-n", "/bin/sh", "-ec", `
			[ -z "$1" ] || git config --system user.name "$1"
			[ -z "$2" ] || git config --system user.email "$2"
			mount -o discard /dev/vdb /mnt
			rm -rf /mnt/nix /mnt/upper /mnt/work
			mkdir -p /mnt/nix/store /mnt/upper /mnt/work /mnt/cache /nix /cache /host/nix/var/nix/db
			mv /tmp/db.sqlite /tmp/schema /host/nix/var/nix/db/
			modprobe overlay
			mount --bind /mnt/nix /nix
			mount -t overlay overlay -o lowerdir=/host/nix/store,upperdir=/mnt/upper,workdir=/mnt/work /nix/store
			printf 'store = daemon\\nextra-experimental-features = local-overlay-store read-only-local-store\\n' >> /etc/nix/nix.conf
			store='local-overlay://?lower-store=/host%3Fread-only%3Dtrue&upper-layer=/mnt/upper'
			mount --bind /mnt/cache /cache
			chown pi:pi /cache
			su-exec pi mkdir -p /cache/direnv/data
			mount --bind /host/direnv /cache/direnv/data
			[ -z "$3" ] || su-exec pi direnv allow /workspace
			for dev in /sys/block/vd*; do
				agent=$(cat "$dev/serial")
				[ -z "$agent" ] || mount -o ro "/dev/\${dev##*/}" "/opt/$agent"
			done
			addgroup -S nixbld
			for n in 0 1 2 3; do
				adduser -SH -G nixbld nixbld$n
				addgroup nixbld$n nixbld
			done
			ln -s /pi-config/build/phone/bin/phone /pi-config/build/phone/bin/adb /usr/local/bin/
			# After a build, free memory can be fragmented. Report blocks as small as 16 KiB (four pages).
			echo 2 > /sys/module/page_reporting/parameters/page_reporting_order
			export NIX_SSL_CERT_FILE=/run/gondolin/ca-certificates.crt
			unset NIX_REMOTE
			rm -f /nix/var/nix/daemon-socket/socket
			# Not nix-daemon --store: its worker processes would not get the store, read
			# "store = daemon" above and connect back to the daemon without end.
			nix daemon --store "$store" </dev/null >/var/log/nix-daemon.log 2>&1 &
			for i in $(seq 500); do
				[ -S /nix/var/nix/daemon-socket/socket ] && break
				sleep .01
			done
			# A real query: nix store info only does a handshake, without a working store.
			timeout 10 su-exec pi nix path-info --all --store daemon >/dev/null || { cat /var/log/nix-daemon.log >&2; exit 1; }
		`, "sh", ...gitIdentity, approved ? "approved" : ""]);
		if (setup.exitCode !== 0) throw new Error(`Guest setup failed: ${setup.stderr}`);
		return vm;
	} catch (error) {
		await vm.close();
		throw error;
	}
}
