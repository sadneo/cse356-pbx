{
  lib,
  dockerTools,
  fetchFromGitHub,
  valkey,
}:
let
  name = "docker.io/library/pbx-valkey";
  server = (valkey.override { withSystemd = false; }).overrideAttrs (_old: rec {
    version = "9.2.0";
    src = fetchFromGitHub {
      owner = "valkey-io";
      repo = "valkey";
      rev = version;
      hash = "sha256-w64NFcv8n2+gdAOZpc6uWzbd2uoGcevD4ooXS3gh9oY=";
    };
  });
  # A cache of live RTPEngine sessions only: nothing is written to disk.
  defaultArgs = [
    "--save"
    ""
    "--appendonly"
    "no"
    "--protected-mode"
    "no"
    # Keyspace events for the SET and DEL commands, which standby RTPEngines subscribe to.
    "--notify-keyspace-events"
    "K$g"
  ];
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [ server ];
    config = {
      Entrypoint = [ "${server}/bin/valkey-server" ];
      Cmd = defaultArgs;
      User = "1000:1000";
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit defaultArgs;
      imageRef = "${name}:${image.imageTag}";
    };
  };
in
image
