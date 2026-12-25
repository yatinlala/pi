// Linux host: node tests/gondolin-vm.mjs. Requires the pi-dev:nix image.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RealFSProvider, ReadonlyProvider } from '../extensions/gondolin/node_modules/@earendil-works/gondolin/dist/src/index.js';

const cacheHome = path.join(os.homedir(), '.cache');
const root = fs.mkdtempSync(path.join(cacheHome, 'pi-machine-test-'));
fs.symlinkSync(path.join(cacheHome, 'gondolin'), path.join(root, 'gondolin'));
process.env.XDG_CACHE_HOME = root;
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Test O\'Name\n\temail = test@example.com\n');
const { boot, reserveDisk } = await import('../extensions/gondolin/machine.ts');

const project = path.join(root, 'project');
fs.mkdirSync(project);

async function session(...commands) {
  const slot = reserveDisk(project);
  try {
    const other = reserveDisk(project);
    assert.notEqual(other.disk, slot.disk);
    other.release();
    const vm = await boot(project, slot.disk, {
      '/workspace': new RealFSProvider(project),
      '/pi-config': new ReadonlyProvider(new RealFSProvider(project)),
    });
    try {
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
  assert.match(output, /^\/nix\/store\/[a-z0-9]+-sandbox-probe$/);
  assert.equal(await session(`
    test ! -e /etc/guest-only
    test "$PROBE" = /cache/direnv/layouts/workspace
    echo 'export PROBE=changed' > .envrc
  `, `
    test -z "$PROBE"
    test ! -d .direnv
    test -f /cache/warm
    test ! -e ${output}
  `), '');
  console.log('PASS: non-root RPC, sudo, git identity, direnv, sandboxed build, Hyprland, exclusive slots, warm cache, fresh store and fresh root');
} finally {
  fs.rmSync(root, { recursive: true });
}
