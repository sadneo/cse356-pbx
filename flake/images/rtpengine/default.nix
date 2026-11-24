{
  lib,
  callPackage,
  dockerTools,
  haproxy,
  netcat,
  writeShellApplication,
  writeText,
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
    # Serves metrics, and also CLI and ng call control, so it stays on loopback behind metricsProxy.
    "--listen-http=127.0.0.1:9910"
    "--timeout=60"
    "--silent-timeout=120"
    "--delete-delay=0"
  ];
  proxyConfig = writeText "rtpengine-metrics.cfg" ''
    global
      maxconn 64
      nbthread 1

    defaults
      mode http
      # One backend connection per request, so nothing a client sends can follow a checked request
      # into RTPEngine's listener.
      option http-server-close
      timeout connect 2s
      timeout client 10s
      timeout server 10s
      timeout http-request 5s

    frontend metrics
      # HTTP/1 only: HTTP/2 bodies need no length header.
      bind "''${HOST_IP}:9901" proto h1
      acl get method GET
      # Origin-form only; a query string is dropped below.
      acl metrics url /metrics
      acl metrics url_beg /metrics?
      acl extra req.ver 2.0
      acl extra req.hdr_cnt(content-length) gt 0
      acl extra req.hdr_cnt(transfer-encoding) gt 0
      acl extra req.hdr_cnt(upgrade) gt 0
      http-request deny unless get metrics !extra
      http-request set-uri /metrics
      default_backend rtpengine

    backend rtpengine
      http-reuse never
      server rtpengine 127.0.0.1:9910
  '';
  # Forwards only GET /metrics from the node address to RTPEngine's loopback HTTP listener.
  metricsProxy = writeShellApplication {
    name = "rtpengine-metrics";
    text = ''
      if [[ ! ''${HOST_IP:-} =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "HOST_IP must be an IPv4 address" >&2
        exit 1
      fi
      exec ${haproxy}/bin/haproxy -db -f ${proxyConfig}
    '';
  };
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      daemon
      netcat
      metricsProxy
    ];
    config = {
      Entrypoint = [ "${daemon}/bin/rtpengine" ];
      Cmd = defaultArgs;
      User = "1000:1000";
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit defaultArgs metricsProxy;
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
