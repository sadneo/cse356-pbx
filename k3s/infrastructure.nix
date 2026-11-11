{
  lib,
  postgresInstances,
  rabbitmqReplicas,
  storageClass,
}:
let
  namespace = "pbx";
  roles = {
    identity = "pbx_identity";
    pbx = "pbx_configuration";
    telephony = "pbx_telephony";
    calls-media = "pbx_calls_media";
    billing = "pbx_billing";
    provisioning = "pbx_provisioning";
  };
in
[
  {
    apiVersion = "v1";
    kind = "ConfigMap";
    metadata = {
      name = "pbx-postgres-bootstrap";
      inherit namespace;
    };
    data."bootstrap.sql" = builtins.readFile ../scripts/bootstrap.sql;
  }
  {
    apiVersion = "postgresql.cnpg.io/v1";
    kind = "Cluster";
    metadata = {
      name = "postgres";
      inherit namespace;
    };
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
        inherit storageClass;
      };
      resources = {
        requests = {
          cpu = "100m";
          memory = "256Mi";
        };
        limits.memory = "512Mi";
      };
      postgresql.parameters = {
        shared_buffers = "128MB";
        max_connections = "100";
      };
      bootstrap.initdb = {
        database = "pbx";
        owner = "pbx_admin";
        postInitApplicationSQLRefs.configMapRefs = [
          {
            name = "pbx-postgres-bootstrap";
            key = "bootstrap.sql";
          }
        ];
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
    };
  }
  {
    apiVersion = "rabbitmq.com/v1beta1";
    kind = "RabbitmqCluster";
    metadata = {
      name = "rabbitmq";
      inherit namespace;
    };
    spec = {
      replicas = rabbitmqReplicas;
      persistence = {
        storage = "5Gi";
        storageClassName = storageClass;
      };
      resources = {
        requests = {
          cpu = "100m";
          memory = "256Mi";
        };
        limits.memory = "512Mi";
      };
      rabbitmq.additionalConfig = ''
        quorum_queue.initial_group_size = 3
        quorum_queue.continuous_membership_reconciliation.enabled = true
        quorum_queue.continuous_membership_reconciliation.target_group_size = 3
      '';
    };
  }
  {
    apiVersion = "networking.k8s.io/v1";
    kind = "NetworkPolicy";
    metadata = {
      name = "internal-ingress";
      inherit namespace;
    };
    spec = {
      podSelector = { };
      policyTypes = [ "Ingress" ];
      ingress = [
        { from = [ { podSelector = { }; } ]; }
        { from = [ { namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "cnpg-system"; } ]; }
        { from = [ { namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "rabbitmq-system"; } ]; }
        {
          from = [
            {
              namespaceSelector.matchLabels."kubernetes.io/metadata.name" = "kube-system";
              podSelector.matchLabels."app.kubernetes.io/name" = "traefik";
            }
          ];
          ports = [
            {
              protocol = "TCP";
              port = 3000;
            }
          ];
        }
      ];
    };
  }
]
