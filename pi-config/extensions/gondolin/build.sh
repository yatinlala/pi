#!/bin/sh
set -eu
config=$PWD/build-config.json
mkdir -p ../../build/gondolin
nix --extra-experimental-features 'nix-command flakes' build ../../..#gondolin --out-link ../../build/gondolin-daemon
nix --extra-experimental-features 'nix-command flakes' build ../../..#phone --out-link ../../build/phone
cd ../../build/gondolin
uv pip install --target guest-search --only-binary :all: --python-version 3.12 --python-platform x86_64-unknown-linux-musl ddgs==9.16.1 click==8.5.1 lxml==6.2.1 primp==2.0.2
curl -fsSL https://raw.githubusercontent.com/nix-community/nix-direnv/4.0.0/direnvrc -o nix-direnv
echo '0f00bd26cf3a315675b0fa4ba6e32a145360d119cbb73c7cf2bdb744d8c44637  nix-direnv' | sha256sum -c -
# Keep the guest's Nix at the host's version. Other versions can give a dev shell
# another store path, which is then lost and evaluated again on every guest start.
# This is the official static build. Alpine's package is older.
nix --extra-experimental-features nix-command store cat --store https://cache.nixos.org \
  /nix/store/kqbdlbqriyd8lid5mjyra4k25vqmn62k-nix-static-x86_64-unknown-linux-musl-2.36.1/bin/nix > nix
echo 'e320fd1c6cc8335400a75fc2bb022caf0c579d9c0b61381b97fefca4e4d07d25  nix' | sha256sum -c -
# Unpatched glibc binaries request the conventional loader path, even in a Nix shell.
nix --extra-experimental-features nix-command store cat --store https://cache.nixos.org \
  /nix/store/rl7i1p21mp4g39j1qhlmzbc7smgwpx2i-nix-ld-2.0.6/bin/nix-ld > nix-ld
echo '1cfbec46e20bd5341092acc3edb3173be5fbf9ca93f217e553740565b74707c0  nix-ld' | sha256sum -c -
chmod 755 nix nix-ld
# As root in a user namespace, so that the image's files belong to root. Not in
# /tmp: Gondolin copies the sparse 16 GiB image, which would fill a RAM disk.
TMPDIR=$PWD unshare -r gondolin build --config "$config" --tag pi-dev:nix
