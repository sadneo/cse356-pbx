{
  lib,
  callPackage,
  dockerTools,
  jemalloc,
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
    "--timeout=60"
    "--silent-timeout=120"
    "--delete-delay=0"
    # Learns each stream's peer from the packets matching the SDP address and port, so a stray
    # stream that reaches a fresh port first is not mistaken for the peer. Kamailio's
    # strict-source flag then drops everything else.
    "--endpoint-learning=heuristic"
    # Clears offers whose answer or delete never arrived, which otherwise hold codec state for an
    # hour. Unanswered calls ring for well under this.
    "--offer-timeout=300"
  ];
  # Forwards streams that need no transcoding in the kernel, through the nft_rtpengine module (see
  # ../../packages/rtpengine/kernel-module.nix). The daemon installs its nftables rule in its own
  # `inet filter` table, apart from the `ip filter` table iptables-nft manages, and needs root with
  # CAP_NET_ADMIN to do so. Without the module it logs an error and relays everything in userspace.
  kernelArgs = [
    "--table=0"
    "--nftables-family=inet"
  ];
  image = dockerTools.buildLayeredImage {
    inherit name;
    contents = [
      daemon
      jemalloc
      netcat
    ];
    config = {
      Entrypoint = [ "${daemon}/bin/rtpengine" ];
      Cmd = defaultArgs;
      User = "1000:1000";
      # glibc malloc keeps freed per-call codec state, so memory ratchets up with each traffic peak.
      # jemalloc's background thread returns idle pages to the kernel within seconds.
      Env = [
        "LD_PRELOAD=${jemalloc}/lib/libjemalloc.so"
        "MALLOC_CONF=background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:1000"
      ];
      Labels."org.opencontainers.image.source" =
        "https://github.com/${(lib.importJSON ../../release.json).repository}";
    };
    passthru = {
      inherit daemon defaultArgs kernelArgs;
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
