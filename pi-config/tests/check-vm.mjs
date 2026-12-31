// Linux host: node pi-config/tests/check-vm.mjs. Requires the pi-dev:nix image.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { RealFSProvider, ReadonlyProvider } from '../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js';

const cacheHome = path.join(os.homedir(), '.cache');
const root = fs.mkdtempSync(path.join(cacheHome, 'pi-machine-test-'));
fs.symlinkSync(path.join(cacheHome, 'gondolin'), path.join(root, 'gondolin'));
process.env.XDG_CACHE_HOME = root;
process.env.XDG_DATA_HOME = path.join(root, 'data'); // The host's direnv approvals.
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Test O\'Name\n\temail = test@example.com\n');
const { boot, direnvBlocked, reclaimCache, reserveDisk } = await import('../extensions/gondolin/machine.ts');
const { agentDisks, buildAgentDisks } = await import('../extensions/gondolin/agent-disks.ts');

const project = path.join(root, 'project');
fs.mkdirSync(project);
const agents = { claude: path.join(root, 'claude') };
fs.mkdirSync(agents.claude);
fs.writeFileSync(path.join(agents.claude, 'program'), 'v1');
assert.deepEqual(agentDisks(agents), {});
buildAgentDisks(agents);
for (let i = 0; !agentDisks(agents).claude; i++) {
  assert.ok(i < 100, 'the agent disk was not built');
  await setTimeout(100);
}

let blocked;
async function session(...commands) {
  const slot = reserveDisk(project);
  try {
    const other = reserveDisk(project);
    assert.notEqual(other.disk, slot.disk);
    other.release();
    const vm = await boot(project, slot.disk, {
      '/workspace': new RealFSProvider(project),
      '/pi-config': new ReadonlyProvider(new RealFSProvider(project)),
      '/opt/claude': new ReadonlyProvider(new RealFSProvider(agents.claude)),
    }, undefined, agentDisks(agents));
    try {
      if (blocked === undefined) {
        const reclaimed = async () => Number((await vm.exec(['awk', '$1 == "pgsteal_proactive" { print $2 }', '/proc/vmstat'])).stdout);
        const cache = await vm.exec('dd if=/dev/zero of=/tmp/cache-test bs=1M count=64 conv=fsync');
        assert.equal(cache.exitCode, 0, cache.stderr);
        const before = await reclaimed();
        for (let i = 0; await reclaimCache(vm) === 'busy'; i++) {
          assert.ok(i < 120, 'the guest did not become idle');
          await setTimeout(1000);
        }
        assert.ok(await reclaimed() > before, 'the guest did not reclaim any cache');
      }
      blocked = await direnvBlocked(vm);
      await vm.fs.writeFile('/tmp/owned', 'test');
      let output;
      for (const command of commands) {
        const result = await vm.exec(['/bin/bash', '-lec', command], { cwd: '/workspace' });
        assert.equal(result.exitCode, 0, result.stderr + result.stdout);
        output = result.stdout.trim();
      }
      return output;
    } finally {
      await vm.close();
    }
  } finally {
    slot.release();
  }
}

try {
  const output = await session(`
    test "$(cat /sys/module/page_reporting/parameters/page_reporting_order)" = 2
    test "$XDG_CACHE_HOME" = /cache
    test "$(id -un)" = pi
    test "$(stat -c %u /tmp/owned)" = "$(id -u)"
    test "$HOME" = /home/pi
    test "$(git config user.name)" = "Test O'Name"
    test "$(git config user.email)" = test@example.com
    sudo -n touch /etc/guest-only
    touch /cache/warm
    echo 'export PROBE=$(direnv_layout_dir)' > .envrc
    test -r /pi-config/.envrc
    if touch /pi-config/forbidden 2>/dev/null; then exit 1; fi
    test "$(cat /opt/claude/program)" = v1
    test "$(stat -f -c %T /opt/claude)" = ext2/ext3
    ! sudo mount -o remount,rw /opt/claude
    for tool in grep find sed awk xargs sort tar diff; do $tool --version | grep -q GNU; done
    grep -rn --include=.envrc --exclude-dir=none PROBE . >&2
  `, `
    test -z "$PROBE"
    direnv allow
    desktop start --width 800 --height 600 >&2
    hyprctl layers -j
  `, `
    test "$PROBE" = /cache/direnv/layouts/workspace
    hyprctl layers -j >&2
    wev </dev/null >/tmp/events 2>&1 &
    for i in $(seq 50); do grep -q 'wl_pointer.*enter:' /tmp/events && break; sleep .05; done
    desktop click 50 70 >&2
    desktop scroll 3
    desktop type hello
    desktop key Return
    for i in $(seq 50); do grep -q 'sym: Return' /tmp/events && break; sleep .05; done
    kill "$!"
    grep -q 'button: 272 (left), state: 1' /tmp/events
    grep -q 'axis: 0 (vertical)' /tmp/events
    grep -q 'sym: h ' /tmp/events
    grep -q 'sym: Return' /tmp/events
    test "$(hyprctl cursorpos)" = '50, 70'
    desktop screenshot /tmp/probe.png
    test -s /tmp/probe.png
    desktop stop >&2
    mkdir /tmp/probe
    cd /tmp/probe
    cat > flake.nix <<'NIX'
    {
      outputs = { self }: {
        packages.x86_64-linux.default = derivation {
          name = "sandbox-probe";
          system = "x86_64-linux";
          builder = "/bin/sh";
          args = [ "-ec" "test ! -e /etc/guest-only; echo passed > $out" ];
        };
      };
    }
NIX
    nix build --offline --no-link --print-out-paths
    sync
  `);
  assert.equal(blocked, false, 'the project had no .envrc');
  assert.match(output, /^\/nix\/store\/[a-z0-9]+-sandbox-probe$/);
  // A second guest of the project has another disk, but the same approved environments.
  const first = reserveDisk(project);
  await session(`
    test ! -e /cache/warm
    test "$PROBE" = /cache/direnv/layouts/workspace
  `);
  first.release();
  fs.writeFileSync(path.join(agents.claude, 'program'), 'v2, not on a disk yet');
  assert.deepEqual(agentDisks(agents), {});
  assert.equal(await session(`
    grep -q v2 /opt/claude/program
    test ! -e /etc/guest-only
    test "$PROBE" = /cache/direnv/layouts/workspace
    echo 'export PROBE=changed' > .envrc
  `, `
    test -z "$PROBE"
    test ! -d .direnv
    test -f /cache/warm
    test ! -e ${output}
  `), '');
  // The guest follows the host's approval of the current .envrc.
  await session('test -z "$PROBE"');
  assert.equal(blocked, true);
  execFileSync('direnv', ['allow'], { cwd: project });
  await session('test "$PROBE" = changed');
  assert.equal(blocked, false);
  console.log('PASS: non-root RPC, agent disks, GNU tools, shared and host approvals, sudo, git identity, direnv, sandboxed build, Hyprland, exclusive slots, warm cache, fresh store and fresh root');
} finally {
  fs.rmSync(root, { recursive: true });
}
