{
  description = "Pi native AOT experiment with Bun canary";
  inputs.nixpkgs.url = "github:nixos/nixpkgs?ref=nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      bun-canary = pkgs.stdenv.mkDerivation {
        pname = "bun-canary";
        version = "2026-12-09";
        src = pkgs.fetchurl {
          url = "https://github.com/oven-sh/bun/releases/download/canary/bun-linux-x64.zip";
          sha256 = "8624ee7fde39ae1451e757402575bedfce49d8340f28c4bb5bd6ed54ae8b1136";
        };
        nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        installPhase = ''
          runHook preInstall
          install -Dm755 bun "$out/bin/bun"
          ln -s bun "$out/bin/bunx"
          runHook postInstall
        '';
      };
    in {
      packages.${system}.default = bun-canary;
      devShells.${system}.default = pkgs.mkShell {
        packages = [ bun-canary pkgs.nodejs_24 pkgs.git ];
      };
    };
}
