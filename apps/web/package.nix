{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-web";
  workspaceName = "@pbx/web-client";
  directory = ./.;
}
