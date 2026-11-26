{ config, lib, ... }:
let
  platform = config.services.pbx.platform;
  inherit (platform)
    postgresInstances
    rabbitmqReplicas
    postgresStorageClass
    rabbitmqStorageClass
    ;
  sipEdgeEnabled = platform.sipEdge.enable;
  sipEdgeAddresses = lib.unique (
    builtins.attrValues platform.sipEdge.nodes
    ++ builtins.attrValues platform.sipEdge.freeswitchNodes
    ++ platform.sipEdge.extraSourceAddresses
  );
  namespace = "pbx";

  catalog = lib.importJSON ../../../services/catalog.json;
  applicationRoles = lib.mapAttrs (lib.const (service: service.databaseRole)) (
    lib.filterAttrs (lib.const (service: service.databaseRole != null)) catalog
  );
  roles = applicationRoles // lib.optionalAttrs sipEdgeEnabled { kamailio = "pbx_kamailio"; };

  metadata = name: { inherit name namespace; };
  rabbitmqClusterReference.name = "rabbitmq";

  traefikIngress = port: {
    from = [
      {
        namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "kube-system";
        podSelector.matchLabels."app.kubernetes.io/name" = "traefik";
      }
    ];
    ports = [
      {
        protocol = "TCP";
        inherit port;
      }
    ];
  };
in
{
  # Separate from 20-pbx-infrastructure: these kinds exist only once the topology operator runs.
  config.services.k3s.manifests."22-pbx-rabbitmq-topology" = lib.mkIf platform.deploy {
    content = [
      {
        apiVersion = "rabbitmq.com/v1beta1";
        kind = "Queue";
        metadata = metadata "pbx-dead";
        spec = {
          name = "pbx.dead";
          type = "quorum";
          durable = true;
          # Keep dead letters if the resource is ever removed.
          deletionPolicy = "retain";
          inherit rabbitmqClusterReference;
        };
      }
      # RabbitMQ 4 drops a quorum queue message after 20 failed deliveries (the default
      # delivery-limit) unless the queue dead-letters. Services declare their queues with only
      # x-queue-type, so this policy adds dead-lettering without changing their arguments.
      {
        apiVersion = "rabbitmq.com/v1beta1";
        kind = "Policy";
        metadata = metadata "pbx-dead-letter";
        spec = {
          name = "pbx-dead-letter";
          vhost = "/";
          pattern = "^(?!pbx\\.dead$)";
          applyTo = "quorum_queues";
          definition = {
            # The default exchange routes by queue name.
            dead-letter-exchange = "";
            dead-letter-routing-key = "pbx.dead";
            # A queue keeps each dead letter until pbx.dead confirms it; this strategy needs
            # reject-publish, which only matters with a length limit, and none is set.
            dead-letter-strategy = "at-least-once";
            overflow = "reject-publish";
          };
          inherit rabbitmqClusterReference;
        };
      }
    ];
  };

  config.services.k3s.manifests."20-pbx-infrastructure" = lib.mkIf platform.deploy {
    content = [
      {
        apiVersion = "postgresql.cnpg.io/v1";
        kind = "Cluster";
        metadata = metadata "postgres";
        spec = {
          instances = postgresInstances;
          imageName = "ghcr.io/cloudnative-pg/postgresql:18.3";
          enableSuperuserAccess = false;
          affinity = {
            enablePodAntiAffinity = true;
            podAntiAffinityType = "preferred";
          };
          storage = {
            size = "10Gi";
            storageClass = postgresStorageClass;
          };
          resources = {
            requests = {
              cpu = "200m";
              memory = "384Mi";
            };
            limits.memory = "1Gi";
          };
          postgresql.parameters = {
            shared_buffers = "128MB";
            # Each Kamailio SIP worker holds about two connections (auth and SQL), on both edge nodes.
            max_connections = "200";
            # Most WAL is full-page images, which compress well.
            wal_compression = "lz4";
            # Replicas stream through replication slots, which hold the WAL they still need;
            # this extra margin only serves a replica without a slot.
            wal_keep_size = "128MB";
          };
          bootstrap.initdb = {
            database = "pbx";
            owner = "pbx_admin";
          };
          managed.roles = lib.mapAttrsToList (service: name: {
            inherit name;
            ensure = "present";
            login = true;
            superuser = false;
            createdb = false;
            createrole = false;
            "inherit" = false;
            passwordSecret.name = "pbx-${service}-database";
          }) roles;
        }
        // lib.optionalAttrs (postgresInstances > 1) {
          minSyncReplicas = 1;
          maxSyncReplicas = 1;
        }
        // lib.optionalAttrs (platform.postgresBackup.secretsFile != null) {
          plugins = [
            {
              name = "barman-cloud.cloudnative-pg.io";
              isWALArchiver = true;
              parameters.barmanObjectName = platform.postgresBackup.objectStore;
            }
          ];
        };
      }
      {
        apiVersion = "postgresql.cnpg.io/v1";
        kind = "Database";
        metadata = metadata "pbx";
        spec = {
          name = "pbx";
          owner = "pbx_admin";
          cluster.name = "postgres";
          schemas = lib.mapAttrsToList (service: owner: {
            name = builtins.replaceStrings [ "-" ] [ "_" ] service;
            inherit owner;
          }) roles;
          extensions = [ { name = "pg_trgm"; } ];
        };
      }
      {
        apiVersion = "rabbitmq.com/v1beta1";
        kind = "RabbitmqCluster";
        metadata = metadata "rabbitmq";
        spec = {
          replicas = rabbitmqReplicas;
          persistence = {
            storage = "5Gi";
            storageClassName = rabbitmqStorageClass;
          };
          resources = {
            requests = {
              cpu = "100m";
              memory = "512Mi";
            };
            limits.memory = "1Gi";
          };
          # One replica per node: quorum queues need two of three members to survive a node loss.
          affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution = [
            {
              topologyKey = "kubernetes.io/hostname";
              labelSelector.matchLabels."app.kubernetes.io/name" = "rabbitmq";
            }
          ];
          rabbitmq.additionalConfig = ''
            quorum_queue.initial_cluster_size = 3
            quorum_queue.continuous_membership_reconciliation.enabled = true
            quorum_queue.continuous_membership_reconciliation.target_group_size = 3
          '';
        };
      }
      {
        apiVersion = "networking.k8s.io/v1";
        kind = "NetworkPolicy";
        metadata = metadata "internal-ingress";
        spec = {
          podSelector = { };
          policyTypes = [ "Ingress" ];
          ingress = [
            { from = [ { podSelector = { }; } ]; }
            { from = [ { namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "cnpg-system"; } ]; }
            { from = [ { namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "rabbitmq-system"; } ]; }
            (traefikIngress 3000)
          ]
          ++ lib.optional sipEdgeEnabled {
            from = map (address: {
              ipBlock.cidr = if lib.hasInfix "/" address then address else "${address}/32";
            }) sipEdgeAddresses;
            # Kamailio's directory database, FreeSWITCH's callbacks to Telephony, and spooled
            # recording and voicemail uploads to Calls/media.
            ports = [
              {
                protocol = "TCP";
                port = 5432;
              }
              {
                protocol = "TCP";
                port = 3000;
              }
            ];
          };
        };
      }
      {
        apiVersion = "networking.k8s.io/v1";
        kind = "NetworkPolicy";
        metadata = metadata "acme-http01-ingress";
        spec = {
          podSelector.matchLabels."acme.cert-manager.io/http01-solver" = "true";
          policyTypes = [ "Ingress" ];
          ingress = [ (traefikIngress 8089) ];
        };
      }
    ];
  };
}
