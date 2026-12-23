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
refreshes model data, and embeds the extensions in `pi-config/`. Keep
`build/pi-extensions` beside its assets.

To pull the official `upstream/stable` branch into a clean `bun-aot` checkout
and rebuild in place with Nix, run:

```sh
./build.sh --update
```

This preserves the AOT branch and stops on merge conflicts. Commit local
changes before updating; only `pi-config/settings.json`, which Pi writes itself,
may differ.
The binary uses Nix store libraries and is not a portable release artifact.

Pi core is AOT-compiled. The build uses `--aot-allow-code-from-disk` so new and
edited extensions can still load. Pass `--no-disk-code` to disable loading code
from disk.

Remotes: `origin` is this fork, `upstream` is Pi's own repository. `--update`
merges `upstream/stable`.

## Config and extensions

`pi-config/` holds the extensions, theme, settings, keybindings and prompt
additions. `./build.sh --link` also links each of them into
`$PI_CODING_AGENT_DIR` (default: `~/.config/pi`); once is enough. Logins,
sessions and other local state stay there as real files, outside this
repository. `pi-config/skills/` is linked but ignored by git.

In a fresh checkout, first install the Gondolin extension's dependencies and
guest image; see `pi-config/extensions/gondolin/README.md`.

The build embeds every extension in `pi-config/extensions`: top-level
TypeScript and JavaScript files, and subdirectories with `pi.extensions` in
`package.json` or an `index.ts` or `index.js` entry point. It also records a
hash of each extension's files. Pi uses the embedded copy while the files on
disk still match, and otherwise loads the extension from disk, so after an edit
`/reload` is enough. Rebuild to embed the new version, or after a change to Pi
itself. With `--no-disk-code`, edited extensions need a rebuild.

Set `PI_VIM_EXTENSION` to override the Vim source path at build time. The
Gondolin vendored VFS modules are explicit entry points because its runtime
loader rewrites require paths. The llama broker is an external Node process that
runs from the extension's directory.
