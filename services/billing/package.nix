{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-billing";
  workspaceName = "@pbx/billing";
  directory = ./.;
}
