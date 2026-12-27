# Pi / Bun native AOT

This directory is the upstream Pi checkout, with local AOT changes on the
`bun-aot` branch. The flake provides a hash-checked Bun release (1.5.0) and Node.js on
Linux x86-64. No changes to the system Pi install are needed.

```sh
nix develop --command ./build.sh
./build/pi-extensions --version
./build/pi-extensions
```

With direnv enabled, `./build.sh` is enough; `--help` lists its options. Keep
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
additions. Run `./build.sh --link` once to link them into Pi's config directory. Logins,
sessions and other local state stay there as real files, outside this
repository. `pi-config/skills/` is linked but ignored by git.

In a fresh checkout, first install the Gondolin extension's dependencies and
guest image; see `pi-config/extensions/gondolin/README.md`.

The build embeds every extension in `pi-config/extensions`: top-level
TypeScript and JavaScript files, and subdirectories with `pi.extensions` in
`package.json` or an `index.ts` or `index.js` entry point. It also records a
hash of the whole directory. Pi uses the embedded copies while the files on disk
still match, and otherwise loads all extensions from disk, so after an edit
`/reload` is enough. Rebuild to embed the new version, or after a change to Pi
itself. With `--no-disk-code`, any edit needs a rebuild.

The Gondolin vendored VFS modules are explicit entry points because its runtime
loader rewrites require paths.

## Tests

`pi-config/tests/*.test.mjs` run anywhere after a build, each in its own process:

```sh
for test in pi-config/tests/*.test.mjs; do bun test "./$test" || break; done
```

`check-*.mjs` test the built binary or a real VM on the host. Their first lines state what they need.
