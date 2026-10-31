{
  lib,
  stdenv,
  fetchFromGitHub,

  pkg-config,

  freeswitch,
  bcg729,
}:

stdenv.mkDerivation {
  pname = "freeswitch-mod-bcg729";
  version = "2025-07-30";

  src = fetchFromGitHub {
    owner = "xadhoom";
    repo = "mod_bcg729";
    rev = "4203247dee4719545005ec7ab9ea536fc83df1d8";
    hash = "sha256-bOExg5vp2zVayxywj2Fy4YAGLvM3r/NhaQs4Lvbac0Y=";
  };

  patches = [ ./safety.patch ];

  nativeBuildInputs = [ pkg-config ];
  buildInputs = [
    freeswitch
    bcg729
  ]
  ++ freeswitch.buildInputs;

  buildPhase = ''
    runHook preBuild
    $CC -fPIC -shared -o mod_bcg729.so mod_bcg729.c \
      $(pkg-config --cflags freeswitch libbcg729) $(pkg-config --libs libbcg729)
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 mod_bcg729.so "$out/lib/freeswitch/mod/mod_bcg729.so"
    runHook postInstall
  '';

  meta = {
    description = "FreeSWITCH G.729 codec using bcg729";
    homepage = "https://github.com/xadhoom/mod_bcg729";
    license = [
      lib.licenses.mpl11
      lib.licenses.gpl3Plus
    ];
    platforms = lib.platforms.linux;
  };
}
