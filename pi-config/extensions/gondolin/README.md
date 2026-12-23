# Pi development VM

Linux x86-64 host: install QEMU (including virtio-gpu and qemu-img), e2fsprogs,
util-linux, curl, uv and Node. From this directory:

```sh
npm ci --ignore-scripts
npm run build
node ../../tests/gondolin-vm.mjs
node ../../tests/gondolin-shared-store.mjs
```

Rebuild after changing image packages, guest scripts or build inputs. Restart Pi or `/reload`
to load extension changes. Pi's normal session/resume behavior is unchanged.

- `/vm off` runs standard tools directly on the host without approval. `/vm on`
  restores guest routing. Both preserve the running VM.
- `web_search(query, count?)` always runs in the guest. Search dependencies are
  installed at image build time, not on first use. Default 5 results, maximum 10.
- `/vm` shows the active guest and disk. `/vm shell` attaches; `exit` returns to Pi.
- `/vm reset` (agent: `vm_reset`) replaces the guest, keeping `/workspace`,
  `/nix` and `/cache`. `/vm clean` also discards **this slot's** caches after confirmation.
- `/workspace` writes through to the launch directory. Launch in the project,
  not your home directory. Pi config and runtime mounts are read-only.
- `/nix` and `/cache` are on a sparse 32 GiB guest disk under
  `$XDG_CACHE_HOME/pi-gondolin/projects` (default `~/.cache/pi-gondolin`). A
  canonical project path selects a pool; overlapping sessions use separate disks.
  Stop Pi before removing unused disks. The host Nix store is never mounted.
- `/vm update` adds packages that projects fetched to the shared package disk,
  restarts this VM and removes its duplicate packages.

## Shared packages

`pi-gondolin/shared.ext4` holds cache.nixos.org packages for all projects. QEMU
attaches it read-only, so guest root cannot change it. The guest's `/nix/store`
is an overlayfs: the shared disk below, the project's own packages above. Nix's
experimental `local-overlay-store` tracks which layer has each package.

When a VM stops, the names of its own packages are saved next to its disk.
`/vm update` boots a VM without project files on a copy of the shared disk,
downloads those packages from cache.nixos.org with signature checks, then renames
the copy into place. Other running VMs keep the old disk until they restart.
Packages that cache.nixos.org does not have stay on the project disk.

The update then runs `nix store optimise` in the current project to remove
packages that the shared disk now has. Run it in other projects to do the same.
Never remove packages from the shared disk: project disks refer to them. To start
over, stop Pi and delete all of `pi-gondolin`.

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
