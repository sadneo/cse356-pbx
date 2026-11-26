{
  kamailio,
  fetchurl,
  libunistring,
  libpq,
  curl,
}:

kamailio.overrideAttrs (old: {
  version = "6.1.5";
  src = fetchurl {
    url = "https://www.kamailio.org/pub/kamailio/6.1.5/src/kamailio-6.1.5_src.tar.gz";
    hash = "sha256-RE8MoD7DWBoZ9aYW2LNd3NOrNHGWfJSmonQu57QfrCw=";
  };
  patches = (old.patches or [ ]) ++ [
    ./file-out-destroy.patch
    ./usrloc-lost-tcp-write-back.patch
    # Upstream 6.1 fixes after 6.1.5: tm released a transaction still awaiting its first relay
    # when a retransmission of the request ended its script, so slow routing lost the call.
    ./tm-orphan-skip-replied.patch
    ./tm-orphan-skip-retransmission.patch
    # The database preload skips contacts dmq_usrloc's startup sync already loaded (same ruid),
    # so a starting node holds each contact once.
    ./usrloc-preload-skip-loaded-ruid.patch
  ];
  modules = [
    "sl"
    "tm"
    "tmx"
    "pv"
    "sanity"
    "maxfwd"
    "textops"
    "xhttp"
    "tls"
    "websocket"
    "db_postgres"
    "rr"
    "dialog"
    "sqlops"
    "rtpengine"
    "siputils"
    "file_out"
    "rtimer"
    "uac"
    "http_client"
    "dispatcher"
  ];
  buildInputs = old.buildInputs ++ [
    libunistring
    libpq
    curl
  ];
})
