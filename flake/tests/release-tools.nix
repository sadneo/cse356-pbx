{
  lib,
  runCommand,
  bash,
  jq,
  gitMinimal,
}:
runCommand "pbx-release-tools-check"
  {
    nativeBuildInputs = [
      bash
      jq
      gitMinimal
    ];
    src = lib.fileset.toSource {
      root = ../..;
      fileset = lib.fileset.unions [
        ../../ci
        ../../scripts/promote.sh
        ../../services/catalog.json
      ];
    };
  }
  ''
    bash "$src/ci/test-release.sh"
    touch "$out"
  ''
