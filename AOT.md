# Pi / Bun native AOT

This directory is the upstream Pi checkout, with local AOT changes on the
`bun-aot` branch. The flake provides a hash-checked Bun release (1.5.0) and Node.js on
Linux x86-64. No changes to the system Pi install are needed.

```sh
nix develop --command ./build.sh
./build/pi --version
./build/pi
```

With direnv enabled, `./build.sh` is enough. Model data is reused when valid;
pass `--refresh-models` to regenerate it, or `--full` to also reinstall dependencies.
Keep `build/pi` beside its assets.

To pull the official `origin/stable` branch into a clean `bun-aot` checkout
and rebuild in place with Nix, run:

```sh
./build.sh --full --update
```

This preserves the AOT branch and stops on merge conflicts. Commit local
changes before updating. It does not change your Pi settings or extensions.
The binary uses Nix store libraries and is not a portable release artifact.

Pi core is AOT-compiled. The build uses `--aot-allow-code-from-disk` so installed
extensions can still load without recompiling Pi. This does not AOT-compile
those extensions. An isolated RPC smoke test loaded the four local extensions,
booted Gondolin, and listed the registered extension commands. It did not test
model requests or the Vim keybindings.

For a published fork, use `origin` for your fork and `upstream` for Pi's
repository. Pull your fork's branch normally and merge upstream releases into
it deliberately. Until then, this is a local branch with the original upstream
remote unchanged.

## Embedded Vim editor experiment

```sh
nix develop --command ./build.sh --embed-vim
./build/pi-vim
```

This leaves `build/pi` (and the installed symlink to it) untouched. The build
copies the Vim extension into ignored build intermediates and generates a
literal import for Bun. Set `PI_VIM_EXTENSION` to override the source path.
Pi still discovers `extensions/vim-editor.ts` normally, but uses the embedded
factory instead of evaluating that file. Keep the file in place for discovery;
a change to its contents takes effect only after rebuilding and restarting.
Other extensions still load from disk.

For an isolated test, build with `--embed-vim --no-disk-code` and use a fresh
agent directory with a placeholder `extensions/vim-editor.ts` that throws if
evaluated. The TUI should still show INSERT and switch to NORMAL on Escape.

## All four local extensions

```sh
nix develop --command ./build.sh --embed-all
./build/pi-extensions
```

This embeds Vim, host-bash, llama, and Gondolin. The Gondolin vendored VFS
modules are explicit entry points because its runtime loader rewrites require
paths. Keep Gondolin's normal VM assets installed. The llama broker remains
an external Node child process; keep `build/llama-broker/` beside the binary.
The build patches only staged copies, not your installed extension sources.

With `--no-disk-code` and throwing discovery placeholders for all four
extensions, RPC startup succeeded, the llama command registered, and
Gondolin booted and ran `cat /etc/os-release` in Alpine. A live llama model
request and host-bash tool execution were not tested.
