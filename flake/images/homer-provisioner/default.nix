{
  lib,
  dockerTools,
  writeShellApplication,
  coreutils,
  curl,
  jq,
}:
let
  name = "docker.io/library/pbx-homer-provisioner";
  provision = writeShellApplication {
    name = "homer-provision";
    runtimeInputs = [
      coreutils
      curl
      jq
    ];
    text = builtins.readFile ./provision.sh;
  };
  image = dockerTools.buildLayeredImage {
    inherit name;
    # mktemp writes here; Kubernetes mounts an emptyDir over it under a read-only root.
    extraCommands = "mkdir -m 1777 tmp";
    config = {
      Entrypoint = [ (lib.getExe provision) ];
      User = "1000:1000";
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru.imageRef = "${name}:${image.imageTag}";
  };
in
image
