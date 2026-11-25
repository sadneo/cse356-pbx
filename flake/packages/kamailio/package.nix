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
    # Upstream 6.1 fixes after 6.1.5: tm released a transaction still awaiting its first relay
    # when a retransmission of the request ended its script, so slow routing lost the call.
    ./tm-orphan-skip-replied.patch
    ./tm-orphan-skip-retransmission.patch
    # After a failover the other edge answered in-dialog requests with 481: a dialog created after
    # its INVITE's transaction (kamailio.cfg calls t_newtran() first, to absorb retransmissions
    # before authentication) never reached the DMQ peers, and variables set while routing the
    # reply, such as the answering contact, never did either.
    ./dialog-dmq-existing-transaction.patch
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
  ];
  buildInputs = old.buildInputs ++ [
    libunistring
    libpq
    curl
  ];
})
