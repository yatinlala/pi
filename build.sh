#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
update=false
link=false
gondolin=false
build_args=()
extra_entries=()
allow_disk=(--aot-allow-code-from-disk)
output="$root/build/pi-extensions"
for arg in "$@"; do
  case "$arg" in
    --help|-h)
      cat <<'HELP'
Usage: ./build.sh [--full] [--link] [--update] [--gondolin] [--no-disk-code]

Reinstall npm dependencies, refresh model data, and build
build/pi-extensions with the extensions in pi-config/ embedded.

  --full          Run with --update --link --gondolin --no-disk-code.
  --link          Also link pi-config/ into $PI_CODING_AGENT_DIR
                  (default: ~/.config/pi).
  --update        Merge upstream/stable, refresh and VM-test Claude Code, then build in Nix.
                  Requires Nix and a clean bun-aot checkout
                  (changes to pi-config/settings.json may stay).
  --gondolin      Also rebuild the pi-dev:nix VM image on the Linux host.
  --no-disk-code  Disable loading code from disk.
  -h, --help      Show this help and exit.
HELP
      exit 0
      ;;
    --update) update=true; continue ;;
    --link) link=true ;;
    --gondolin) gondolin=true ;;
    --full) update=true; build_args+=(--link --gondolin --no-disk-code); continue ;;
    --no-disk-code) allow_disk=() ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
  build_args+=("$arg")
done
if "$update"; then
  # Pi itself writes its settings there.
  if [[ "$(git branch --show-current)" != bun-aot || -n "$(git status --porcelain -- . ':!pi-config/settings.json')" ]]; then
    printf '%s\n' '--update requires a clean bun-aot checkout.' >&2
    exit 1
  fi
  command -v nix >/dev/null || { printf '%s\n' '--update requires Nix.' >&2; exit 1; }
  git pull --no-rebase --no-edit upstream stable
  exec nix develop --command env PI_UPDATE_CLAUDE=1 ./build.sh "${build_args[@]}"
fi
if "$link"; then
  # One link per item: Pi's logins and sessions stay in its config directory, outside the repository.
  target="${PI_CODING_AGENT_DIR:-$HOME/.config/pi}"
  mkdir -p "$target"
  for item in extensions themes skills settings.json keybindings.json APPEND_SYSTEM.md; do
    [[ -e "pi-config/$item" ]] || continue
    if [[ -e "$target/$item" && ! -L "$target/$item" ]]; then
      printf 'Not a link, move it first: %s\n' "$target/$item" >&2
      exit 1
    fi
    ln -sfnv -- "$root/pi-config/$item" "$target/$item"
  done
fi
if "$gondolin"; then
  npm --prefix pi-config/extensions/gondolin ci --ignore-scripts --no-audit --no-fund
  npm --prefix pi-config/extensions/gondolin run build
fi
mkdir -p build
npm ci --ignore-scripts --no-audit --no-fund
npm run hydrate:model-data
npm run build:offline
# Its VM test uses the packages built above.
node scripts/build-claude.mjs
cd packages/coding-agent
extensions="$root/pi-config/extensions"
extension_dist=dist/core/extensions
stage="$extension_dist/embedded-local"
registry="$extension_dist/embedded-factories.js"
node "$root/scripts/stage-aot-extensions.mjs" "$extensions" "$stage" "$registry" "${PI_VIM_EXTENSION:-}"

if [[ -d "$stage/gondolin" ]]; then
  while IFS= read -r -d '' file; do extra_entries+=("./$file"); done < <(
    find "$stage/gondolin/node_modules/@earendil-works/gondolin/dist/src/vfs/node/vendored-node-vfs/lib" -name '*.js' -print0
  )
fi
# Bun 1.5.0 types JSON imports from the ambient "*.json" module in
# packages/ai/src/providers/data-json.d.ts (unknown) instead of the JSON file.
# tsconfig.aot.json excludes that declaration; tsc does not need this.
bun build --compile --aot "${allow_disk[@]}" \
  --tsconfig-override "$root/tsconfig.aot.json" \
  --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json \
  ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts \
  "${extra_entries[@]}" --outfile "$output"
npm run copy-binary-assets
cp -a dist/{package.json,README.md,CHANGELOG.md,docs,examples,photon_rs_bg.wasm,theme,assets,export-html} "$root/build/"
