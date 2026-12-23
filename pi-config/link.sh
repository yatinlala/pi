#!/usr/bin/env bash
# Link this directory's config into the Pi config directory, one item at a time:
# Pi's logins and sessions stay there, outside the repository.
set -euo pipefail
source=$(cd -- "$(dirname -- "$0")" && pwd)
target=${PI_CODING_AGENT_DIR:-$HOME/.config/pi}
items=(extensions themes skills settings.json keybindings.json APPEND_SYSTEM.md)
for item in "${items[@]}"; do
  if [[ -e "$target/$item" && ! -L "$target/$item" ]]; then
    printf 'Not a link, move it first: %s\n' "$target/$item" >&2
    exit 1
  fi
done
mkdir -p "$target"
for item in "${items[@]}"; do
  if [[ -e "$source/$item" ]]; then ln -sfnv -- "$source/$item" "$target/$item"; fi
done
