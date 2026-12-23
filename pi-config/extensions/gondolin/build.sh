#!/bin/sh
set -eu
uv pip install --target node_modules/.guest-search --only-binary :all: --python-version 3.12 --python-platform x86_64-unknown-linux-musl ddgs==9.16.1 click==8.5.1 lxml==6.2.1 primp==2.0.2

# Gondolin 0.14 mounts sandboxfs as root without allow_other. Let the kernel
# check guest file modes for non-root callers too. Provider policy is unchanged.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL https://codeload.github.com/earendil-works/gondolin/tar.gz/refs/tags/v0.14.0 -o "$work/src.tgz"
echo "4b3b2667c54cfec5695fb0dc7c356ef400bac94d788b8d30237de386b50c13ec  $work/src.tgz" | sha256sum -c -
tar -C "$work" -xzf "$work/src.tgz" gondolin-0.14.0/guest
uv pip install --target node_modules/.zig --only-binary :all: ziglang==0.17.1
zig=$PWD/node_modules/.zig/ziglang/zig
(
  cd "$work/gondolin-0.14.0/guest"
  sed -i 's/,default_permissions"/,default_permissions,allow_other"/' src/sandboxfs/main.zig
  "$zig" build -Doptimize=ReleaseSmall -Dtarget=x86_64-linux-musl --prefix "$work"
)
curl -fsSL https://raw.githubusercontent.com/nix-community/nix-direnv/3.2.0/direnvrc -o node_modules/.nix-direnv
echo '856e8d0b5247b9edc88d9377b8333a97a2363cc69abaa7760fb857609d597ebe  node_modules/.nix-direnv' | sha256sum -c -
GONDOLIN_SANDBOX_HELPERS_DIR="$work" gondolin build --config build-config.json --tag pi-dev:nix
