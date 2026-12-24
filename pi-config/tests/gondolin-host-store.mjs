// Linux host: node tests/gondolin-host-store.mjs. Requires the pi-dev:nix image and Nix.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RealFSProvider } from '../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js';

const cacheHome = path.join(os.homedir(), '.cache');
const root = fs.mkdtempSync(path.join(cacheHome, 'pi-host-store-test-'));
fs.symlinkSync(path.join(cacheHome, 'gondolin'), path.join(root, 'gondolin'));
process.env.XDG_CACHE_HOME = root;
const { boot, reserveDisk, versionMismatch } = await import('../extensions/gondolin/machine.ts');

const project = path.join(root, 'project');
fs.mkdirSync(project);
const file = path.join(root, 'host-probe');
fs.writeFileSync(file, `host ${root}`);
const hostPath = execFileSync('nix-store', ['--add', file], { encoding: 'utf8' }).trim();

async function session(command) {
  const slot = reserveDisk(project);
  const vm = await boot(project, slot.disk, { mounts: { '/workspace': new RealFSProvider(project) } });
  try {
    const result = await vm.exec(['/bin/bash', '-lec', command], { cwd: '/workspace' });
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    return result.stdout.trim();
  } finally {
    await vm.close();
    slot.release();
  }
}

try {
  const slot = reserveDisk(project);
  const vm = await boot(project, slot.disk, { mounts: { '/workspace': new RealFSProvider(project) } });
  const hostPathVariable = process.env.PATH;
  try {
    assert.equal(await versionMismatch(vm), undefined);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'nix'), '#!/bin/sh\necho "nix (Nix) 9.9.9"\n', { mode: 0o755 });
    process.env.PATH = `${bin}:${hostPathVariable}`;
    assert.match(await versionMismatch(vm), /host nix \(Nix\) 9\.9\.9, VM nix \(Nix\) [\d.]+\. /);
  } finally {
    process.env.PATH = hostPathVariable;
    await vm.close();
    slot.release();
  }
  const built = await session(`
    nix path-info --offline ${hostPath} >&2
    test "$(cat ${hostPath})" = 'host ${root}'
    test -z "$(ls /mnt/upper)"
    # Guest root can change its own view, never the host store.
    ! sudo touch /host/nix/store/guest-probe
    sudo mount -o remount,rw /host/nix/store
    ! sudo touch /host/nix/store/guest-probe
    ! sudo rm -f /host/nix/store/${path.basename(hostPath)}
    sudo rm -f ${hostPath}
    test ! -e ${hostPath}
    cat > /tmp/probe.nix <<'NIX'
    derivation { name = "guest-probe"; system = "x86_64-linux"; builder = "/bin/sh"; args = [ "-c" "echo built > $out" ]; }
NIX
    nix-build --no-out-link /tmp/probe.nix
    touch /cache/warm
    sync
  `);
  assert.equal(fs.readFileSync(hostPath, 'utf8'), `host ${root}`);
  assert.ok(!fs.existsSync(built));
  await session(`test -f /cache/warm; test ! -e ${built}; test "$(cat ${hostPath})" = 'host ${root}'; nix path-info --offline ${hostPath}`);
  console.log('PASS: version mismatch reported, host packages readable and known to Nix, host store unchanged, guest packages discarded, cache kept');
} finally {
  execFileSync('nix-store', ['--delete', hostPath], { stdio: 'ignore' });
  fs.rmSync(root, { recursive: true });
}
