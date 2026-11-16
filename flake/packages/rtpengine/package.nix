{
  lib,
  stdenv,
  fetchFromGitHub,

  bcg729,
  curl,
  ffmpeg-headless,
  glib,
  gperf,
  hiredis,
  json-glib,
  libevent,
  libjwt,
  libmysqlclient,
  libopus,
  libpcap,
  libwebsockets,
  ncurses,
  openssl,
  pcre2,
  perl,
  pkg-config,
  spandsp3,
  zlib,
}:

stdenv.mkDerivation (finalAttrs: {
  pname = "rtpengine";
  version = "26.3.1.3";
  src = fetchFromGitHub {
    owner = "sipwise";
    repo = "rtpengine";
    tag = "mr${finalAttrs.version}";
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
    ffmpeg-headless
    spandsp3
    bcg729
  ];
  # G.723.1 compares format parameters literally, so an answer's annexa=no misses the offered
  # G723 and transcoding drops the audio. Annex A only toggles silence suppression.
  patches = [ ./g723-format-params.patch ];
  postPatch = "patchShebangs utils";
  # shortcut: userspace forwarding; add kernel forwarding when tested.
  makeFlags = [
    "without_nftables=yes"
    "RTPENGINE_VERSION=${finalAttrs.version}"
  ];
  enableParallelBuilding = true;
  buildPhase = ''
    runHook preBuild
    make -C daemon -j$NIX_BUILD_CORES "''${makeFlags[@]}" rtpengine
    # Without bcg729 the build silently falls back to decode-only G.729.
    grep -q HAVE_BCG729 config.mk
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
})
