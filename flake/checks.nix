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
        discord = platform {
          monitoring = {
            enable = true;
            discordSecretsFile = "/run/discord.yaml";
          };
        };
        discordValues = discord.services.pbx.platform.helmCharts.monitoring.values;
        topology = enabled.services.k3s.manifests."22-pbx-rabbitmq-topology".content;
        deadLetter = (lib.findFirst (r: r.kind == "Policy") null topology).spec;
        deadQueue = (lib.findFirst (r: r.kind == "Queue") null topology).spec;
        rabbitmqScrape = lib.findFirst (r: r.metadata.name == "rabbitmq") null values.extraObjects;
        alertNames = lib.concatMap (group: map (rule: rule.alert) group.rules) (
          enabled.services.k3s.manifests."61-pbx-alert-rules".content.spec.groups
        );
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
      # Alertmanager deploys without the Discord Secret and routes everything to a no-op receiver.
      assert values.alertmanager.enabled;
      assert !(values.vmalert.spec or { } ? extraArgs);
      assert values.alertmanager.config.route.receiver == "blackhole";
      assert values.alertmanager.config.receivers == [ { name = "blackhole"; } ];
      assert values.alertmanager.spec == { };
      assert !(enabled.services.k3s.manifests ? "07-pbx-alertmanager-discord");
      assert discordValues.alertmanager.config.route.receiver == "discord";
      assert discordValues.alertmanager.spec.secrets == [ "pbx-alertmanager-discord" ];
      assert
        (lib.findFirst (r: r.name == "discord") null discordValues.alertmanager.config.receivers)
        .discord_configs == [
          {
            webhook_url_file = "/etc/vm/secrets/pbx-alertmanager-discord/webhookUrl";
            send_resolved = true;
          }
        ];
      assert discord.services.k3s.manifests."07-pbx-alertmanager-discord".source == "/run/discord.yaml";
      # Every service queue dead-letters to pbx.dead, which itself is excluded.
      assert deadQueue.name == "pbx.dead" && deadQueue.type == "quorum";
      assert deadLetter.definition.dead-letter-routing-key == deadQueue.name;
      assert deadLetter.pattern == "^(?!pbx\\.dead$)";
      assert deadLetter.applyTo == "quorum_queues";
      assert lib.any (e: e.path or "" == "/metrics/detailed") rabbitmqScrape.spec.endpoints;
      assert builtins.elem "RabbitMQDeadLetters" alertNames;
      pkgs.runCommand "pbx-monitoring-check" { } "touch $out";
    checks.postgres-backup =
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
        disabled = platform { monitoring.enable = true; };
        enabled = platform {
          monitoring.enable = true;
          postgresBackup.secretsFile = "/run/backup-secret.yaml";
        };
        find =
          cfg: manifest: kind:
          lib.findFirst (resource: resource.kind == kind) null cfg.services.k3s.manifests.${manifest}.content;
        cluster = cfg: (find cfg "20-pbx-infrastructure" "Cluster").spec;
        configureEnv =
          cfg: (builtins.head (find cfg "25-pbx-garage" "Job").spec.template.spec.containers).env;
        envNames = cfg: map (env: env.name) (configureEnv cfg);
        store = (find enabled "21-pbx-postgres-backup" "ObjectStore").spec;
        scheduled = (find enabled "21-pbx-postgres-backup" "ScheduledBackup").spec;
        bucketEnv = lib.findFirst (env: env.name == "BACKUP_S3_BUCKET") null (configureEnv enabled);
        rules = enabled.services.k3s.manifests."61-pbx-alert-rules".content.spec.groups;
      in
      assert !(disabled.services.k3s.autoDeployCharts ? plugin-barman-cloud);
      assert !(disabled.services.k3s.manifests ? "21-pbx-postgres-backup");
      assert
        !(lib.any (
          group: group.name == "pbx-postgres-backup"
        ) disabled.services.k3s.manifests."61-pbx-alert-rules".content.spec.groups);
      assert !(cluster disabled ? plugins);
      assert !(builtins.elem "BACKUP_S3_BUCKET" (envNames disabled));
      assert enabled.services.k3s.autoDeployCharts ? plugin-barman-cloud;
      assert
        enabled.services.pbx.platform.helmCharts.plugin-barman-cloud.targetNamespace == "cnpg-system";
      assert
        enabled.services.k3s.manifests."04-pbx-postgres-backup-secret".source == "/run/backup-secret.yaml";
      assert
        (cluster enabled).plugins == [
          {
            name = "barman-cloud.cloudnative-pg.io";
            isWALArchiver = true;
            parameters.barmanObjectName = "garage";
          }
        ];
      assert store.retentionPolicy == "7d";
      assert store.configuration.destinationPath == "s3://pbx-pg-backups/";
      assert bucketEnv.value == "pbx-pg-backups";
      assert lib.all (name: builtins.elem name (envNames enabled)) [
        "BACKUP_S3_ACCESS_KEY_ID"
        "BACKUP_S3_SECRET_ACCESS_KEY"
      ];
      assert scheduled.method == "plugin" && scheduled.cluster.name == "postgres";
      assert lib.any (group: group.name == "pbx-postgres-backup") rules;
      pkgs.runCommand "pbx-postgres-backup-check" { } "touch $out";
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
