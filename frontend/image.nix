{
  lib,
  stdenvNoCC,
  fetchPnpmDeps,
  pnpmConfigHook,
  pnpm,
  dockerTools,
  nodejs_24,
  runCommand,
  curl,
}:
let
  frontend = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "cse356-frontend";
    version = "0.1.0";
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./package.json
        ./pnpm-lock.yaml
        ./next.config.mjs
        ./app
      ];
    };
    nativeBuildInputs = [
      nodejs_24
      pnpm
      pnpmConfigHook
    ];
    pnpmDeps = fetchPnpmDeps {
      inherit (finalAttrs) pname version src;
      inherit pnpm;
      fetcherVersion = 5;
      hash = "sha256-mS69miYdYGg8RATB2/3juWu65l2aSnbj9noVnXK0+ls=";
    };
    NEXT_TELEMETRY_DISABLED = "1";
    buildPhase = ''
      runHook preBuild
      pnpm build
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r .next/standalone/. $out/
      cp -r .next/static $out/.next/static
      runHook postInstall
    '';
  });
in
dockerTools.buildLayeredImage {
  name = "docker.io/library/cse356-frontend";
  tag = "0.1.0";
  passthru.tests.smoke =
    runCommand "frontend-smoke"
      {
        nativeBuildInputs = [
          nodejs_24
          curl
        ];
      }
      ''
        export HOSTNAME=127.0.0.1 PORT=3000
        export BASE_URL=http://127.0.0.1:3000
        node ${frontend}/server.js &
        server=$!
        trap 'kill "$server"; wait "$server" || true' EXIT
        curl --fail --silent --show-error --retry 30 --retry-connrefused --retry-delay 1 "$BASE_URL/healthz"
        node --test ${./test/smoke.test.mjs}
        touch "$out"
      '';
  contents = [
    frontend
    nodejs_24
  ];
  extraCommands = ''
    mkdir -m 1777 tmp
  '';
  config = {
    Cmd = [
      "${nodejs_24}/bin/node"
      "${frontend}/server.js"
    ];
    WorkingDir = "${frontend}";
    User = "1000:1000";
    Env = [
      "NODE_ENV=production"
      "NEXT_TELEMETRY_DISABLED=1"
      "HOSTNAME=0.0.0.0"
      "PORT=3000"
    ];
    ExposedPorts."3000/tcp" = { };
  };
}
