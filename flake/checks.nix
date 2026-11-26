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
        enabled = platform {
          monitoring.enable = true;
          tlsSecretName = "pbx-tls";
        };
        inherit (enabled.services.pbx.platform.helmCharts.monitoring) values;
      in
      assert !(disabled.services.pbx.platform.helmCharts ? monitoring);
      assert enabled.services.k3s.autoDeployCharts ? monitoring;
      # node-exporter runs on the host network; scrapes from other nodes arrive masqueraded.
      assert !(builtins.elem 9100 disabled.networking.firewall.allowedTCPPorts);
      assert builtins.elem 9100 enabled.networking.firewall.allowedTCPPorts;
      assert
        values.grafana.ingress.tls == [
          {
            hosts = [ "pbx.local" ];
            secretName = "pbx-tls";
          }
        ];
      assert values.grafana.ingress.hosts == [ "pbx.local" ];
      assert
        (builtins.fromJSON
          enabled.services.k3s.manifests."60-pbx-dashboards".content.data."pbx-operations.json"
        ).uid == "pbx-operations";
      assert values.grafana."grafana.ini".server.root_url == "https://pbx.local/grafana";
      pkgs.runCommand "pbx-monitoring-check" { } "touch $out";
    # Each FreeSWITCH node, edge or not, runs an instance with its spool, image, and firewall rules,
    # and Kamailio lists every instance.
    checks.freeswitch-placement =
      let
        cfg =
          (inputs.nixpkgs.lib.nixosSystem {
            system = pkgs.stdenv.hostPlatform.system;
            modules = [
              self.nixosModules.default
              {
                nixpkgs.pkgs = pkgs;
                networking.hostName = "media";
                services.pbx.platform = {
                  tlsSecretName = "pbx-tls";
                  sipEdge = {
                    enable = true;
                    nodes.edge = "10.0.0.1";
                    freeswitchNodes = {
                      edge = "10.0.0.1";
                      media = "10.0.0.2";
                    };
                    publicAddress = "192.0.2.1";
                  };
                };
              }
            ];
          }).config;
        firewall = cfg.networking.firewall.extraCommands;
        daemonSet =
          name:
          lib.findFirst (
            resource: resource.kind == "DaemonSet" && resource.metadata.name == name
          ) null cfg.services.k3s.manifests."45-pbx-sip-edge".content;
        container =
          set: name: lib.findFirst (c: c.name == name) null (daemonSet set).spec.template.spec.containers;
        freeswitch = daemonSet "freeswitch";
      in
      assert builtins.elem "d /var/lib/pbx-freeswitch/spool 0700 1000 1000 -" cfg.systemd.tmpfiles.rules;
      assert builtins.elem (pkgs.callPackage ./images/freeswitch { }) cfg.services.k3s.images;
      assert lib.hasInfix "-s 10.0.0.1 --dport 5080 " firewall;
      # Edge-only rules stay on the edge.
      assert !(lib.hasInfix "--dport 5070 " firewall);
      assert
        (builtins.head freeswitch.spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms)
        .matchExpressions == [
          {
            key = "kubernetes.io/hostname";
            operator = "In";
            values = [
              "edge"
              "media"
            ];
          }
        ];
      assert
        (container "freeswitch" "freeswitch").lifecycle.preStop.exec.command == [ "pbx-freeswitch-drain" ];
      assert freeswitch.spec.template.spec.terminationGracePeriodSeconds == 600;
      assert builtins.elem {
        name = "KAM_FREESWITCH_IPS";
        value = "10.0.0.1,10.0.0.2";
      } (container "sip-edge" "kamailio").env;
      pkgs.runCommand "pbx-freeswitch-placement-check" { } "touch $out";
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
