# Pi / Bun native AOT

This directory is the upstream Pi checkout, with local AOT changes on the
`bun-aot` branch. The flake provides a hash-checked Bun release (1.5.0) and Node.js on
Linux x86-64. No changes to the system Pi install are needed.

```sh
nix develop --command ./build.sh
./build/pi-extensions --version
./build/pi-extensions
```

With direnv enabled, `./build.sh` is enough. It reinstalls npm dependencies,
refreshes model data, and embeds local extensions. Keep `build/pi-extensions`
beside its assets. An existing symlink to `build/pi` still points to the old binary.

To pull the official `origin/stable` branch into a clean `bun-aot` checkout
and rebuild in place with Nix, run:

```sh
./build.sh --update
```

This preserves the AOT branch and stops on merge conflicts. Commit local
changes before updating. It does not change your Pi settings or extensions.
The binary uses Nix store libraries and is not a portable release artifact.

Pi core is AOT-compiled. The build uses `--aot-allow-code-from-disk` so installed
extensions not embedded in the binary can still load. Pass `--no-disk-code`
to disable loading code from disk.

For a published fork, use `origin` for your fork and `upstream` for Pi's
repository. Pull your fork's branch normally and merge upstream releases into
it deliberately. Until then, this is a local branch with the original upstream
remote unchanged.

## Embedded local extensions

This discovers and embeds extensions in `$PI_CODING_AGENT_DIR/extensions`
(default: `~/.config/pi/extensions`): top-level TypeScript and JavaScript files,
and subdirectories with `pi.extensions` in `package.json` or an
`index.ts` or `index.js` entry point. Pi still needs the original extension
paths for runtime discovery. Set `PI_VIM_EXTENSION` to override the Vim source
path at build time. The Gondolin vendored VFS
modules are explicit entry points because its runtime loader rewrites require
paths. Keep Gondolin's normal VM assets installed. The llama broker remains
an external Node child process; keep `build/llama-broker/` beside the binary.
The build patches only staged copies, not your installed extension sources.

In an earlier four-extension build with `--no-disk-code` and throwing
discovery placeholders, RPC startup succeeded, the llama command registered, and
Gondolin booted and ran `cat /etc/os-release` in Alpine. A live llama model
request and host-bash tool execution were not tested.
