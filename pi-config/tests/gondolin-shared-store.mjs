// Linux host: node tests/gondolin-shared-store.mjs. Requires the pi-dev:nix image and network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QemuNetworkBackend } from '../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/qemu/net.js';
import { RealFSProvider } from '../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js';

const cacheHome = path.join(os.homedir(), '.cache');
const root = fs.mkdtempSync(path.join(cacheHome, 'pi-shared-store-test-'));
fs.symlinkSync(path.join(cacheHome, 'gondolin'), path.join(root, 'gondolin'));
process.env.XDG_CACHE_HOME = root;
const { boot, reserveDisk } = await import('../extensions/gondolin/machine.ts');
const { recordPackages, sharedDisk, updateSharedDisk } = await import('../extensions/gondolin/shared-store.ts');

// Pi runs in Bun, where Gondolin reads the TLS server name before the handshake.
// Its Node path breaks TLS session resumption, so downloads fail. Use Bun's here.
const { handleTlsData } = QemuNetworkBackend.prototype;
QemuNetworkBackend.prototype.handleTlsData = function (...args) {
  this.tlsSniPreparse = true;
  return handleTlsData.apply(this, args);
};

const GAWK = '/nix/store/2xq9rayckw8zq26k274xxlikn77jn60j-gawk-5.3.2';
const started = Date.now();
const log = (text) => console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);

async function open(name) {
  const project = path.join(root, name);
  fs.mkdirSync(project, { recursive: true });
  const slot = reserveDisk(project);
  const vm = await boot(project, slot.disk, { mounts: { '/workspace': new RealFSProvider(project) } }, await sharedDisk());
  return {
    async run(command) {
      const result = await vm.exec(['/bin/bash', '-lec', command], { cwd: '/workspace' });
      assert.equal(result.exitCode, 0, `${command}\n${result.stderr}${result.stdout}`);
      return result.stdout.trim();
    },
    async close() {
      await recordPackages(vm, slot.disk);
      await vm.close();
      slot.release();
    },
  };
}

try {
  let first = await open('first');
  log('empty shared disk boots');
  await first.run(`nix-store --realise ${GAWK}`);
  const built = await first.run(`
    cat > /tmp/probe.nix <<'NIX'
    derivation {
      name = "probe"; system = "x86_64-linux"; builder = "/bin/sh";
      args = [ "-c" "echo \${builtins.storePath ${GAWK}} > $out" ];
    }
NIX
    nix-build --no-out-link /tmp/probe.nix`);
  await first.run('touch /cache/warm; sync');
  await first.close();
  log('project fetched a package and built its own');

  const running = await open('running');
  await updateSharedDisk();
  log('shared disk replaced while a VM uses the old one');
  await running.run('nix store info; touch /cache/x');
  await running.run(`test ! -e ${GAWK}`);
  await running.close();
  execFileSync('e2fsck', ['-fn', await sharedDisk()], { stdio: 'pipe' });

  const second = await open('second');
  assert.equal(await second.run(`${GAWK}/bin/awk 'BEGIN { print 42 }'`), '42');
  await second.run(`nix path-info --offline ${GAWK}`);
  await second.run(`test ! -e ${built}`);
  assert.equal(await second.run('ls /mnt/upper'), '');
  await second.run(`! sudo dd if=/dev/zero of=$(findmnt -no SOURCE /shared 2>/dev/null || awk '$2=="/shared"{print $1}' /proc/mounts) bs=512 count=1 oflag=direct`);
  await second.close();
  log('new project uses it without a download, cannot write it, and does not see local builds');

  first = await open('first');
  await first.run(`test -f /cache/warm; test "$(cat ${built})" = ${GAWK}; nix path-info --offline -r ${built}`);
  await first.run('sudo nix-store --verify --check-contents');
  console.log('before:', (await first.run('ls /mnt/upper; du -sm /mnt/upper 2>/dev/null')).replaceAll('\n', ' '));
  await first.run('nix store optimise');
  console.log('after: ', (await first.run('ls /mnt/upper; du -sm /mnt/upper 2>/dev/null')).replaceAll('\n', ' '));
  await first.run(`${GAWK}/bin/awk 'BEGIN { print 42 }'; nix-store --verify --check-contents`);
  await first.run('nix-collect-garbage');
  await first.run(`${GAWK}/bin/awk 'BEGIN { print 42 }'; nix path-info --offline ${GAWK}`);
  await first.close();
  log('PASS: existing project survives replacement, optimise and garbage collection');
} finally {
  fs.rmSync(root, { recursive: true });
}
