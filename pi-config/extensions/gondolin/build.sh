#!/bin/sh
set -eu
uv pip install --target node_modules/.guest-search --only-binary :all: --python-version 3.12 --python-platform x86_64-unknown-linux-musl ddgs==9.16.1 click==8.5.1 lxml==6.2.1 primp==2.0.2
curl -fsSL https://raw.githubusercontent.com/nix-community/nix-direnv/4.0.0/direnvrc -o node_modules/.nix-direnv
echo '0f00bd26cf3a315675b0fa4ba6e32a145360d119cbb73c7cf2bdb744d8c44637  node_modules/.nix-direnv' | sha256sum -c -
# Keep the guest's Nix at the host's version. Other versions can give a dev shell
# another store path, which is then lost and evaluated again on every guest start.
# This is the official static build. Alpine's package is older.
nix --extra-experimental-features nix-command store cat --store https://cache.nixos.org \
  /nix/store/kqbdlbqriyd8lid5mjyra4k25vqmn62k-nix-static-x86_64-unknown-linux-musl-2.36.1/bin/nix > node_modules/.nix
echo 'e320fd1c6cc8335400a75fc2bb022caf0c579d9c0b61381b97fefca4e4d07d25  node_modules/.nix' | sha256sum -c -
chmod 755 node_modules/.nix
# As root in a user namespace, so that the image's files belong to root. Not in
# /tmp: Gondolin copies the sparse 16 GiB image, which would fill a RAM disk.
TMPDIR=$PWD/node_modules unshare -r gondolin build --config build-config.json --tag pi-dev:nix
