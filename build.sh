#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
full=false
update=false
build_args=()
refresh_models=false
embed_vim=false
embed_others=false
embed_gondolin=false
extra_entries=()
allow_disk=(--aot-allow-code-from-disk)
output="$root/build/pi"
for arg in "$@"; do
  case "$arg" in
    --update) update=true; continue ;;
    --full) full=true; refresh_models=true ;;
    --refresh-models) refresh_models=true ;;
    --embed-vim) embed_vim=true; output="$root/build/pi-vim" ;;
    --embed-local) embed_vim=true; embed_others=true; output="$root/build/pi-extensions" ;;
    --embed-all) embed_gondolin=true ;;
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
if "$embed_gondolin"; then
  embed_vim=true; embed_others=true; output="$root/build/pi-extensions"
fi
if "$full" || [[ ! -f node_modules/.pi-bun-npm-ci ]]; then
  npm ci --ignore-scripts --no-audit --no-fund
  touch node_modules/.pi-bun-npm-ci
fi
if "$refresh_models" || ! node packages/ai/scripts/check-model-data.ts; then
  npm run hydrate:model-data
fi
npm run build:offline
cd packages/coding-agent
if "$embed_vim"; then
  vim_source="${PI_VIM_EXTENSION:-${PI_CODING_AGENT_DIR:-$HOME/.config/pi}/extensions/vim-editor.ts}"
  cp -- "$vim_source" dist/core/extensions/embedded-vim-editor.ts
  cat > dist/core/extensions/embedded-factories.js <<'REGISTRY'
import vimEditor from "./embedded-vim-editor.ts";
export const embeddedFactories = new Map([["vim-editor.ts", vimEditor]]);
REGISTRY
fi
if "$embed_others"; then
  extensions="${PI_CODING_AGENT_DIR:-$HOME/.config/pi}/extensions"
  stage=dist/core/extensions/embedded-local
  mkdir -p "$stage"
  cp -- "$extensions/host-bash.ts" "$stage/"
  cp -a -- "$extensions/llama" "$stage/"
  # Adapt the staged copies to the AOT checker's stricter inferred types.
  sed -i 's/result.details?.patch/(result.details as { patch?: string } | undefined)?.patch/' "$stage/host-bash.ts"
  sed -i 's/compat.stream(model, context, options)/compat.stream(model, context, options as never)/' "$stage/llama/index.ts"
  # The broker is spawned by Node and needs a real on-disk path.
  mkdir -p "$root/build/llama-broker"
  cp -- "$stage/llama/"{broker,core}.mjs "$root/build/llama-broker/"
  sed -i "s|fileURLToPath(new URL('./broker.mjs', import.meta.url))|require('node:path').join(require('node:path').dirname(process.execPath), 'llama-broker', 'broker.mjs')|" "$stage/llama/lease.mjs"
  cat >> dist/core/extensions/embedded-factories.js <<'REGISTRY'
import hostBash from "./embedded-local/host-bash.ts";
import llama from "./embedded-local/llama/index.ts";
embeddedFactories.set("host-bash.ts", hostBash);
embeddedFactories.set("llama/index.ts", llama);
REGISTRY
  if "$embed_gondolin"; then
    cp -a -- "$extensions/gondolin" "$stage/"
    while IFS= read -r -d '' file; do extra_entries+=("./$file"); done < <(
      find "$stage/gondolin/node_modules/@earendil-works/gondolin/dist/src/vfs/node/vendored-node-vfs/lib" -name '*.js' -print0
    )
    cat >> dist/core/extensions/embedded-factories.js <<'REGISTRY'
import gondolin from "./embedded-local/gondolin/index.ts";
embeddedFactories.set("gondolin/index.ts", gondolin);
REGISTRY
  fi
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
