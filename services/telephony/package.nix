{ callPackage }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-telephony";
  workspaceName = "@pbx/telephony";
  directory = ./.;
}
