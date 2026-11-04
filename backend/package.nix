{ lib, rustPlatform }:

rustPlatform.buildRustPackage {
  pname = "pbx";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./Cargo.toml
      ./Cargo.lock
      ./crates
    ];
  };
  cargoLock.lockFile = ./Cargo.lock;

  useNextest = true;

  meta.mainProgram = "pbx";
}
