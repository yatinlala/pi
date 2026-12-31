# Gondolin's daemon with tls-intercept-hosts.patch. Its version must match the npm package in package.json.
{ rustPlatform, fetchFromGitHub, makeWrapper }:
rustPlatform.buildRustPackage rec {
  pname = "gondolin";
  version = "0.15.0";
  src = fetchFromGitHub {
    owner = "earendil-works";
    repo = "gondolin";
    rev = "v${version}";
    hash = "sha256-1f7Kd+3aDNEexWoc3C5d2ONNf45FY1Ksrq5UP8xLuIk=";
  };
  patches = [ ./tls-intercept-hosts.patch ];
  cargoRoot = "native";
  buildAndTestSubdir = "native";
  cargoHash = "sha256-ROS/qqv6drbXlxzPDrkwKgPChi7l+ERVX61TUdgbHdU=";
  cargoBuildFlags = [ "-p" "gondolin-cli" ];
  # The optional JavaScript hooks do not build from vendored sources, and Pi has none.
  buildNoDefaultFeatures = true;
  cargoTestFlags = [ "-p" "gondolin-egress" ];
  # Each VM's system disk is a temporary file of up to 16 GiB. /tmp is often a RAM disk.
  nativeBuildInputs = [ makeWrapper ];
  postInstall = "wrapProgram $out/bin/gondolin --set TMPDIR /var/tmp";
}
