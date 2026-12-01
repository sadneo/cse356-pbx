{ config, lib, ... }:
let
  platform = config.services.pbx.platform;
  volumes = platform.garageVolumes;
  callsMediaImage = platform.imageRefs.calls-media;
  namespace = "pbx";
  metadata = name: { inherit name namespace; };
  labels.app = "garage";
  replicas = builtins.length volumes;
  # Has no provisioner, so a claim that misses its volume stays pending instead of getting a blank one.
  storageClass = "garage-cinder";
  # The Cinder volume size in GiB. Raise it after growing the volumes so the manifest matches.
  volumeSize = 150;
  # Below the volume size: Garage keeps accepting writes past its layout capacity.
  dataSize = 140;

  # Pre-bound to the StatefulSet's claim, so garage-N always mounts volumes[N] wherever it runs.
  # Retain keeps the Cinder volume when the PersistentVolume is deleted.
  volume = index: id: {
    apiVersion = "v1";
    kind = "PersistentVolume";
    metadata.name = "garage-${toString index}";
    spec = {
      capacity.storage = "${toString volumeSize}Gi";
      accessModes = [ "ReadWriteOnce" ];
      persistentVolumeReclaimPolicy = "Retain";
      storageClassName = storageClass;
      csi = {
        driver = "cinder.csi.openstack.org";
        volumeHandle = id;
        fsType = "ext4";
      };
      claimRef = {
        inherit namespace;
        name = "storage-garage-${toString index}";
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

  podSecurity = {
    runAsNonRoot = true;
    runAsUser = 1000;
    runAsGroup = 1000;
    fsGroup = 1000;
    # The kubelet relabels every block file only when the volume root's group or mode differs.
    fsGroupChangePolicy = "OnRootMismatch";
    seccompProfile.type = "RuntimeDefault";
  };
  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };

  configure = {
    backoffLimit = 20;
    template.metadata.labels.app = "garage-configure";
    template.spec = {
      restartPolicy = "OnFailure";
      automountServiceAccountToken = false;
      securityContext = removeAttrs podSecurity [
        "fsGroup"
        "fsGroupChangePolicy"
      ];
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
        allowVolumeExpansion = true;
      }
    ]
    ++ lib.imap0 volume volumes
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
          # Losing two replicas at once stops writes, so pods restart only when deleted one at a time.
          updateStrategy.type = "OnDelete";
          selector.matchLabels = labels;
          template = {
            metadata = {
              inherit labels;
              annotations."pbx/config-sha256" = builtins.hashString "sha256" garageToml;
            };
            spec = {
              serviceAccountName = "garage";
              securityContext = podSecurity;
              # Each node is its own zone, so replicas must land on different servers. FreeSWITCH
              # nodes run hottest, and Garage stalls when starved.
              affinity.podAntiAffinity = {
                requiredDuringSchedulingIgnoredDuringExecution = [
                  {
                    labelSelector.matchLabels = labels;
                    topologyKey = "kubernetes.io/hostname";
                  }
                ];
                preferredDuringSchedulingIgnoredDuringExecution = [
                  {
                    weight = 100;
                    podAffinityTerm = {
                      labelSelector.matchLabels.app = "freeswitch";
                      topologyKey = "kubernetes.io/hostname";
                    };
                  }
                ];
              };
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
                      name = "storage";
                      mountPath = "/var/lib/garage";
                    }
                  ];
                  readinessProbe = {
                    httpGet = {
                      path = "/health";
                      port = "admin";
                    };
                    periodSeconds = 5;
                  };
                  # The memory limit includes page cache. The SQLite metadata (db plus WAL, a few GB)
                  # must stay cached, or every lookup reads the volume, which saturates its IOPS cap
                  # and stalls RPC pings and writes.
                  resources = {
                    requests = {
                      cpu = "100m";
                      memory = "1Gi";
                    };
                    limits.memory = "4Gi";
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
            {
              metadata.name = "storage";
              spec = {
                accessModes = [ "ReadWriteOnce" ];
                storageClassName = storageClass;
                resources.requests.storage = "${toString volumeSize}Gi";
              };
            }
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
