{
  config,
  lib,
  pkgs,
  ...
}:
let
  platform = config.services.pbx.platform;
  cfg = platform.sipEdge;
  media = pkgs.callPackage ../../images/rtpengine { };
  local =
    (
      if config.services.k3s.nodeName == null then
        config.networking.hostName
      else
        config.services.k3s.nodeName
    ) == cfg.nodeName;
  metadata = {
    name = "kamailio-1";
    namespace = "pbx";
  };
  databaseEnv = [
    {
      name = "KAM_DATABASE_URL";
      valueFrom.secretKeyRef = {
        name = "pbx-kamailio-database";
        key = "DATABASE_URL";
      };
    }
    {
      name = "PGPASSWORD";
      valueFrom.secretKeyRef = {
        name = "pbx-kamailio-database";
        key = "password";
      };
    }
  ];
  ports = [
    {
      name = "sip-udp";
      containerPort = 5060;
      protocol = "UDP";
    }
    {
      name = "sip-tcp";
      containerPort = 5060;
      protocol = "TCP";
    }
    {
      name = "sips";
      containerPort = 5061;
      protocol = "TCP";
    }
    {
      name = "wss";
      containerPort = 8443;
      protocol = "TCP";
    }
  ];
in
{
  options.services.pbx.platform.sipEdge = {
    enable = lib.mkEnableOption "the fixed-host SIP edge";
    nodeName = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Kubernetes node name that owns the SIP listeners and public address.";
    };
    privateAddress = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Host IPv4 address on which Kamailio binds.";
    };
    extraSourceAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Additional host IPv4 source addresses allowed to reach PostgreSQL, including the Flannel interface address.";
    };
    publicAddress = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Public IPv4 address advertised in SIP signaling.";
    };
    image = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ../../images/kamailio { };
      description = "Kamailio image, preloaded on the selected host.";
    };
    secretsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional additional runtime Secret manifest for adding Kamailio to an existing cluster.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.nodeName != "" && cfg.privateAddress != "" && cfg.publicAddress != "";
        message = "The SIP edge requires an explicit node name and private/public IPv4 addresses.";
      }
      {
        assertion = platform.tlsSecretName != null;
        message = "The SIP edge requires a TLS Secret for SIPS and WSS.";
      }
    ];

    networking.firewall = lib.mkIf local {
      allowedUDPPorts = [ 5060 ];
      allowedUDPPortRanges = [
        {
          from = 30000;
          to = 30199;
        }
      ];
      allowedTCPPorts = [
        5060
        5061
        8443
      ];
    };

    services.k3s = {
      images = lib.optionals local [
        cfg.image
        media
      ];
      manifests."02-pbx-kamailio-secret" = lib.mkIf (platform.deploy && cfg.secretsFile != null) {
        source = cfg.secretsFile;
      };
      manifests."45-pbx-sip-edge" = lib.mkIf platform.deploy {
        content = [
          {
            apiVersion = "apps/v1";
            kind = "Deployment";
            inherit metadata;
            spec = {
              replicas = 1;
              # The replacement needs the same host ports as the old process.
              strategy.type = "Recreate";
              selector.matchLabels.app = metadata.name;
              template = {
                metadata.labels.app = metadata.name;
                spec = {
                  nodeSelector."kubernetes.io/hostname" = cfg.nodeName;
                  hostNetwork = true;
                  dnsPolicy = "ClusterFirstWithHostNet";
                  automountServiceAccountToken = false;
                  terminationGracePeriodSeconds = 30;
                  securityContext = {
                    runAsNonRoot = true;
                    runAsUser = 1000;
                    runAsGroup = 1000;
                    fsGroup = 1000;
                    seccompProfile.type = "RuntimeDefault";
                  };
                  initContainers = [
                    {
                      name = "migrate";
                      image = cfg.image.imageRef;
                      imagePullPolicy = "Never";
                      args = [ "--migrate" ];
                      env = databaseEnv;
                      securityContext = {
                        allowPrivilegeEscalation = false;
                        readOnlyRootFilesystem = true;
                        capabilities.drop = [ "ALL" ];
                      };
                    }
                  ];
                  containers = [
                    {
                      name = "rtpengine";
                      image = media.imageRef;
                      imagePullPolicy = "Never";
                      args = media.defaultArgs ++ [ "--interface=${cfg.privateAddress}!${cfg.publicAddress}" ];
                      readinessProbe.exec.command = media.readinessCommand;
                      securityContext = {
                        allowPrivilegeEscalation = false;
                        readOnlyRootFilesystem = true;
                        capabilities.drop = [ "ALL" ];
                      };
                      resources = {
                        requests = {
                          cpu = "100m";
                          memory = "64Mi";
                        };
                        limits.memory = "256Mi";
                      };
                    }
                    {
                      name = "kamailio";
                      image = cfg.image.imageRef;
                      imagePullPolicy = "Never";
                      inherit ports;
                      env =
                        databaseEnv
                        ++ lib.mapAttrsToList (name: value: { inherit name value; }) {
                          KAM_SIP_IP = cfg.privateAddress;
                          KAM_PUBLIC_IP = cfg.publicAddress;
                          SIP_REALM = platform.sipRealm;
                          PUBLIC_ORIGIN = platform.publicOrigin;
                        };
                      securityContext = {
                        allowPrivilegeEscalation = false;
                        readOnlyRootFilesystem = true;
                        capabilities.drop = [ "ALL" ];
                      };
                      resources = {
                        requests = {
                          cpu = "50m";
                          memory = "96Mi";
                        };
                        limits.memory = "256Mi";
                      };
                      readinessProbe.tcpSocket.port = 5060;
                      startupProbe = {
                        tcpSocket.port = 5060;
                        failureThreshold = 30;
                        periodSeconds = 2;
                      };
                      volumeMounts = [
                        {
                          name = "tls";
                          mountPath = "/secrets/tls";
                          readOnly = true;
                        }
                        {
                          name = "run";
                          mountPath = "/run/kamailio";
                        }
                      ];
                    }
                  ];
                  volumes = [
                    {
                      name = "tls";
                      secret = {
                        secretName = platform.tlsSecretName;
                        defaultMode = 288;
                      };
                    }
                    {
                      name = "run";
                      emptyDir.medium = "Memory";
                    }
                  ];
                };
              };
            };
          }
          {
            apiVersion = "v1";
            kind = "Service";
            inherit metadata;
            spec = {
              clusterIP = "None";
              selector.app = metadata.name;
              ports = map (port: {
                inherit (port) name protocol;
                port = port.containerPort;
                targetPort = port.name;
              }) ports;
            };
          }
        ];
      };
    };
  };
}
