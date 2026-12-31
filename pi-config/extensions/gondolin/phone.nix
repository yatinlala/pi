# The `phone` command with its Android emulator, for guests. It uses the latest stable Android in nixpkgs.
{ androidenv, runCommand }:
let
  android = androidenv.composeAndroidPackages {
    includeEmulator = true;
    includeSystemImages = true;
    systemImageTypes = [ "default" ];
    abiVersions = [ "x86_64" ];
  };
in
runCommand "phone" { } ''
  mkdir -p $out/bin $out/sdk/platforms
  ln -s ${android.emulator}/libexec/android-sdk/{emulator,system-images} ${android.platform-tools}/libexec/android-sdk/platform-tools $out/sdk/
  ln -s $out/sdk/platform-tools/adb $out/bin/adb
  substitute ${./phone} $out/bin/phone --subst-var-by sdk $out/sdk
  chmod +x $out/bin/phone
''
