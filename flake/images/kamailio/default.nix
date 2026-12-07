{
  lib,
  callPackage,
  dockerTools,
  iana-etc,
  coreutils,
  postgresql,
  writeShellApplication,
}:
let
  name = "docker.io/library/pbx-kamailio";
  kamailio = callPackage ../../packages/kamailio/package.nix { };
  entrypoint = writeShellApplication {
    name = "kamailio-entrypoint";
    runtimeInputs = [
      coreutils
      postgresql
    ];
    text = builtins.readFile ./entrypoint.sh;
  };
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      kamailio
      iana-etc
      entrypoint
    ];
    extraCommands = ''
      mkdir -p etc/pbx-kamailio run/kamailio
      cp ${./kamailio.cfg} etc/pbx-kamailio/kamailio.cfg
      cp ${./tls.cfg} etc/pbx-kamailio/tls.cfg
      cp ${./bootstrap.sql} etc/pbx-kamailio/bootstrap.sql
      cp ${kamailio}/share/kamailio/postgres/standard-create.sql etc/pbx-kamailio/standard.sql
      cp ${kamailio}/share/kamailio/postgres/usrloc-create.sql etc/pbx-kamailio/location.sql
      cp ${kamailio}/share/kamailio/postgres/dialog-create.sql etc/pbx-kamailio/dialog.sql
      echo 'kamailio:x:1000:1000:Kamailio:/run/kamailio:/sbin/nologin' > etc/passwd
      echo 'kamailio:x:1000:' > etc/group
      mkdir -m 1777 tmp
    '';
    config = {
      Entrypoint = [ "${entrypoint}/bin/kamailio-entrypoint" ];
      Cmd = [
        "${kamailio}/sbin/kamailio"
        "-DD"
        "-E"
        "-Y"
        "/run/kamailio"
        # Shared memory holds transactions, dialogs, registrations, and TLS state, and Kamailio
        # reserves all of it at startup. When it runs out, requests such as BYE are dropped.
        # Steady use is under 200 MiB at ~3,000 dialogs, but a database stall queues requests and
        # TLS data here and can fill 512 MiB within a minute.
        "-m"
        "1024"
        "-M"
        "8"
        "-L"
        "${kamailio}/lib64/kamailio/modules"
        "-f"
        "/etc/pbx-kamailio/kamailio.cfg"
      ];
      User = "1000:1000";
      WorkingDir = "/run/kamailio";
      ExposedPorts = lib.genAttrs [ "5060/udp" "5060/tcp" "5061/tcp" "8443/tcp" ] (lib.const { });
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit entrypoint kamailio;
      imageRef = "${name}:${image.imageTag}";
    };
  };
in
image
