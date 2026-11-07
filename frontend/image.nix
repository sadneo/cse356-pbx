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
        ./pnpm-workspace.yaml
        ./tsconfig.json
        ./tsconfig.base.json
        ./next.config.ts
        ./postcss.config.mjs
        ./src
        # Not the whole ./packages: `path:` builds would pick up untracked node_modules.
        ./packages/billing/package.json
        ./packages/billing/src
        ./packages/db/package.json
        ./packages/db/src
        ./packages/ivr/package.json
        ./packages/ivr/src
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
      hash = "sha256-DpvEskIyMoGoRlglmWwhFKg9lx0OPsn4dtirRFmBrnQ=";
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
        export HOSTNAME=127.0.0.1 PORT=3000 NODE_ENV=production
        # Placeholders that satisfy src/lib/env.ts; same as k3s/frontend.yaml.
        export DATABASE_URL=postgres://pbx@postgres.invalid/pbx
        export FREESWITCH_XML_CURL_SECRET=placeholder-not-a-secret
        export S3_ACCESS_KEY_ID=placeholder S3_SECRET_ACCESS_KEY=placeholder
        export SESSION_SECRET=placeholder-session-secret-0123456789ab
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
