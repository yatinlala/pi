# Pi / Bun native AOT

This directory is the upstream Pi checkout, with local AOT changes on the
`bun-aot` branch. The flake provides a hash-checked Bun canary and Node.js on
Linux x86-64. No changes to the system Pi install are needed.

```sh
nix develop --command ./build.sh
./build/pi --version
./build/pi
```

With direnv enabled, `./build.sh` is enough. Model data is reused when valid;
pass `--refresh-models` to fetch it again. Keep `build/pi` beside its assets.
The binary uses Nix store libraries and is not a portable release artifact.

Pi core is AOT-compiled. The build uses `--aot-allow-code-from-disk` so installed
extensions can still load without recompiling Pi. This does not AOT-compile
those extensions. An isolated RPC smoke test loaded the four local extensions,
booted Gondolin, and listed the registered extension commands. It did not test
model requests or the Vim keybindings.

For a published fork, use `origin` for your fork and `upstream` for Pi's
repository. Pull your fork's branch normally and merge upstream releases into
it deliberately. Until then, this is a local branch with the original upstream
remote unchanged.
