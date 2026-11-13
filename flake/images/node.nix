{
  lib,
  dockerTools,
  nodejs_24,
  cacert,
  application,
}:

let
  name = "docker.io/library/${application.pname}";
  tag = builtins.substring 0 16 (baseNameOf application);
in
dockerTools.buildLayeredImage {
  inherit name tag;
  contents = [
    application
    nodejs_24
    cacert
  ];
  extraCommands = ''
    ln -s ${application}/app app
    mkdir -m 1777 tmp
  '';
  config = {
    Cmd = [
      "${lib.getExe nodejs_24}"
      "/app/main.mjs"
    ];
    WorkingDir = "/app";
    User = "1000:1000";
    Env = [
      "NODE_ENV=production"
      "PORT=3000"
      "SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt"
    ];
    ExposedPorts."3000/tcp" = { };
    Labels."org.opencontainers.image.source" =
      "https://github.com/${(lib.importJSON ../release.json).repository}";
  };
  passthru = {
    inherit application;
    imageRef = "${name}:${tag}";
  };
}
