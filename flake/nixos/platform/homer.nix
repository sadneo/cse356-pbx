# Homer 11: SIP capture (HEP) and search, as one all-in-one process. It keeps the DuckLake catalog
# in SQLite and the captured messages as Parquet on its own volume, so it needs no database.
{
  config,
  lib,
  pkgs,
  ...
}:

let
  platform = config.services.pbx.platform;
  cfg = platform.homer;
  namespace = "pbx";
  labels.app = "homer";
  dataPath = "/data/homer";
  edge = platform.sipEdge;
  # FreeSWITCH and RTPEngine may run on nodes outside the edge.
  sipEdgeAddresses = lib.unique (
    builtins.attrValues edge.nodes
    ++ builtins.attrValues edge.freeswitchNodes
    ++ lib.mapAttrsToList (_: node: node.address) edge.mediaNodes
    ++ edge.extraSourceAddresses
  );
  kamailioAddresses = lib.unique (
    lib.optional (edge.virtualAddress != null) edge.virtualAddress ++ builtins.attrValues edge.nodes
  );

  # A sidecar applies the dashboards and IP aliases from the homer-provisioning ConfigMap, signed in
  # as an admin account the init container creates with a fresh password on every pod start.
  provisioner = pkgs.callPackage ../../images/homer-provisioner { };
  provisionerUser = "provisioner";
  credentialsPath = "/run/homer-provisioner";
  provisioningPath = "/etc/homer-provisioning";
  settingsPath = "${dataPath}/homer_settings.duckdb";
  dashboards = import ./homer-dashboards.nix {
    inherit lib kamailioAddresses;
    inherit (edge) didAddresses;
  };
  # Names for addresses in Homer's call ladders. Each node runs RTPEngine and may run FreeSWITCH.
  alias = name: ip: {
    alias = name;
    inherit ip;
    mask = 32;
  };
  aliases =
    lib.mapAttrsToList alias (
      lib.mapAttrs (_: node: node.address) edge.mediaNodes // edge.freeswitchNodes // edge.nodes
    )
    ++ lib.optional (edge.virtualAddress != null) (alias "sip-edge" edge.virtualAddress)
    ++ map (alias "did-provider") edge.didAddresses;
  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };
  dataMounts = [
    {
      name = "data";
      mountPath = dataPath;
    }
    {
      name = "tmp";
      mountPath = "/tmp";
    }
  ];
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
    HOMER_COORDINATOR_SETTINGS_DB_PATH = settingsPath;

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
      default = 1;
      description = "Days of captured messages Homer keeps.";
    };
  };

  config.assertions = lib.optional cfg.enable {
    assertion = platform.sipEdge.enable;
    message = "Homer captures the SIP edge's traffic and requires services.pbx.platform.sipEdge.";
  };

  # Homer may run on any node.
  config.services.k3s.images = lib.mkIf cfg.enable [ provisioner ];

  config.services.k3s.manifests."50-pbx-homer" = lib.mkIf (platform.deploy && cfg.enable) {
    content = [
      {
        apiVersion = "v1";
        kind = "ConfigMap";
        metadata = {
          name = "homer-provisioning";
          inherit namespace;
        };
        data = {
          "dashboards.json" = builtins.toJSON dashboards;
          "aliases.json" = builtins.toJSON aliases;
        };
      }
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
          # A busy day captures ~11 GB of SIP and RTCP; this leaves room for the retained day plus
          # the current one.
          resources.requests.storage = "30Gi";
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
              initContainers = [
                {
                  # Homer stores a SHA-256 hex digest as a legacy password hash; the password is
                  # 256 random bits, so it needs no salt or stretching.
                  name = "provisioner-credentials";
                  inherit (cfg) image;
                  command = [
                    "bash"
                    "-euo"
                    "pipefail"
                    "-c"
                    ''
                      password=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
                      hash=$(printf %s "$password" | sha256sum | cut -d ' ' -f 1)
                      printf '{"coordinator":{"settings_db_path":"%s","auth":{"type":"internal","admin_user":"%s","admin_password_hash":"%s"}}}' \
                        ${settingsPath} ${provisionerUser} "$hash" >${credentialsPath}/reset.json
                      /homer --reset-admin-password --config-path ${credentialsPath}/reset.json
                      rm ${credentialsPath}/reset.json
                      printf %s "$password" >${credentialsPath}/password
                    ''
                  ];
                  workingDir = dataPath;
                  securityContext = containerSecurity;
                  volumeMounts = dataMounts ++ [
                    {
                      name = "credentials";
                      mountPath = credentialsPath;
                    }
                  ];
                }
              ];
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
                  securityContext = containerSecurity;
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
                  volumeMounts = dataMounts;
                }
                {
                  name = "provisioner";
                  image = provisioner.imageRef;
                  imagePullPolicy = "Never";
                  env = lib.mapAttrsToList lib.nameValuePair {
                    HOMER_URL = "http://127.0.0.1:8080";
                    HOMER_USER = provisionerUser;
                    HOMER_PASSWORD_FILE = "${credentialsPath}/password";
                    HOMER_PROVISIONING_DIR = provisioningPath;
                  };
                  securityContext = containerSecurity;
                  resources = {
                    requests = {
                      cpu = "10m";
                      memory = "16Mi";
                    };
                    limits.memory = "64Mi";
                  };
                  volumeMounts = [
                    {
                      name = "credentials";
                      mountPath = credentialsPath;
                      readOnly = true;
                    }
                    {
                      name = "provisioning";
                      mountPath = provisioningPath;
                      readOnly = true;
                    }
                    {
                      name = "provisioner-tmp";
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
                {
                  name = "credentials";
                  emptyDir.medium = "Memory";
                }
                {
                  name = "provisioning";
                  configMap.name = "homer-provisioning";
                }
                {
                  name = "provisioner-tmp";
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
