{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-identity";
  workspaceName = "@pbx/identity";
  directory = ./.;
}
