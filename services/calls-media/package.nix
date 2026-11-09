{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-calls-media";
  workspaceName = "@pbx/calls-media";
  directory = ./.;
}
