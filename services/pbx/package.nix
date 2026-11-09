{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-configuration";
  workspaceName = "@pbx/configuration";
  directory = ./.;
}
