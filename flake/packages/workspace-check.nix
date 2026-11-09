{
  callPackage,
  stdenvNoCC,
  nodejs_24,
  pnpm,
  pnpmConfigHook,
}:
let
  workspace = callPackage ./node-workspace.nix { };
in
stdenvNoCC.mkDerivation {
  pname = "pbx-workspace-check";
  version = "0.1.0";
  src = workspace.source;
  inherit (workspace) pnpmDeps;
  nativeBuildInputs = [
    nodejs_24
    pnpm
    pnpmConfigHook
  ];
  buildPhase = ''
    runHook preBuild
    pnpm lint
    pnpm typecheck
    pnpm test
    runHook postBuild
  '';
  installPhase = "touch $out";
}
