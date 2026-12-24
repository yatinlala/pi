# Pi development VM

Linux x86-64 host: install Nix, QEMU (including virtio-gpu and qemu-img),
virtiofsd, sqlite3, e2fsprogs, util-linux, curl, uv and Node. From this directory:

```sh
npm ci --ignore-scripts
npm run build
node ../../tests/gondolin-vm.mjs
node ../../tests/gondolin-host-store.mjs
```

Rebuild after changing image packages, guest scripts or build inputs. Restart Pi or `/reload`
to load extension changes. Pi's normal session/resume behavior is unchanged.

- `/vm off` runs standard tools directly on the host without approval. `/vm on`
  restores guest routing. Both preserve the running VM.
- `web_search(query, count?)` always runs in the guest. Search dependencies are
  installed at image build time, not on first use. Default 5 results, maximum 10.
- `/vm` shows the active guest and disk. `/vm shell` attaches; `exit` returns to Pi.
- `/vm reset` (agent: `vm_reset`) replaces the guest, keeping `/workspace`
  and `/cache`. `/vm clean` also discards **this slot's** `/cache` after confirmation.
- `/workspace` writes through to the launch directory. Launch in the project,
  not your home directory. Pi config and runtime mounts are read-only.
- `/cache` and the guest's own packages are on a sparse 32 GiB guest disk under
  `$XDG_CACHE_HOME/pi-gondolin/projects` (default `~/.cache/pi-gondolin`). A
  canonical project path selects a pool; overlapping sessions use separate disks.
  Stop Pi before removing unused disks.

## Nix packages

Guests read the host's `/nix/store` through virtiofsd, which refuses writes. The
guest's `/nix/store` is an overlayfs: host packages below, packages that the guest
downloads or builds above. The guest layer is emptied on every start. Do not run
`nix-collect-garbage` in the guest: it is slow and frees nothing on the host.

At start the guest also gets a copy of the host's Nix database, because Nix
ignores store files that its database does not list. Packages added to the host
later are used from the next guest start.

Load a project with direnv on the host once, and again after changing its flake, so
its packages and dev shell are on the host and nix-direnv protects them from
`nix-collect-garbage`. Otherwise the guest downloads and evaluates them on every start.

`build.sh` pins the guest's Nix. Keep it at the host's version: another version can
give the dev shell another store path, which the guest then evaluates again on every
start. Pi warns after the VM starts when its Nix or nix-direnv version differs from the
host's. Then update the version and hash in `build.sh` and rebuild.
The first load in a new `/cache` stays slow in a large repository, because Nix reads
every tracked file through the `/workspace` mount. After a host garbage collection,
restart running guests.

Guests can read everything in the host store, including copies of other projects'
sources. Do not put secrets there. With nix-direnv 4.0.0 or later on the host,
`use flake` in a Git repository with a `flake.lock` does not copy the repository there,
unless the flake uses it as a source (`src = ./.`). Outside Git it copies the whole
directory, including ignored files such as `.env`.

Guest commands and file RPCs run as `pi` with the workspace owner's UID and
passwordless guest sudo (`sudo apk add …`). This is for compatibility, not
isolation. Gondolin 0.14's FUSE mount excludes non-root users, so `build.sh`
builds its pinned guest helpers with `allow_other` alongside `default_permissions`.
Read-only providers still reject writes. No host ownership changes are needed.

Login shells load approved environments via direnv and nix-direnv. Inspect the
project before `direnv allow`; host approvals are not imported. `/cache/direnv`
holds guest approvals and layouts, not the host's `.direnv`. A new Bash call
loads a newly approved environment. Use `direnv exec subdir …` for a nested
project in a noninteractive command. Test packaged `nix build` outputs too.

Run `desktop --help` for the on-demand Hyprland session. It uses QEMU's
virtual GPU, mouse and keyboard, not host display sockets or physical devices.

```sh
desktop start --width 1920 --height 1080 --scale 1.5
# Launch your application normally, then inspect it in a later Bash call.
hyprctl layers -j
desktop click 100 120
desktop screenshot /tmp/screen.png
desktop stop
```

Use Read on the PNG. Coordinates are logical, screenshots are physical pixels.
