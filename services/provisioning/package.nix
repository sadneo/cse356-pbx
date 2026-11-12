{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-provisioning";
  workspaceName = "@pbx/provisioning";
  directory = ./.;
}
