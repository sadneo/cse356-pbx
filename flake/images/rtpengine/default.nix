{
  lib,
  callPackage,
  dockerTools,
  netcat,
}:
let
  name = "docker.io/library/pbx-rtpengine";
  daemon = callPackage ../../packages/rtpengine/package.nix { };
  defaultArgs = [
    "--foreground"
    "--log-stderr"
    "--table=-1"
    "--listen-ng=127.0.0.1:2223"
    "--listen-cli=127.0.0.1:9900"
    "--port-min=30000"
    "--port-max=30199"
    "--timeout=60"
    "--silent-timeout=120"
    "--delete-delay=0"
  ];
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      daemon
      netcat
    ];
    config = {
      Entrypoint = [ "${daemon}/bin/rtpengine" ];
      Cmd = defaultArgs;
      User = "1000:1000";
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit defaultArgs;
      readinessCommand = [
        "${netcat}/bin/nc"
        "-z"
        "127.0.0.1"
        "9900"
      ];
      imageRef = "${name}:${image.imageTag}";
    };
  };
in
image
