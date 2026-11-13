{
  kamailio,
  fetchurl,
  libunistring,
  libpq,
}:

kamailio.overrideAttrs (old: {
  version = "6.1.5";
  src = fetchurl {
    url = "https://www.kamailio.org/pub/kamailio/6.1.5/src/kamailio-6.1.5_src.tar.gz";
    hash = "sha256-RE8MoD7DWBoZ9aYW2LNd3NOrNHGWfJSmonQu57QfrCw=";
  };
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
  ];
  buildInputs = old.buildInputs ++ [
    libunistring
    libpq
  ];
})
