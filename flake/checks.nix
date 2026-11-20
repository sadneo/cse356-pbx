{ self, inputs, ... }:

{
  perSystem = { pkgs, lib, ... }: {
    checks.freeswitch-entrypoint = pkgs.callPackage ./tests/freeswitch/entrypoint.nix { };
    checks.kamailio-vm = pkgs.callPackage ./tests/kamailio { };
    checks.feature-calls-vm = pkgs.callPackage ./tests/features { };
    checks.garage-disk-vm = pkgs.callPackage ./tests/garage-disk { };
    checks.monitoring =
      let
        platform =
          settings:
          (inputs.nixpkgs.lib.nixosSystem {
            system = pkgs.stdenv.hostPlatform.system;
            modules = [
              self.nixosModules.default
              {
                nixpkgs.pkgs = pkgs;
                services.pbx.platform = settings;
              }
            ];
          }).config;
        disabled = platform { };
        enabled = platform { monitoringNode = "node-m"; };
        # The k3s module replaces chart values with a generated manifest, so check them directly.
        values = import ./nixos/platform/monitoring.nix {
          inherit lib;
          node = "node-m";
          publicHost = "pbx.local";
          publicOrigin = "https://pbx.local";
          tlsSecretName = "pbx-tls";
          storageClass = "local-path";
        };
        pinned = {
          "kubernetes.io/hostname" = "node-m";
        };
      in
      assert !(disabled.services.k3s.autoDeployCharts ? monitoring);
      assert enabled.services.k3s.autoDeployCharts ? monitoring;
      # node-exporter runs on the host network; scrapes from other nodes arrive masqueraded.
      assert !(builtins.elem 9100 disabled.networking.firewall.allowedTCPPorts);
      assert builtins.elem 9100 enabled.networking.firewall.allowedTCPPorts;
      assert values.grafana.ingress.path == "/grafana";
      assert
        values.grafana.ingress.tls == [
          {
            hosts = [ "pbx.local" ];
            secretName = "pbx-tls";
          }
        ];
      assert values.grafana.ingress.hosts == [ "pbx.local" ];
      assert lib.all (selector: selector == pinned) [
        values.grafana.nodeSelector
        values.vmsingle.spec.nodeSelector
        values.vmagent.spec.nodeSelector
        values.kube-state-metrics.nodeSelector
        values.victoria-metrics-operator.nodeSelector
        values.syncJob.nodeSelector
      ];
      pkgs.runCommand "pbx-monitoring-check" { } "touch $out";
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
        # billing-worker runs billing's image.
        app = deployment: lib.removeSuffix "-worker" deployment.metadata.name;
      in
      assert cfg.services.k3s.images == [ ];
      assert builtins.length deployments == builtins.length names + 1;
      assert lib.all (
        deployment:
        let
          spec = deployment.spec.template.spec;
        in
        (builtins.head spec.containers).image == refs.${app deployment}
        && lib.all (container: container.image == refs.${app deployment}) spec.initContainers
        && lib.all (
          container:
          lib.all (
            env:
            env.name != "STRIPE_SECRET_KEY"
            || (
              app deployment == "billing"
              && env.valueFrom.secretKeyRef.name == "pbx-billing-gateway"
              && env.valueFrom.secretKeyRef.key == "STRIPE_SECRET_KEY"
            )
          ) container.env
        ) (spec.containers ++ spec.initContainers)
        && (
          app deployment != "billing"
          || lib.any (env: env.name == "STRIPE_SECRET_KEY") (builtins.head spec.containers).env
        )
      ) deployments;
      pkgs.runCommand "pbx-registry-release-check" { } "touch $out";
  };
}
