{ self, inputs, ... }:

{
  perSystem = { pkgs, lib, ... }: {
    checks.freeswitch = pkgs.runCommand "freeswitch-module-check" { } ''
      test -x ${pkgs.freeswitch-custom}/bin/freeswitch
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_xml_curl.so
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_bcg729.so
      test ! -e ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_g729.so

      ${lib.getExe pkgs.python3} - <<'PY'
      import ctypes
      import os

      ctypes.CDLL("${pkgs.freeswitch-custom.core}/lib/libfreeswitch.so", mode=os.RTLD_NOW | os.RTLD_GLOBAL)
      for name in ("mod_xml_curl", "mod_bcg729"):
          ctypes.CDLL("${pkgs.freeswitch-custom}/lib/freeswitch/mod/" + name + ".so", mode=os.RTLD_NOW)
      PY

      touch "$out"
    '';

    checks.freeswitch-vm = pkgs.callPackage ./tests/freeswitch.nix { };
    checks.freeswitch-entrypoint = pkgs.callPackage ./tests/freeswitch-entrypoint.nix { };
    checks.kamailio-vm = pkgs.callPackage ./tests/kamailio.nix { };
    packages.platform-vm = pkgs.callPackage ./tests/platform.nix { };
    checks.registry-release =
      let
        names = builtins.attrNames (lib.importJSON ../services/catalog.json);
        refs = lib.genAttrs names (
          name: "ghcr.io/sadneo/cse356-pbx-${name}@sha256:${lib.concatStrings (lib.replicate 64 "0")}"
        );
        cfg =
          (inputs.nixpkgs.lib.nixosSystem {
            system = pkgs.stdenv.hostPlatform.system;
            modules = [
              self.nixosModules.default
              {
                nixpkgs.pkgs = pkgs;
                services.pbx.platform = {
                  preloadImages = false;
                  imageRefs = refs;
                };
              }
            ];
          }).config;
        deployments = builtins.filter (
          resource: resource.kind == "Deployment"
        ) cfg.services.k3s.manifests."40-pbx-services".content;
      in
      assert cfg.services.k3s.images == [ ];
      assert builtins.length deployments == builtins.length names;
      assert lib.all (
        deployment:
        let
          spec = deployment.spec.template.spec;
        in
        (builtins.head spec.containers).image == refs.${deployment.metadata.name}
        && lib.all (container: container.image == refs.${deployment.metadata.name}) spec.initContainers
        && lib.all (
          container:
          lib.all (
            env:
            env.name != "STRIPE_SECRET_KEY"
            || (
              deployment.metadata.name == "billing"
              && env.valueFrom.secretKeyRef.name == "pbx-billing-gateway"
              && env.valueFrom.secretKeyRef.key == "STRIPE_SECRET_KEY"
            )
          ) container.env
        ) (spec.containers ++ spec.initContainers)
        && (
          deployment.metadata.name != "billing"
          || lib.any (env: env.name == "STRIPE_SECRET_KEY") (builtins.head spec.containers).env
        )
      ) deployments;
      pkgs.runCommand "pbx-registry-release-check" { } "touch $out";
  };
}
