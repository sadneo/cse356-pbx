{
  lib,
  dockerTools,
  writeShellApplication,
  runCommand,
  fetchurl,
  coreutils,
  cacert,
  freeswitch-custom,
}:
let
  name = "docker.io/library/pbx-freeswitch";
  # Stock 8 kHz voicemail, digit, and number prompts.
  sounds = runCommand "freeswitch-sounds-en-us-callie-8000-1.0.53" { } ''
    mkdir -p $out
    tar -xzf ${
      fetchurl {
        url = "https://files.freeswitch.org/releases/sounds/freeswitch-sounds-en-us-callie-8000-1.0.53.tar.gz";
        hash = "sha256-JKK6rYhpYWmVDITK/CNhJLK/pjEUx8isfTMP2YDI2wU=";
      }
    } -C $out
  '';
  # Hold music, played to a held caller as local_stream://moh.
  music = runCommand "freeswitch-sounds-music-8000-1.0.52" { } ''
    mkdir -p $out
    tar -xzf ${
      fetchurl {
        url = "https://files.freeswitch.org/releases/sounds/freeswitch-sounds-music-8000-1.0.52.tar.gz";
        hash = "sha256-JJHcuSppximwPqBw0kg5CKUuLFMN13eR9JpFpNcKqgc=";
      }
    } -C $out
  '';
  entrypoint = writeShellApplication {
    name = "freeswitch-entrypoint";
    runtimeInputs = [ coreutils ];
    text = builtins.readFile ./entrypoint.sh;
  };
  # The pod's preStop hook.
  drain = writeShellApplication {
    name = "pbx-freeswitch-drain";
    runtimeInputs = [
      coreutils
      freeswitch-custom
    ];
    text = builtins.readFile ./drain.sh;
  };
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      freeswitch-custom
      cacert
      entrypoint
      drain
    ];
    extraCommands = ''
      mkdir -p etc run/freeswitch var/lib/freeswitch var/log/freeswitch var/spool/pbx
      cp -r ${./conf} etc/pbx-freeswitch
      echo 'freeswitch:x:1000:1000:FreeSWITCH:/var/lib/freeswitch:/sbin/nologin' > etc/passwd
      echo 'freeswitch:x:1000:' > etc/group
      chmod 0700 run/freeswitch var/lib/freeswitch var/log/freeswitch var/spool/pbx
      mkdir -m 1777 tmp
    '';
    fakeRootCommands = ''
      chown 1000:1000 run/freeswitch var/lib/freeswitch var/log/freeswitch var/spool/pbx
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
      Env = [
        "SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt"
        "FS_SOUND_PREFIX=${sounds}/en/us/callie"
        "FS_MUSIC_DIR=${music}/music"
      ];
      ExposedPorts = {
        "5060/udp" = { };
        "5060/tcp" = { };
      };
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit entrypoint drain;
      imageRef = "${name}:${image.imageTag}";
    };
  };
in
image
