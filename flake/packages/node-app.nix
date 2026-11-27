{
  lib,
  callPackage,
  stdenvNoCC,
  makeBinaryWrapper,
  nodejs_24,
  pnpm,
  pnpmConfigHook,
  opus-tools,
  pname,
  workspaceName,
  directory,
  # Extra makeWrapper arguments for the service's entry point.
  wrapperArgs ? [ ],
}:
let
  workspace = callPackage ./node-workspace.nix { };
  relative = lib.removePrefix "${toString workspace.root}/" (toString directory);
in
stdenvNoCC.mkDerivation {
  inherit pname;
  version = "0.1.0";
  src = workspace.sourceFor [ directory ];
  inherit (workspace) pnpmDeps;
  nativeBuildInputs = [
    nodejs_24
    pnpm
    pnpmConfigHook
    makeBinaryWrapper
  ];
  # The Calls/media codec tests run the real encoder.
  nativeCheckInputs = [ opus-tools ];
  buildPhase = ''
    runHook preBuild
    pnpm --filter ${lib.escapeShellArg workspaceName} build
    runHook postBuild
  '';
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    pnpm exec tsc -p tsconfig.json
    if [ -f ${relative}/tsconfig.client.json ]; then
      pnpm exec tsc -p ${relative}/tsconfig.client.json
    fi
    pnpm test
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p $out/app
    cp -r ${relative}/dist/. $out/app/
    makeWrapper ${lib.getExe nodejs_24} $out/bin/${pname} --add-flags $out/app/main.mjs \
      ${lib.escapeShellArgs wrapperArgs}
    runHook postInstall
  '';
  meta.mainProgram = pname;
}
