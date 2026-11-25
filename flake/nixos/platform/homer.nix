# Homer 11: SIP capture (HEP) and search, as one all-in-one process. It keeps the DuckLake catalog
# in SQLite and the captured messages as Parquet on its own volume, so it needs no database.
{ config, lib, ... }:

let
  platform = config.services.pbx.platform;
  cfg = platform.homer;
  namespace = "pbx";
  labels.app = "homer";
  dataPath = "/data/homer";
  # FreeSWITCH and RTPEngine may run on nodes outside the edge.
  sipEdgeAddresses = lib.unique (
    builtins.attrValues platform.sipEdge.nodes
    ++ builtins.attrValues platform.sipEdge.freeswitchNodes
    ++ lib.mapAttrsToList (_: node: node.address) platform.sipEdge.mediaNodes
    ++ platform.sipEdge.extraSourceAddresses
  );
  env = lib.mapAttrsToList lib.nameValuePair {
    HOMER_INGEST_ENABLE = "true";
    HOMER_STORAGE_ENABLE = "true";
    HOMER_NODE_ENABLE = "true";
    HOMER_COORDINATOR_ENABLE = "true";

    HOMER_INGEST_UDP_ENABLE = "true";
    HOMER_INGEST_UDP_PORT = toString cfg.hepPort;
    HOMER_INGEST_TCP_ENABLE = "false";
    HOMER_INGEST_HTTP_ENABLE = "false";

    HOMER_STORAGE_DUCKLAKE_CATALOG_TYPE = "sqlite";
    HOMER_STORAGE_DUCKLAKE_CATALOG_PATH = "${dataPath}/homer_catalog.sqlite";
    HOMER_STORAGE_DUCKLAKE_DATA_PATH = "${dataPath}/parquet";
    HOMER_NODE_DUCKLAKE_CATALOG_TYPE = "sqlite";
    HOMER_NODE_DUCKLAKE_CATALOG_PATH = "${dataPath}/homer_catalog.sqlite";
    HOMER_NODE_DUCKLAKE_DATA_PATH = "${dataPath}/parquet";
    # Upstream sizes for much higher capture rates; the edge sends a few hundred messages per
    # second. DuckDB spills past these limits to the volume.
    HOMER_STORAGE_DUCKLAKE_TUNING_MEMORY_LIMIT = "1GB";
    HOMER_NODE_DUCKLAKE_TUNING_MEMORY_LIMIT = "1GB";
    HOMER_STORAGE_DUCKLAKE_COMPACTION_RETENTION_DAYS = toString cfg.retentionDays;

    # The coordinator reaches its own reader over loopback.
    HOMER_NODE_FLIGHT_SERVER_HOST = "127.0.0.1";
    HOMER_COORDINATOR_HTTP_SERVER_HOST = "0.0.0.0";
    HOMER_COORDINATOR_HTTP_SERVER_PORT = "8080";
    HOMER_COORDINATOR_SETTINGS_DB_PATH = "${dataPath}/homer_settings.duckdb";

    HOMER_PROMETHEUS_ENABLE = "true";
    HOMER_PROMETHEUS_PORT = "9090";
    HOMER_LOG_JSON = "true";
  };
in
{
  options.services.pbx.platform.homer = {
    enable = lib.mkEnableOption "Homer SIP capture";
    image = lib.mkOption {
      type = lib.types.str;
      default = "ghcr.io/sipcapture/homer:11.0.367";
      description = "Homer 11 all-in-one image.";
    };
    hepAddress = lib.mkOption {
      type = lib.types.str;
      default = "10.43.0.60";
      description = ''
        Fixed ClusterIP of the HEP Service, in the static band at the bottom of the k3s service range.
        Kamailio, FreeSWITCH, and RTPEngine resolve their capture address once at startup, so it
        must not change when Homer restarts.
      '';
    };
    hepPort = lib.mkOption {
      type = lib.types.port;
      default = 9060;
      description = "UDP port Homer receives HEP on.";
    };
    retentionDays = lib.mkOption {
      type = lib.types.ints.positive;
      default = 7;
      description = "Days of captured messages Homer keeps.";
    };
  };

  config.assertions = lib.optional cfg.enable {
    assertion = platform.sipEdge.enable;
    message = "Homer captures the SIP edge's traffic and requires services.pbx.platform.sipEdge.";
  };

  config.services.k3s.manifests."50-pbx-homer" = lib.mkIf (platform.deploy && cfg.enable) {
    content = [
      {
        apiVersion = "v1";
        kind = "PersistentVolumeClaim";
        metadata = {
          name = "homer-data";
          inherit namespace;
        };
        spec = {
          accessModes = [ "ReadWriteOnce" ];
          # Network volumes let the pod reschedule onto any node.
          storageClassName = "csi-cinder-sc-delete";
          resources.requests.storage = "20Gi";
        };
      }
      {
        apiVersion = "apps/v1";
        kind = "Deployment";
        metadata = {
          name = "homer";
          inherit namespace;
        };
        spec = {
          replicas = 1;
          # The volume is ReadWriteOnce, and the SQLite catalog takes one writer.
          strategy.type = "Recreate";
          selector.matchLabels = labels;
          template = {
            metadata = { inherit labels; };
            spec = {
              automountServiceAccountToken = false;
              securityContext = {
                runAsNonRoot = true;
                runAsUser = 1000;
                runAsGroup = 1000;
                fsGroup = 1000;
                seccompProfile.type = "RuntimeDefault";
              };
              containers = [
                {
                  name = "homer";
                  inherit (cfg) image;
                  inherit env;
                  # DuckDB stages Parquet and installs its extensions under the working directory and
                  # HOME, which the image sets to the data path.
                  workingDir = dataPath;
                  ports = [
                    {
                      name = "hep";
                      containerPort = cfg.hepPort;
                      protocol = "UDP";
                    }
                    {
                      name = "http";
                      containerPort = 8080;
                    }
                    {
                      name = "metrics";
                      containerPort = 9090;
                    }
                  ];
                  securityContext = {
                    allowPrivilegeEscalation = false;
                    readOnlyRootFilesystem = true;
                    capabilities.drop = [ "ALL" ];
                  };
                  resources = {
                    requests = {
                      cpu = "100m";
                      memory = "768Mi";
                    };
                    # Two 1 GB DuckDB instances plus the ingest queue and Go heap.
                    limits.memory = "3Gi";
                  };
                  readinessProbe.httpGet = {
                    path = "/health";
                    port = "http";
                  };
                  volumeMounts = [
                    {
                      name = "data";
                      mountPath = dataPath;
                    }
                    {
                      name = "tmp";
                      mountPath = "/tmp";
                    }
                  ];
                }
              ];
              volumes = [
                {
                  name = "data";
                  persistentVolumeClaim.claimName = "homer-data";
                }
                {
                  name = "tmp";
                  emptyDir = { };
                }
              ];
            };
          };
        };
      }
      {
        apiVersion = "v1";
        kind = "Service";
        metadata = {
          name = "homer";
          inherit namespace labels;
        };
        spec = {
          clusterIP = cfg.hepAddress;
          selector = labels;
          ports = [
            {
              name = "hep";
              protocol = "UDP";
              port = cfg.hepPort;
              targetPort = "hep";
            }
            {
              name = "http";
              port = 8080;
              targetPort = "http";
            }
            {
              name = "metrics";
              port = 9090;
              targetPort = "metrics";
            }
          ];
        };
      }
      {
        # Kamailio, FreeSWITCH, and RTPEngine send HEP from the host network.
        apiVersion = "networking.k8s.io/v1";
        kind = "NetworkPolicy";
        metadata = {
          name = "homer-hep-ingress";
          inherit namespace;
        };
        spec = {
          podSelector.matchLabels = labels;
          policyTypes = [ "Ingress" ];
          ingress = [
            {
              from = map (address: {
                ipBlock.cidr = if lib.hasInfix "/" address then address else "${address}/32";
              }) sipEdgeAddresses;
              ports = [
                {
                  protocol = "UDP";
                  port = cfg.hepPort;
                }
              ];
            }
          ];
        };
      }
    ]
    ++ lib.optional platform.monitoring.enable {
      apiVersion = "operator.victoriametrics.com/v1beta1";
      kind = "VMServiceScrape";
      metadata = {
        name = "homer";
        inherit namespace;
      };
      spec = {
        selector.matchLabels = labels;
        endpoints = [ { port = "metrics"; } ];
      };
    };
  };
}
