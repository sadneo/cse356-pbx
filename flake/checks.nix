{ self, inputs, ... }:

{
  perSystem = { pkgs, lib, ... }: {
    checks.freeswitch = pkgs.runCommand "freeswitch-module-check" { } ''
      test -x ${pkgs.freeswitch-custom}/bin/freeswitch
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_xml_curl.so
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_bcg729.so
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_json_cdr.so
      test ! -e ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_g729.so

      ${lib.getExe pkgs.python3} - <<'PY'
      import ctypes
      import os

      ctypes.CDLL("${pkgs.freeswitch-custom.core}/lib/libfreeswitch.so", mode=os.RTLD_NOW | os.RTLD_GLOBAL)
      for name in ("mod_xml_curl", "mod_bcg729", "mod_json_cdr"):
          ctypes.CDLL("${pkgs.freeswitch-custom}/lib/freeswitch/mod/" + name + ".so", mode=os.RTLD_NOW)
      PY

      touch "$out"
    '';

    checks.freeswitch-vm = pkgs.callPackage ./tests/freeswitch { };
    checks.freeswitch-entrypoint = pkgs.callPackage ./tests/freeswitch/entrypoint.nix { };
    checks.kamailio-vm = pkgs.callPackage ./tests/kamailio { };
    checks.garage-disk-vm = pkgs.callPackage ./tests/garage-disk { };
    checks.kamailio-config =
      let
        kamailio = pkgs.callPackage ./packages/kamailio/package.nix { };
      in
      pkgs.runCommand "kamailio-config-check"
        {
          KAM_SIP_IP = "127.0.0.1";
          KAM_PUBLIC_IP = "127.0.0.1";
          SIP_REALM = "pbx.test";
          PUBLIC_ORIGIN = "https://pbx.test";
          KAM_DATABASE_URL = "postgres://pbx_kamailio@127.0.0.1:5432/pbx";
        }
        ''
          ${kamailio}/sbin/kamailio -c -Y "$PWD" -f ${./images/kamailio/kamailio.cfg}
          touch "$out"
        '';
    packages.platform-vm = pkgs.callPackage ./tests/platform { };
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
