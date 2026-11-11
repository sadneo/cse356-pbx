{
  lib,
  fetchPnpmDeps,
  pnpm,
}:
let
  root = ../..;
  shared = [
    ../../packages/build
    ../../packages/contracts
    ../../packages/runtime
  ];

  catalog = lib.importJSON ../../services/catalog.json;
  applications = lib.mapAttrsToList (lib.const (service: root + "/${service.path}")) catalog;

  # pnpm needs all manifests to validate the lockfile. Individual builds include
  # only the selected application's implementation and the shared packages.
  manifests = [
    ../../package.json
    ../../pnpm-lock.yaml
    ../../pnpm-workspace.yaml
    ../../patches
    ../../services/catalog.json
  ]
  ++ map (directory: directory + "/package.json") (shared ++ applications);
  memberFiles =
    directory:
    lib.fileset.unions (
      map (name: lib.fileset.maybeMissing (directory + "/${name}")) [
        "src"
        "test"
        "drizzle"
        "drizzle.config.ts"
        "rates"
        "vite.config.ts"
        "tsdown.config.ts"
        "tsconfig.client.json"
        "index.html"
        "public"
      ]
    );
  sourceFor =
    directories:
    lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions (
        manifests
        ++ [
          ../../.oxlintrc.json
          ../../tsconfig.json
          ../../tsconfig.base.json
          ../../vitest.config.ts
        ]
        ++ map memberFiles (shared ++ directories)
      );
    };
in
{
  inherit root sourceFor;
  source = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions (
      manifests
      ++ [
        ../../.oxlintrc.json
        ../../tsconfig.json
        ../../tsconfig.base.json
        ../../vitest.config.ts
        ../../scripts
        ../../test
      ]
      ++ map memberFiles (shared ++ applications)
    );
  };
  pnpmDeps = fetchPnpmDeps {
    pname = "pbx-workspace";
    version = "0.1.0";
    src = lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions manifests;
    };
    inherit pnpm;
    fetcherVersion = 5;
    hash = "sha256-IIOPGcZmi+TbVhhb08sUh7vJUjy6Q7WYZE5b80ra87E=";
  };
}
