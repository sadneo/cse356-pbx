{ config, lib, ... }:
let
  platform = config.services.pbx.platform;
  nodes = platform.garageNodes;
  callsMediaImage = platform.imageRefs.calls-media;
  backup = platform.postgresBackup;
  namespace = "pbx";
  metadata = name: { inherit name namespace; };
  labels.app = "garage";
  replicas = builtins.length nodes;
  storageClass = "garage-local";
  # Below the 100 GiB volume: Garage keeps accepting writes past its layout capacity.
  dataSize = 90;
  claimSizes = {
    meta = "1Gi";
    data = "${toString dataSize}Gi";
  };

  # Pre-bound to the StatefulSet's claims so garage-N always uses the disk on nodes[N].
  volume = index: node: part: {
    apiVersion = "v1";
    kind = "PersistentVolume";
    metadata.name = "garage-${part}-${toString index}";
    spec = {
      capacity.storage = claimSizes.${part};
      accessModes = [ "ReadWriteOnce" ];
      persistentVolumeReclaimPolicy = "Retain";
      storageClassName = storageClass;
      local.path = "/srv/garage/${part}";
      nodeAffinity.required.nodeSelectorTerms = [
        {
          matchExpressions = [
            {
              key = "kubernetes.io/hostname";
              operator = "In";
              values = [ node ];
            }
          ];
        }
      ];
      claimRef = {
        inherit namespace;
        name = "${part}-garage-${toString index}";
      };
    };
  };

  garageToml = ''
    metadata_dir = "/var/lib/garage/meta"
    data_dir = "/var/lib/garage/data"
    db_engine = "sqlite"
    replication_factor = ${toString replicas}
    rpc_bind_addr = "[::]:3901"
    block_ram_buffer_max = "64MiB"
    compression_level = 6

    [kubernetes_discovery]
    namespace = "${namespace}"
    service_name = "garage"
    skip_crd = true

    [s3_api]
    s3_region = "garage"
    api_bind_addr = "[::]:3900"

    [admin]
    api_bind_addr = "[::]:3903"
  '';

  secretEnv = name: key: {
    inherit name;
    valueFrom.secretKeyRef = {
      name = "pbx-garage";
      inherit key;
    };
  };

  backupEnv = name: key: {
    inherit name;
    valueFrom.secretKeyRef = {
      name = "pbx-postgres-backup";
      inherit key;
    };
  };

  podSecurity = {
    runAsNonRoot = true;
    runAsUser = 1000;
    runAsGroup = 1000;
    fsGroup = 1000;
    seccompProfile.type = "RuntimeDefault";
  };
  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };

  volumeClaim = name: size: {
    metadata.name = name;
    spec = {
      accessModes = [ "ReadWriteOnce" ];
      storageClassName = storageClass;
      resources.requests.storage = size;
    };
  };

  configure = {
    backoffLimit = 20;
    template.metadata.labels.app = "garage-configure";
    template.spec = {
      restartPolicy = "OnFailure";
      automountServiceAccountToken = false;
      securityContext = removeAttrs podSecurity [ "fsGroup" ];
      containers = [
        {
          name = "configure";
          image = callsMediaImage;
          args = [ "--configure-storage" ];
          env = [
            {
              name = "GARAGE_ADMIN_URL";
              value = "http://garage-0.garage-nodes.${namespace}.svc.cluster.local:3903";
            }
            {
              name = "GARAGE_LAYOUT";
              value = builtins.toJSON (
                builtins.genList (index: {
                  hostname = "garage-${toString index}";
                  zone = "garage-${toString index}";
                  capacityBytes = dataSize * 1024 * 1024 * 1024;
                }) replicas
              );
            }
            {
              name = "S3_BUCKET";
              value = "pbx-audio";
            }
            (secretEnv "GARAGE_ADMIN_TOKEN" "adminToken")
            (secretEnv "S3_ACCESS_KEY_ID" "accessKeyId")
            (secretEnv "S3_SECRET_ACCESS_KEY" "secretAccessKey")
          ]
          ++ lib.optionals (backup.secretsFile != null) [
            {
              name = "BACKUP_S3_BUCKET";
              value = backup.bucket;
            }
            (backupEnv "BACKUP_S3_ACCESS_KEY_ID" "accessKeyId")
            (backupEnv "BACKUP_S3_SECRET_ACCESS_KEY" "secretAccessKey")
          ];
          securityContext = containerSecurity;
        }
      ];
    };
  };
in
{
  config.services.k3s.manifests."25-pbx-garage" = lib.mkIf platform.deploy {
    content = [
      {
        apiVersion = "storage.k8s.io/v1";
        kind = "StorageClass";
        metadata.name = storageClass;
        provisioner = "kubernetes.io/no-provisioner";
        volumeBindingMode = "WaitForFirstConsumer";
      }
    ]
    ++ builtins.concatLists (
      builtins.genList (
        index:
        map (volume index (builtins.elemAt nodes index)) [
          "meta"
          "data"
        ]
      ) replicas
    )
    ++ [
      {
        apiVersion = "v1";
        kind = "ServiceAccount";
        metadata = metadata "garage";
      }
      # Garage's Kubernetes discovery advertises each node as a GarageNode. Shipping the CRD here
      # (copied from Garage's script/k8s/crd) avoids the 404 Garage hits when it creates the CRD
      # and lists it before the API server serves it, which delays peering by a discovery interval.
      {
        apiVersion = "apiextensions.k8s.io/v1";
        kind = "CustomResourceDefinition";
        metadata.name = "garagenodes.deuxfleurs.fr";
        spec = {
          group = "deuxfleurs.fr";
          names = {
            kind = "GarageNode";
            listKind = "GarageNodeList";
            plural = "garagenodes";
            singular = "garagenode";
          };
          scope = "Namespaced";
          versions = [
            {
              name = "v1";
              served = true;
              storage = true;
              schema.openAPIV3Schema = {
                type = "object";
                required = [ "spec" ];
                properties.spec = {
                  type = "object";
                  required = [
                    "address"
                    "hostname"
                    "port"
                  ];
                  properties = {
                    address = {
                      type = "string";
                      format = "ip";
                    };
                    hostname.type = "string";
                    port = {
                      type = "integer";
                      format = "uint16";
                      minimum = 0;
                    };
                  };
                };
              };
            }
          ];
        };
      }
      {
        apiVersion = "rbac.authorization.k8s.io/v1";
        kind = "Role";
        metadata = metadata "garage-discovery";
        rules = [
          {
            apiGroups = [ "deuxfleurs.fr" ];
            resources = [ "garagenodes" ];
            verbs = [
              "get"
              "list"
              "watch"
              "create"
              "update"
              "patch"
              "delete"
            ];
          }
        ];
      }
      {
        apiVersion = "rbac.authorization.k8s.io/v1";
        kind = "RoleBinding";
        metadata = metadata "garage-discovery";
        subjects = [
          {
            kind = "ServiceAccount";
            name = "garage";
            inherit namespace;
          }
        ];
        roleRef = {
          apiGroup = "rbac.authorization.k8s.io";
          kind = "Role";
          name = "garage-discovery";
        };
      }
      {
        apiVersion = "v1";
        kind = "ConfigMap";
        metadata = metadata "garage-config";
        data."garage.toml" = garageToml;
      }
      # Stable per-node DNS, published before readiness because /health fails until the layout exists.
      {
        apiVersion = "v1";
        kind = "Service";
        metadata = metadata "garage-nodes";
        spec = {
          clusterIP = "None";
          publishNotReadyAddresses = true;
          selector = labels;
          ports = [
            {
              name = "rpc";
              port = 3901;
            }
            {
              name = "admin";
              port = 3903;
            }
          ];
        };
      }
      {
        apiVersion = "v1";
        kind = "Service";
        metadata = metadata "garage";
        spec = {
          selector = labels;
          ports = [
            {
              name = "s3";
              port = 3900;
              targetPort = "s3";
            }
          ];
        };
      }
      {
        apiVersion = "apps/v1";
        kind = "StatefulSet";
        metadata = metadata "garage";
        spec = {
          inherit replicas;
          serviceName = "garage-nodes";
          podManagementPolicy = "Parallel";
          selector.matchLabels = labels;
          template = {
            metadata = {
              inherit labels;
              annotations."pbx/config-sha256" = builtins.hashString "sha256" garageToml;
            };
            spec = {
              serviceAccountName = "garage";
              securityContext = podSecurity;
              # Each node is its own zone, so replicas must land on different servers.
              affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution = [
                {
                  labelSelector.matchLabels = labels;
                  topologyKey = "kubernetes.io/hostname";
                }
              ];
              containers = [
                {
                  name = "garage";
                  image = "docker.io/dxflrs/garage:v2.5.0";
                  env = [
                    (secretEnv "GARAGE_RPC_SECRET" "rpcSecret")
                    (secretEnv "GARAGE_ADMIN_TOKEN" "adminToken")
                  ];
                  ports = [
                    {
                      name = "s3";
                      containerPort = 3900;
                    }
                    {
                      name = "rpc";
                      containerPort = 3901;
                    }
                    {
                      name = "admin";
                      containerPort = 3903;
                    }
                  ];
                  volumeMounts = [
                    {
                      name = "config";
                      mountPath = "/etc/garage.toml";
                      subPath = "garage.toml";
                    }
                    {
                      name = "meta";
                      mountPath = "/var/lib/garage/meta";
                    }
                    {
                      name = "data";
                      mountPath = "/var/lib/garage/data";
                    }
                  ];
                  readinessProbe = {
                    httpGet = {
                      path = "/health";
                      port = "admin";
                    };
                    periodSeconds = 5;
                  };
                  resources = {
                    requests = {
                      cpu = "50m";
                      memory = "96Mi";
                    };
                    limits.memory = "256Mi";
                  };
                  securityContext = containerSecurity;
                }
              ];
              volumes = [
                {
                  name = "config";
                  configMap.name = "garage-config";
                }
              ];
            };
          };
          volumeClaimTemplates = [
            (volumeClaim "meta" claimSizes.meta)
            (volumeClaim "data" claimSizes.data)
          ];
        };
      }
      # Job specs are immutable, so a changed spec gets a new name instead of a failed apply.
      {
        apiVersion = "batch/v1";
        kind = "Job";
        metadata =
          metadata "garage-configure-${
            builtins.substring 0 10 (builtins.hashString "sha256" (builtins.toJSON configure))
          }"
          // {
            labels.app = "garage-configure";
          };
        spec = configure;
      }
    ];
  };
}
