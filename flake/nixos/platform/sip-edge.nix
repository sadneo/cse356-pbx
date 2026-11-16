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
  freeswitch = pkgs.callPackage ../../images/freeswitch { };
  # FreeSWITCH's writable state is per-process: live calls die with the container anyway.
  freeswitchMounts = {
    run = "/run/freeswitch";
    state = "/var/lib/freeswitch";
    log = "/var/log/freeswitch";
    tmp = "/tmp";
  };
  # Recordings, voicemail, and undelivered FreeSWITCH and Kamailio call records outlive the pod
  # until the uploader delivers them.
  spoolPath = "/var/lib/pbx-sip-edge/spool";
  spoolMount = {
    name = "spool";
    mountPath = "/var/spool/pbx";
  };
  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };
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
  # Optional so the edge serves internal calls before vendor credentials are provisioned.
  pstnEnv =
    map
      (key: {
        name = key;
        valueFrom.secretKeyRef = {
          name = "pbx-pstn";
          inherit key;
          optional = true;
        };
      })
      [
        "PSTN_US_USERNAME"
        "PSTN_US_PASSWORD"
        "PSTN_INTL_USERNAME"
        "PSTN_INTL_PASSWORD"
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
    didAddress = lib.mkOption {
      type = lib.types.str;
      default = "130.245.136.142";
      description = "IPv4 address the DID provider sends incoming calls from; Kamailio accepts them without authentication.";
    };
    pstnUsHost = lib.mkOption {
      type = lib.types.str;
      default = "us-vendor.cse356.compas.cs.stonybrook.edu:5060";
      description = "US PSTN vendor SIP host and port; credentials are in the pbx-pstn Secret.";
    };
    pstnIntlHost = lib.mkOption {
      type = lib.types.str;
      default = "intl-vendor.cse356.compas.cs.stonybrook.edu:5060";
      description = "International PSTN vendor SIP host and port; credentials are in the pbx-pstn Secret.";
    };
    mediaPorts = lib.mkOption {
      type = lib.types.submodule {
        options = {
          from = lib.mkOption { type = lib.types.port; };
          to = lib.mkOption { type = lib.types.port; };
        };
      };
      # Each relayed call leg holds an RTP/RTCP pair on both sides (4 ports), so this range carries
      # about 2,500 direct calls or 1,250 calls bridged through FreeSWITCH. It stays clear of the
      # k3s NodePort range (30000-32767), the kernel's ephemeral ports (32768+), and FreeSWITCH's
      # loopback-side range (16384-19999).
      default = {
        from = 20000;
        to = 29999;
      };
      description = "Public UDP port range RTPEngine relays media on; the cloud firewall must allow it.";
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

    systemd.tmpfiles.rules = lib.optional local "d ${spoolPath} 0700 1000 1000 -";

    networking.firewall = lib.mkIf local {
      allowedUDPPorts = [ 5060 ];
      allowedUDPPortRanges = [ cfg.mediaPorts ];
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
        freeswitch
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
                  # Resolve service FQDNs directly over TCP: a lost UDP query stalls the resolver for
                  # 5 seconds, past FreeSWITCH's dialplan fetch timeout.
                  dnsConfig.options = [
                    {
                      name = "ndots";
                      value = "1";
                    }
                    { name = "use-vc"; }
                  ];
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
                      args = media.defaultArgs ++ [
                        "--interface=${cfg.privateAddress}!${cfg.publicAddress}"
                        "--port-min=${toString cfg.mediaPorts.from}"
                        "--port-max=${toString cfg.mediaPorts.to}"
                      ];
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
                      # TELEPHONY_URL, for outbound call routing.
                      envFrom = [ { configMapRef.name = "pbx-config"; } ];
                      env =
                        databaseEnv
                        ++ pstnEnv
                        ++ [
                          {
                            name = "INTERNAL_TOKEN";
                            valueFrom.secretKeyRef = {
                              name = "pbx-internal";
                              key = "token";
                            };
                          }
                        ]
                        ++ lib.mapAttrsToList (name: value: { inherit name value; }) {
                          KAM_SIP_IP = cfg.privateAddress;
                          KAM_PUBLIC_IP = cfg.publicAddress;
                          KAM_DID_IP = cfg.didAddress;
                          SIP_REALM = platform.sipRealm;
                          PUBLIC_ORIGIN = platform.publicOrigin;
                          PSTN_US_HOST = cfg.pstnUsHost;
                          PSTN_INTL_HOST = cfg.pstnIntlHost;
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
                        spoolMount
                      ];
                    }
                    {
                      name = "freeswitch";
                      image = freeswitch.imageRef;
                      imagePullPolicy = "Never";
                      # Kamailio hands calls over on loopback; RTPEngine reaches media on the private address.
                      env =
                        lib.mapAttrsToList (name: value: { inherit name value; }) {
                          SIP_REALM = platform.sipRealm;
                          FS_SIP_IP = "127.0.0.1";
                          FS_SIP_PORT = "5080";
                          FS_RTP_IP = cfg.privateAddress;
                          FS_XML_CURL_URL = "http://telephony.pbx.svc.cluster.local/internal/freeswitch/xml";
                        }
                        ++ [
                          {
                            name = "FS_XML_CURL_PASSWORD";
                            valueFrom.secretKeyRef = {
                              name = "pbx-internal";
                              key = "token";
                            };
                          }
                          {
                            name = "FS_EVENT_SOCKET_PASSWORD";
                            valueFrom.secretKeyRef = {
                              name = "pbx-freeswitch";
                              key = "eventSocketPassword";
                            };
                          }
                        ];
                      securityContext = containerSecurity;
                      resources = {
                        requests = {
                          cpu = "100m";
                          memory = "128Mi";
                        };
                        limits.memory = "512Mi";
                      };
                      # Probes skip $(VAR) expansion; the entrypoint already puts bash in the image.
                      readinessProbe.exec.command = [
                        pkgs.runtimeShell
                        "-c"
                        ''[[ $(fs_cli --password="$FS_EVENT_SOCKET_PASSWORD" --execute="sofia status") == *internal*RUNNING* ]]''
                      ];
                      volumeMounts = [
                        spoolMount
                      ]
                      ++ lib.mapAttrsToList (name: mountPath: {
                        name = "freeswitch-${name}";
                        inherit mountPath;
                      }) freeswitchMounts;
                    }
                    {
                      name = "spool-uploader";
                      image = platform.imageRefs.telephony;
                      args = [ "--upload-spool" ];
                      envFrom = [ { configMapRef.name = "pbx-config"; } ];
                      env = [
                        {
                          name = "INTERNAL_TOKEN";
                          valueFrom.secretKeyRef = {
                            name = "pbx-internal";
                            key = "token";
                          };
                        }
                      ];
                      securityContext = containerSecurity;
                      resources = {
                        requests = {
                          cpu = "10m";
                          memory = "48Mi";
                        };
                        limits.memory = "128Mi";
                      };
                      volumeMounts = [ spoolMount ];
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
                    {
                      name = "spool";
                      hostPath = {
                        path = spoolPath;
                        type = "Directory";
                      };
                    }
                  ]
                  ++ map (name: {
                    name = "freeswitch-${name}";
                    emptyDir = { };
                  }) (builtins.attrNames freeswitchMounts);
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
