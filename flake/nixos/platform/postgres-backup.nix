# WAL archiving and daily base backups of the CloudNativePG cluster to a Garage bucket, through the
# Barman Cloud Plugin. The bucket lives on the same nodes as the database: it restores from bad
# migrations and deletes, and is lost with the cluster.
{
  config,
  lib,
  pkgs,
  ...
}:

let
  platform = config.services.pbx.platform;
  cfg = platform.postgresBackup;
  namespace = "pbx";
  secretName = "pbx-postgres-backup";
  secretKey = key: {
    name = secretName;
    inherit key;
  };
in
{
  options.services.pbx.platform.postgresBackup = {
    secretsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Runtime manifest for the pbx-postgres-backup Secret (Garage key for the backup bucket), supplied outside the Nix store; null leaves PostgreSQL without backups.";
    };
    bucket = lib.mkOption {
      type = lib.types.str;
      default = "pbx-pg-backups";
      description = "Garage bucket for WAL archives and base backups.";
    };
    objectStore = lib.mkOption {
      type = lib.types.str;
      internal = true;
      readOnly = true;
      default = "garage";
      description = "Name of the Barman Cloud ObjectStore the Cluster archives to.";
    };
  };

  config = lib.mkIf (cfg.secretsFile != null) {
    services.pbx.platform.helmCharts.plugin-barman-cloud = {
      package = (pkgs.callPackages ../../packages/charts { }).plugin-barman-cloud;
      # The plugin must run in the operator's namespace.
      targetNamespace = "cnpg-system";
      createNamespace = true;
    };

    services.k3s.manifests = lib.mkIf platform.deploy {
      "04-pbx-postgres-backup-secret".source = cfg.secretsFile;
      # Separate from 20-pbx-infrastructure: the ObjectStore kind exists only once the plugin
      # chart is installed.
      "21-pbx-postgres-backup".content = [
        {
          apiVersion = "barmancloud.cnpg.io/v1";
          kind = "ObjectStore";
          metadata = {
            name = cfg.objectStore;
            inherit namespace;
          };
          spec = {
            # Keeps the backups and WAL needed to restore to any point in the window. Barman
            # compression is off since Garage compresses stored blocks.
            retentionPolicy = "7d";
            configuration = {
              destinationPath = "s3://${cfg.bucket}/";
              endpointURL = "http://garage.${namespace}.svc.cluster.local:3900";
              # Garage serves buckets by path; virtual-host style needs a root domain.
              s3AddressingStyle = "path";
              s3Credentials = {
                accessKeyId = secretKey "accessKeyId";
                secretAccessKey = secretKey "secretAccessKey";
                region = secretKey "region";
              };
            };
            instanceSidecarConfiguration = {
              # boto3 sends CRC checksums by default, which not every S3 implementation accepts.
              env = [
                {
                  name = "AWS_REQUEST_CHECKSUM_CALCULATION";
                  value = "when_required";
                }
                {
                  name = "AWS_RESPONSE_CHECKSUM_VALIDATION";
                  value = "when_required";
                }
              ];
              resources = {
                requests = {
                  cpu = "50m";
                  memory = "128Mi";
                };
                limits.memory = "512Mi";
              };
            };
          };
        }
        {
          apiVersion = "postgresql.cnpg.io/v1";
          kind = "ScheduledBackup";
          metadata = {
            name = "postgres-daily";
            inherit namespace;
          };
          spec = {
            cluster.name = "postgres";
            # Seconds first; 03:00 UTC.
            schedule = "0 0 3 * * *";
            # WAL is useless without a base backup, so take the first one on creation.
            immediate = true;
            backupOwnerReference = "self";
            method = "plugin";
            pluginConfiguration.name = "barman-cloud.cloudnative-pg.io";
          };
        }
      ];
    };
  };
}
