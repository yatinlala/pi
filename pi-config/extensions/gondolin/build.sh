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
curl -fsSL https://raw.githubusercontent.com/nix-community/nix-direnv/4.0.0/direnvrc -o node_modules/.nix-direnv
echo '0f00bd26cf3a315675b0fa4ba6e32a145360d119cbb73c7cf2bdb744d8c44637  node_modules/.nix-direnv' | sha256sum -c -
# Keep the guest's Nix at the host's version. Other versions can give a dev shell
# another store path, which is then lost and evaluated again on every guest start.
# This is the official static build. Alpine's package is older.
nix --extra-experimental-features nix-command store cat --store https://cache.nixos.org \
  /nix/store/kqbdlbqriyd8lid5mjyra4k25vqmn62k-nix-static-x86_64-unknown-linux-musl-2.36.1/bin/nix > node_modules/.nix
echo 'e320fd1c6cc8335400a75fc2bb022caf0c579d9c0b61381b97fefca4e4d07d25  node_modules/.nix' | sha256sum -c -
chmod 755 node_modules/.nix
GONDOLIN_SANDBOX_HELPERS_DIR="$work" gondolin build --config build-config.json --tag pi-dev:nix
