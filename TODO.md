# TODO

## Stop the VM from running commands on the host

`/workspace` is writable in the VM, so an agent can change project files that the
host later executes. None of these paths have been exploited or tested; they follow
from how direnv, nix-direnv and Git work.

- [ ] **`.direnv`:** the host's nix-direnv evaluates `.direnv/flake-profile-*.rc`,
  which `direnv allow` does not cover. Hide `.direnv` from the VM with Gondolin's
  `ShadowProvider`. The VM keeps its own layouts in `/cache/direnv`.
- [ ] **`flake.nix` and `flake.lock`:** `direnv allow` only approves `.envrc`. After
  a change to the flake, the host reloads it at the next prompt and runs its
  `shellHook`. Call direnv's `require_allowed flake.nix flake.lock` from the host's
  `~/.config/direnv/direnvrc`, so that a changed flake needs a new `direnv allow`.
- [ ] **`.git/hooks` and `.git/config`:** both can make Git run commands on the host.
  Make them read-only in the VM. Commits should still work, but `git config` and
  `git remote add` will not. Also handle worktrees and submodules, whose Git
  directories are elsewhere.
- [ ] Claude Code as a subagent worker. 

Scripts that the agent edits and the user then runs on the host, such as `build.sh`,
still need review.
