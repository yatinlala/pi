{
  description = "Pi native AOT experiment with Bun";
  inputs.nixpkgs.url = "github:nixos/nixpkgs?ref=nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs {
        inherit system;
        # For the Android emulator in the phone package.
        config = { allowUnfree = true; android_sdk.accept_license = true; };
      };
      bun = pkgs.stdenv.mkDerivation rec {
        pname = "bun";
        version = "1.5.0";
        src = pkgs.fetchurl {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64.zip";
          sha256 = "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e";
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
      packages.${system} = {
        default = bun;
        gondolin = pkgs.callPackage ./pi-config/extensions/gondolin/daemon.nix { };
        phone = pkgs.callPackage ./pi-config/extensions/gondolin/phone.nix { };
      };
      devShells.${system}.default = pkgs.mkShell {
        packages = [ bun pkgs.nodejs_24 pkgs.git pkgs.tmux pkgs.rustup ];
      };
    };
}
