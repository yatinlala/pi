---
name: update-pi-aot
description: Update this source checkout to a Pi release, rebuild with Bun native AOT, and verify before replacing the installed binary.
disable-model-invocation: true
---

# Update Pi AOT

Run from the Pi checkout root. This replaces `pi update` for the executable only; do not update extensions or user settings as part of it.

1. Work on the host with Nix available. If this session is in Gondolin and cannot access host Nix, ask the user to run the host steps or approve a narrowly scoped host command. Read `AOT.md` and `build.sh`. Inspect Git status, branch, remotes, and the installed `pi` symlink. If there are uncommitted changes, stop and ask how to preserve them. Do not assume `origin` is a personal fork.
2. Fetch tags from the official Pi remote. Identify the requested stable release (or propose the latest stable tag), show the current and target versions, and confirm the target before merging. Preserve the AOT branch. Test the merge in a separate worktree; stop on conflicts and explain them rather than resetting or force-pushing.
3. Build in the separate worktree with `nix develop --command ./build.sh`. Match the installed build mode: pass `--embed-all` only for an install that already embeds the extensions or if explicitly requested. Reuse valid model data if available. Smoke-test version, help, RPC startup with an isolated agent directory, and extension loading where applicable. Do not use production auth or sessions for smoke tests. If any step fails, leave the installed build unchanged.
4. After verification and user approval, bring the tested Git changes into the main checkout. Stage the complete tested runtime directory (binary, assets, and any llama broker files; not logs or smoke data) under a durable path outside the worktree. Preserve the old bundle and atomically replace the user-owned `pi` symlink to point at the new binary. Confirm the resulting path and `pi --version` in a fresh shell. Report the exact rollback target and remind the user to restart Pi. Do not push changes unless asked.
