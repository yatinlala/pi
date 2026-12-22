#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
update=false
build_args=()
extra_entries=()
allow_disk=(--aot-allow-code-from-disk)
output="$root/build/pi-extensions"
for arg in "$@"; do
  case "$arg" in
    --help|-h)
      cat <<'HELP'
Usage: ./build.sh [--update] [--no-disk-code]

Reinstall npm dependencies, refresh model data, and build
build/pi-extensions with all discovered local extensions embedded.

  --update        Merge origin/stable, then build in Nix.
                  Requires Nix and a clean bun-aot checkout.
  --no-disk-code  Disable loading code from disk.
  -h, --help      Show this help and exit.

--full, --refresh-models, and --embed-all are already enabled by default.
HELP
      exit 0
      ;;
    --update) update=true; continue ;;
    --full|--refresh-models|--embed-all) continue ;; # Already enabled by default.
    --no-disk-code) allow_disk=() ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
  build_args+=("$arg")
done
if "$update"; then
  if [[ "$(git branch --show-current)" != bun-aot || -n "$(git status --porcelain)" ]]; then
    printf '%s\n' '--update requires a clean bun-aot checkout.' >&2
    exit 1
  fi
  command -v nix >/dev/null || { printf '%s\n' '--update requires Nix.' >&2; exit 1; }
  git pull --no-rebase --no-edit origin stable
  exec nix develop --command ./build.sh "${build_args[@]}"
fi
mkdir -p build
npm ci --ignore-scripts --no-audit --no-fund
npm run hydrate:model-data
npm run build:offline
cd packages/coding-agent
extensions="${PI_CODING_AGENT_DIR:-$HOME/.config/pi}/extensions"
extension_dist=dist/core/extensions
stage="$extension_dist/embedded-local"
registry="$extension_dist/embedded-factories.js"
node "$root/scripts/stage-aot-extensions.mjs" "$extensions" "$stage" "$registry" "${PI_VIM_EXTENSION:-}"

# Adapt the staged copies to the AOT checker's stricter inferred types.
if [[ -f "$stage/host-bash.ts" ]]; then
  sed -i 's/result.details?.patch/(result.details as { patch?: string } | undefined)?.patch/' "$stage/host-bash.ts"
fi
if [[ -f "$stage/llama/index.ts" ]]; then
  sed -i 's/compat.stream(model, context, options)/compat.stream(model, context, options as never)/' "$stage/llama/index.ts"
  # The broker is spawned by Node and needs a real on-disk path.
  mkdir -p "$root/build/llama-broker"
  cp -- "$stage/llama/"{broker,core}.mjs "$root/build/llama-broker/"
  sed -i "s|fileURLToPath(new URL('./broker.mjs', import.meta.url))|require('node:path').join(require('node:path').dirname(process.execPath), 'llama-broker', 'broker.mjs')|" "$stage/llama/lease.mjs"
fi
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
