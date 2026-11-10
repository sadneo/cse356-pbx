{
  lib,
  callPackage,
  stdenvNoCC,
  nodejs_24,
  pnpm,
  pnpmConfigHook,
  pname,
  workspaceName,
  directory,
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
  ];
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
    runHook postInstall
  '';
}
