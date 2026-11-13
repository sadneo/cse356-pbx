{
  lib,
  stdenv,
  fetchFromGitHub,
  pkg-config,
  perl,
  gperf,
  glib,
  json-glib,
  curl,
  openssl,
  libevent,
  pcre2,
  libwebsockets,
  zlib,
  ncurses,
  libopus,
  libjwt,
  hiredis,
  libpcap,
  libmysqlclient,
}:

stdenv.mkDerivation rec {
  pname = "rtpengine";
  version = "26.3.1.3";
  src = fetchFromGitHub {
    owner = "sipwise";
    repo = "rtpengine";
    tag = "mr${version}";
    hash = "sha256-7F36KPcF8D9EdoWIAYH8pvxmkdQNYmwOiONOXq9pGKk=";
  };
  nativeBuildInputs = [
    pkg-config
    perl
    gperf
  ];
  buildInputs = [
    glib
    json-glib
    curl
    openssl
    libevent
    pcre2
    libwebsockets
    zlib
    ncurses
    libopus
    libjwt
    hiredis
    libpcap
    libmysqlclient
  ];
  postPatch = "patchShebangs utils";
  # shortcut: userspace forwarding with matching codecs; add transcoding/kernel support when tested.
  makeFlags = [
    "with_transcoding=no"
    "without_nftables=yes"
    "RTPENGINE_VERSION=${version}"
  ];
  enableParallelBuilding = true;
  buildPhase = ''
    runHook preBuild
    make -C daemon -j$NIX_BUILD_CORES "''${makeFlags[@]}" rtpengine
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 daemon/rtpengine $out/bin/rtpengine
    runHook postInstall
  '';
  meta = {
    description = "SIPwise RTP media relay";
    homepage = "https://github.com/sipwise/rtpengine";
    license = lib.licenses.gpl3Only;
    platforms = lib.platforms.linux;
    mainProgram = "rtpengine";
  };
}
