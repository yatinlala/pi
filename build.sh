#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
root=$PWD
mkdir -p build
if [[ ! -f node_modules/.pi-bun-npm-ci ]]; then
  HUSKY=0 npm ci --no-audit --no-fund
  touch node_modules/.pi-bun-npm-ci
fi
if [[ "${1:-}" == --refresh-models ]] || ! node packages/ai/scripts/check-model-data.ts; then
  npm run hydrate:model-data
fi
npm run build:offline
cd packages/coding-agent
bun build --compile --aot --aot-allow-code-from-disk \
  --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json \
  ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts \
  --outfile "$root/build/pi"
npm run copy-binary-assets
cp -a dist/{package.json,README.md,CHANGELOG.md,docs,examples,photon_rs_bg.wasm,theme,assets,export-html} "$root/build/"
