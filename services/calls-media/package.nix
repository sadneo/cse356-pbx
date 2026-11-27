{ callPackage, opus-tools }:
callPackage ../../flake/packages/node-app.nix {
  pname = "pbx-calls-media";
  workspaceName = "@pbx/calls-media";
  directory = ./.;
  # Recordings are stored as Opus (src/transcode.ts).
  wrapperArgs = [
    "--set"
    "OPUS_TOOLS_BIN"
    "${opus-tools}/bin"
  ];
}
