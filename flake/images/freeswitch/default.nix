{
  lib,
  dockerTools,
  writeShellApplication,
  cacert,
  freeswitch-custom,
}:
let
  name = "docker.io/library/pbx-freeswitch";
  entrypoint = writeShellApplication {
    name = "freeswitch-entrypoint";
    text = builtins.readFile ./entrypoint.sh;
  };
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      freeswitch-custom
      cacert
      entrypoint
    ];
    extraCommands = ''
      mkdir -p etc run/freeswitch var/lib/freeswitch var/log/freeswitch
      cp -r ${./conf} etc/pbx-freeswitch
      echo 'freeswitch:x:1000:1000:FreeSWITCH:/var/lib/freeswitch:/sbin/nologin' > etc/passwd
      echo 'freeswitch:x:1000:' > etc/group
      chmod 0700 run/freeswitch var/lib/freeswitch var/log/freeswitch
      mkdir -m 1777 tmp
    '';
    fakeRootCommands = ''
      chown 1000:1000 run/freeswitch var/lib/freeswitch var/log/freeswitch
    '';
    enableFakechroot = true;
    config = {
      Entrypoint = [ "${entrypoint}/bin/freeswitch-entrypoint" ];
      Cmd = [
        "${freeswitch-custom}/bin/freeswitch"
        "-nf"
        "-np"
        "-nonat"
        "-mod"
        "${freeswitch-custom}/lib/freeswitch/mod"
        "-conf"
        "/etc/pbx-freeswitch"
        "-base"
        "/var/lib/freeswitch"
        "-db"
        "/var/lib/freeswitch/db"
        "-log"
        "/var/log/freeswitch"
        "-run"
        "/run/freeswitch"
      ];
      User = "1000:1000";
      WorkingDir = "/var/lib/freeswitch";
      Env = [ "SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt" ];
      ExposedPorts = {
        "5060/udp" = { };
        "5060/tcp" = { };
      };
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit entrypoint;
      imageRef = "${name}:${image.imageTag}";
    };
  };
in
image
