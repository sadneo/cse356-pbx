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
  # Undelivered call records, recordings, and voicemail outlive the pod until the uploader delivers
  # them. Kamailio and FreeSWITCH keep separate spools because they can share a node.
  edgeSpoolPath = "/var/lib/pbx-sip-edge/spool";
  freeswitchSpoolPath = "/var/lib/pbx-freeswitch/spool";
  spoolMount = {
    name = "spool";
    mountPath = "/var/spool/pbx";
  };
  spoolVolume = path: {
    name = "spool";
    hostPath = {
      inherit path;
      type = "Directory";
    };
  };
  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };
  podSpec = {
    hostNetwork = true;
    dnsPolicy = "ClusterFirstWithHostNet";
    # Resolve service FQDNs directly over TCP: a lost UDP query stalls the resolver for 5 seconds,
    # past FreeSWITCH's dialplan fetch timeout.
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
  };
  nodeName =
    if config.services.k3s.nodeName == null then
      config.networking.hostName
    else
      config.services.k3s.nodeName;
  edge = cfg.nodes ? ${nodeName};
  mediaHost = cfg.mediaNodes ? ${nodeName};
  mediaAddresses = lib.mapAttrsToList (_: node: node.address) cfg.mediaNodes;
  freeswitchHost = cfg.freeswitchNodes ? ${nodeName};
  freeswitchAddresses = builtins.attrValues cfg.freeswitchNodes;
  # A rollout starts each replacement on a spare node before the old instance drains, when one exists.
  freeswitchSpareNode = cfg.freeswitchReplicas < builtins.length freeswitchAddresses;
  # Calls in progress get this long to end before a stopping instance drops them.
  freeswitchDrainSeconds = 600;
  freeswitchNodeTerm.matchExpressions = [
    {
      key = "kubernetes.io/hostname";
      operator = "In";
      values = builtins.attrNames cfg.freeswitchNodes;
    }
  ];
  edgeAddresses = builtins.attrValues cfg.nodes;
  replicated = builtins.length edgeAddresses > 1;
  keepalivedPeers = lib.remove cfg.nodes.${nodeName} edgeAddresses;
  virtualAddress = if cfg.virtualAddress == null then lib.head edgeAddresses else cfg.virtualAddress;
  secretEnv = name: secret: key: {
    inherit name;
    valueFrom.secretKeyRef = {
      name = secret;
      inherit key;
    };
  };
  # Kamailio trusts business context from FreeSWITCH only alongside this shared token.
  trunkToken = name: secretEnv name "pbx-freeswitch" "eventSocketPassword";
  databaseEnv = [
    (secretEnv "KAM_DATABASE_URL" "pbx-kamailio-database" "DATABASE_URL")
    (secretEnv "PGPASSWORD" "pbx-kamailio-database" "password")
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
  spoolUploader = {
    name = "spool-uploader";
    image = platform.imageRefs.telephony;
    args = [ "--upload-spool" ];
    envFrom = [ { configMapRef.name = "pbx-config"; } ];
    env = [
      (secretEnv "INTERNAL_TOKEN" "pbx-internal" "token")
      # V8 sizes its heap from host memory; cap it below the limit so it collects garbage first.
      {
        name = "NODE_OPTIONS";
        value = "--max-old-space-size=64";
      }
    ];
    securityContext = containerSecurity;
    resources = {
      requests = {
        cpu = "10m";
        memory = "64Mi";
      };
      limits.memory = "128Mi";
    };
    volumeMounts = [ spoolMount ];
  };
  # Edge nodes replicate registrations and dialogs to each other over DMQ on this port.
  dmqPort = 5090;
  # Kamailio serves Prometheus metrics on the node address.
  metricsPort = 9494;
  homer = platform.homer;
  hepTarget = "${homer.hepAddress}:${toString homer.hepPort}";
  # Kamailio sends RTPEngine's control protocol to each media node on this port.
  ngPort = 2223;
  # Each media node advertises its own public address, so every node gets its own DaemonSet.
  # A DaemonSet also keeps media running on a cordoned node.
  mediaDaemonSet = name: node: {
    apiVersion = "apps/v1";
    kind = "DaemonSet";
    metadata = {
      name = "rtpengine-${name}";
      namespace = "pbx";
    };
    spec = {
      selector.matchLabels = {
        app = "rtpengine";
        node = name;
      };
      template = {
        metadata.labels = {
          app = "rtpengine";
          node = name;
        };
        spec = podSpec // {
          affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [
            {
              matchExpressions = [
                {
                  key = "kubernetes.io/hostname";
                  operator = "In";
                  values = [ name ];
                }
              ];
            }
          ];
          containers = [
            {
              name = "rtpengine";
              image = media.imageRef;
              imagePullPolicy = "Never";
              # Kamailio's offers pick "pub" for phones and "priv" for FreeSWITCH.
              args =
                lib.subtractLists [ "--listen-ng=127.0.0.1:${toString ngPort}" "--table=-1" ] media.defaultArgs
                ++ media.kernelArgs
                ++ [
                  "--listen-ng=${node.address}:${toString ngPort}"
                  "--interface=pub/${node.address}!${node.publicAddress}"
                  "--interface=priv/${node.address}"
                  "--port-min=${toString cfg.mediaPorts.from}"
                  "--port-max=${toString cfg.mediaPorts.to}"
                ]
                # Per-call RTCP quality reports.
                ++ lib.optionals homer.enable [
                  "--homer=${hepTarget}"
                  "--homer-protocol=udp"
                  "--homer-id=3"
                ];
              readinessProbe.exec.command = media.readinessCommand;
              # Root with CAP_NET_ADMIN manages the nftables rule for in-kernel forwarding.
              securityContext = containerSecurity // {
                runAsNonRoot = false;
                runAsUser = 0;
                runAsGroup = 0;
                capabilities = {
                  drop = [ "ALL" ];
                  add = [ "NET_ADMIN" ];
                };
              };
              resources = {
                requests = {
                  # About 3 cores relay ~300 concurrent calls, nearly all transcoded. An accurate
                  # request steers FreeSWITCH and other pods toward nodes with spare CPU.
                  cpu = "3000m";
                  # Transcoded calls hold several MiB of codec state each.
                  memory = "256Mi";
                };
                limits.memory = "3Gi";
              };
            }
          ];
        };
      };
    };
  };
  port = name: containerPort: protocol: { inherit name containerPort protocol; };
  ports = [
    (port "sip-udp" 5060 "UDP")
    (port "sip-tcp" 5060 "TCP")
    (port "sips" 5061 "TCP")
    (port "wss" 8443 "TCP")
    (port "dmq" dmqPort "UDP")
    (port "metrics" metricsPort "TCP")
  ];

  allowFrom =
    sources: port:
    lib.concatMapStrings (
      src: "iptables -A nixos-fw -p udp -s ${src} --dport ${port} -j nixos-fw-accept\n"
    ) sources;
  allowVrrpFrom = lib.concatMapStrings (
    src: "iptables -A nixos-fw -p vrrp -s ${src} -j nixos-fw-accept\n"
  );
in
{
  options.services.pbx.platform.sipEdge = {
    enable = lib.mkEnableOption "the SIP edge";
    nodes = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Private IPv4 address of each Kubernetes node that runs Kamailio, keyed by node name.";
    };
    mediaNodes = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            address = lib.mkOption {
              type = lib.types.str;
              description = "Private IPv4 address of the node.";
            };
            publicAddress = lib.mkOption {
              type = lib.types.str;
              description = "Public IPv4 address that reaches the node, advertised to phones in SDP.";
            };
            weight = lib.mkOption {
              type = lib.types.ints.positive;
              default = 1;
              description = "Relative share of new calls this node's RTPEngine receives.";
            };
          };
        }
      );
      default = lib.mapAttrs (_: address: {
        inherit address;
        publicAddress = cfg.publicAddress;
      }) cfg.nodes;
      defaultText = lib.literalExpression "the edge nodes, advertising the SIP public address";
      description = "Nodes that run RTPEngine, keyed by node name. Kamailio spreads calls across every RTPEngine that answers, by a hash of the Call-ID weighted by `weight`, so each node needs its own public address.";
    };
    virtualAddress = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Private IPv4 address the edge listens on; keepalived moves it between edge nodes. Defaults to the address of a single edge node.";
    };
    interface = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Host interface that carries the virtual address on replicated edge nodes.";
    };
    freeswitchNodes = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = cfg.nodes;
      defaultText = lib.literalExpression "config.services.pbx.platform.sipEdge.nodes";
      description = "Private IPv4 address of each node FreeSWITCH may run on, keyed by node name. Kamailio probes every address and spreads feature calls across the instances that answer.";
    };
    freeswitchReplicas = lib.mkOption {
      type = lib.types.ints.positive;
      default = 1;
      description = "Number of FreeSWITCH instances, each on its own node from freeswitchNodes.";
    };
    preferredNode = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Edge node that holds the virtual address while it is healthy.";
    };
    extraSourceAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Additional IPv4 addresses or CIDR blocks allowed to reach PostgreSQL, Telephony, and Calls/media from host-network processes, such as the pod network that nodes send from through Flannel.";
    };
    publicAddress = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Public IPv4 address advertised in SIP signaling.";
    };
    didAddresses = lib.mkOption {
      type = lib.types.nonEmptyListOf lib.types.str;
      # The provider's public address and its address on the private network.
      default = [
        "130.245.136.142"
        "10.0.1.109"
      ];
      description = "IPv4 addresses the DID provider sends incoming calls from; Kamailio accepts them without authentication.";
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
      # about 2,500 direct calls or 1,250 calls bridged through FreeSWITCH per node. It stays clear of the
      # k3s NodePort range (30000-32767), the kernel's ephemeral ports (32768+), and FreeSWITCH's
      # range (16384-19999).
      default = {
        from = 20000;
        to = 29999;
      };
      description = "Public UDP port range RTPEngine relays media on.";
    };
    image = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ../../images/kamailio { };
      description = "Kamailio image, preloaded on the edge nodes.";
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
        assertion =
          cfg.publicAddress != ""
          && cfg.freeswitchReplicas <= builtins.length freeswitchAddresses
          && cfg.mediaNodes != { }
          && (cfg.preferredNode == null || cfg.nodes ? ${cfg.preferredNode})
          && (replicated -> cfg.virtualAddress != null && cfg.interface != "");
        message = "The SIP edge requires a public address, a FreeSWITCH node for each FreeSWITCH replica, at least one media node, and its preferred node must be an edge node; replicated edge nodes also need a virtual address and its interface.";
      }
      {
        assertion = platform.tlsSecretName != null;
        message = "The SIP edge requires a TLS Secret for SIPS and WSS.";
      }
    ];

    systemd.tmpfiles.rules =
      lib.optional edge "d ${edgeSpoolPath} 0700 1000 1000 -"
      ++ lib.optional freeswitchHost "d ${freeswitchSpoolPath} 0700 1000 1000 -";

    # RTPEngine forwards streams that need no transcoding in the kernel.
    boot.extraModulePackages = lib.optional mediaHost (
      config.boot.kernelPackages.callPackage ../../packages/rtpengine/kernel-module.nix {
        rtpengine = media.daemon;
      }
    );
    boot.kernelModules = lib.optional mediaHost "nft_rtpengine";

    # The standby binds the virtual address before keepalived assigns it.
    boot.kernel.sysctl."net.ipv4.ip_nonlocal_bind" = lib.mkIf edge 1;

    networking.firewall = {
      allowedUDPPorts = lib.optional edge 5060;
      allowedUDPPortRanges = lib.optional mediaHost cfg.mediaPorts;
      allowedTCPPorts =
        lib.optionals edge [
          5060
          5061
          8443
        ]
        # vmagent scrapes from other nodes arrive masqueraded, like node-exporter's.
        ++ lib.optional (edge && platform.monitoring.enable) metricsPort;

      # Kamailio signals from the virtual address; RTPEngine reaches FreeSWITCH from node addresses.
      # Kamailio listens on 5070 for FreeSWITCH, which listens on 5080 with RTP on 16384-19999.
      # Kamailio controls every RTPEngine on port 2223.
      extraCommands =
        lib.optionalString edge (
          allowFrom freeswitchAddresses "5070"
          + allowFrom edgeAddresses (toString dmqPort)
          + lib.optionalString replicated (allowVrrpFrom keepalivedPeers)
        )
        + lib.optionalString mediaHost (allowFrom (edgeAddresses ++ [ virtualAddress ]) (toString ngPort))
        + lib.optionalString freeswitchHost (
          allowFrom (edgeAddresses ++ [ virtualAddress ]) "5080" + allowFrom mediaAddresses "16384:19999"
        );
    };

    services.keepalived = lib.mkIf (edge && replicated) {
      enable = true;
      # The module's own rule is removed on every firewall reload, and iptables fails the whole
      # reload when no such rule exists yet. allowVrrpFrom opens the protocol to the peers instead.
      openFirewall = false;
      vrrpScripts.sip_edge = {
        # Kamailio's health listener.
        script = "${pkgs.writeShellScript "sip-edge-health" "</dev/tcp/${cfg.nodes.${nodeName}}/5065"}";
        user = "nobody";
        interval = 1;
        fall = 2;
        rise = 2;
      };
      vrrpInstances.sip_edge = {
        inherit (cfg) interface;
        state = "BACKUP";
        virtualRouterId = 56;
        # The preferred node takes the address back once it has been healthy for a minute.
        priority = if nodeName == cfg.preferredNode then 150 else 100;
        extraConfig = "preempt_delay 60";
        unicastSrcIp = cfg.nodes.${nodeName};
        unicastPeers = keepalivedPeers;
        # flannel takes the first non-deprecated address on the interface and prefers permanent ones,
        # so a k3s start while this node holds the address would tunnel pod traffic from it and lose
        # the pod network when the address moves. Deprecating it keeps flannel on the node address.
        # The module has no option for preferred_lft and copies addr into the line verbatim.
        virtualIps = [ { addr = "${virtualAddress}/32 preferred_lft 0"; } ];
        trackScripts = [ "sip_edge" ];
      };
    };

    services.k3s = {
      images =
        lib.optional edge cfg.image
        ++ lib.optional mediaHost media
        ++ lib.optional freeswitchHost freeswitch;
      manifests."02-pbx-kamailio-secret" = lib.mkIf (platform.deploy && cfg.secretsFile != null) {
        source = cfg.secretsFile;
      };
      manifests."45-pbx-sip-edge" = lib.mkIf platform.deploy {
        content = [
          {
            apiVersion = "apps/v1";
            kind = "DaemonSet";
            metadata = {
              name = "sip-edge";
              namespace = "pbx";
            };
            # Rolls one node at a time; keepalived moves the virtual address off the restarting node,
            # and the replacement copies registrations and dialogs from its peer over DMQ.
            spec = {
              selector.matchLabels.app = "sip-edge";
              updateStrategy.rollingUpdate.maxUnavailable = 1;
              # A replacement must have synced from its peer before the next node restarts.
              minReadySeconds = 10;
              template = {
                metadata.labels.app = "sip-edge";
                spec = podSpec // {
                  affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [
                    {
                      matchExpressions = [
                        {
                          key = "kubernetes.io/hostname";
                          operator = "In";
                          values = builtins.attrNames cfg.nodes;
                        }
                      ];
                    }
                  ];
                  initContainers = [
                    {
                      name = "migrate";
                      image = cfg.image.imageRef;
                      imagePullPolicy = "Never";
                      args = [ "--migrate" ];
                      env = databaseEnv;
                      securityContext = containerSecurity;
                    }
                  ];
                  containers = [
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
                          (secretEnv "INTERNAL_TOKEN" "pbx-internal" "token")
                          (trunkToken "KAM_TRUNK_TOKEN")
                          {
                            name = "KAM_NODE_IP";
                            valueFrom.fieldRef.fieldPath = "status.hostIP";
                          }
                        ]
                        ++ lib.mapAttrsToList (lib.nameValuePair) {
                          KAM_SIP_IP = virtualAddress;
                          KAM_PUBLIC_IP = cfg.publicAddress;
                          KAM_DID_IPS = lib.concatStringsSep "," cfg.didAddresses;
                          KAM_FREESWITCH_IPS = lib.concatStringsSep "," freeswitchAddresses;
                          KAM_RTPENGINE_IPS = lib.concatStringsSep "," (
                            lib.mapAttrsToList (_: node: "${node.address}=${toString node.weight}") cfg.mediaNodes
                          );
                          # Resolves to every edge node, including those still starting.
                          KAM_DMQ_NOTIFY = "sip:sip-edge-dmq.pbx.svc.cluster.local:${toString dmqPort}";
                          SIP_REALM = platform.sipRealm;
                          PUBLIC_ORIGIN = platform.publicOrigin;
                          PSTN_US_HOST = cfg.pstnUsHost;
                          PSTN_INTL_HOST = cfg.pstnIntlHost;
                        }
                        ++ lib.optional homer.enable {
                          name = "KAM_HEP_ADDRESS";
                          value = hepTarget;
                        };
                      securityContext = containerSecurity;
                      resources = {
                        # A saturated node shares CPU by request. A starting Kamailio opens about 30
                        # database connections, each within a 3 s timeout, and exits if one misses it;
                        # beside RTPEngine and FreeSWITCH, a small request starves it.
                        requests = {
                          cpu = "500m";
                          memory = "384Mi";
                        };
                        # Above Kamailio's 512 MiB shared memory plus its per-process memory.
                        limits.memory = "768Mi";
                      };
                      # Probes connect to the node address; the virtual address may live on the other node.
                      readinessProbe.tcpSocket.port = 5065;
                      startupProbe = {
                        tcpSocket.port = 5065;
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
                    spoolUploader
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
                    (spoolVolume edgeSpoolPath)
                  ];
                };
              };
            };
          }
        ]
        ++ lib.mapAttrsToList mediaDaemonSet cfg.mediaNodes
        ++ [
          {
            apiVersion = "v1";
            kind = "Service";
            metadata = {
              name = "sip-edge";
              namespace = "pbx";
            };
            spec = {
              clusterIP = "None";
              selector.app = "sip-edge";
              ports = map (port: {
                inherit (port) name protocol;
                port = port.containerPort;
                targetPort = port.name;
              }) ports;
            };
          }
          {
            apiVersion = "v1";
            kind = "Service";
            metadata = {
              name = "sip-edge-dmq";
              namespace = "pbx";
            };
            spec = {
              clusterIP = "None";
              # A starting node must find its peer before either is ready.
              publishNotReadyAddresses = true;
              selector.app = "sip-edge";
              ports = [
                {
                  name = "dmq";
                  protocol = "UDP";
                  port = dmqPort;
                  targetPort = "dmq";
                }
              ];
            };
          }
          {
            apiVersion = "apps/v1";
            kind = "Deployment";
            metadata = {
              name = "freeswitch";
              namespace = "pbx";
            };
            spec = {
              replicas = cfg.freeswitchReplicas;
              # Without a spare node, an instance stops before its replacement starts.
              strategy.type = "RollingUpdate";
              strategy.rollingUpdate =
                if freeswitchSpareNode then
                  {
                    maxSurge = 1;
                    maxUnavailable = 0;
                  }
                else
                  {
                    maxSurge = 0;
                    maxUnavailable = 1;
                  };
              # A replacement can wait for a node until an old instance finishes draining.
              progressDeadlineSeconds = freeswitchDrainSeconds + 600;
              # Gives Kamailio's probes time to find a new instance before an old one drains.
              minReadySeconds = 10;
              selector.matchLabels.app = "freeswitch";
              template = {
                metadata.labels.app = "freeswitch";
                # Pod traffic to the virtual address is masqueraded, which breaks Kamailio's
                # per-dialog source checks, so FreeSWITCH uses the address of whichever node runs it.
                spec = podSpec // {
                  terminationGracePeriodSeconds = freeswitchDrainSeconds;
                  affinity = {
                    nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [
                      freeswitchNodeTerm
                    ];
                    # Instances share the host network, so each needs a node of its own, including
                    # one whose old instance is still draining.
                    podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution = [
                      {
                        labelSelector.matchLabels.app = "freeswitch";
                        topologyKey = "kubernetes.io/hostname";
                      }
                    ];
                  };
                  containers = [
                    {
                      name = "freeswitch";
                      image = freeswitch.imageRef;
                      imagePullPolicy = "Never";
                      env =
                        lib.mapAttrsToList (lib.nameValuePair) (
                          {
                            SIP_REALM = platform.sipRealm;
                            FS_SIP_PORT = "5080";
                            FS_KAMAILIO_IP = virtualAddress;
                            FS_XML_CURL_URL = "http://telephony.pbx.svc.cluster.local/internal/freeswitch/xml";
                          }
                          // lib.optionalAttrs homer.enable { FS_HEP_ADDRESS = hepTarget; }
                        )
                        ++ [
                          {
                            name = "FS_SIP_IP";
                            valueFrom.fieldRef.fieldPath = "status.hostIP";
                          }
                          (trunkToken "FS_TRUNK_TOKEN")
                          (secretEnv "FS_XML_CURL_PASSWORD" "pbx-internal" "token")
                          (secretEnv "FS_EVENT_SOCKET_PASSWORD" "pbx-freeswitch" "eventSocketPassword")
                        ];
                      securityContext = containerSecurity;
                      resources = {
                        # About 3.7 cores and 2 GiB carry 1,000 sessions; see max-sessions in
                        # switch.conf.xml. The instances share the load, so each requests less.
                        requests = {
                          cpu = "2000m";
                          memory = "1Gi";
                        };
                        limits.memory = "4Gi";
                      };
                      # Probes skip $(VAR) expansion; the entrypoint already puts bash in the image.
                      readinessProbe.exec.command = [
                        pkgs.runtimeShell
                        "-c"
                        ''[[ $(fs_cli --password="$FS_EVENT_SOCKET_PASSWORD" --execute="sofia status") == *internal*RUNNING* ]]''
                      ];
                      # New calls go to other instances while this one finishes its calls.
                      lifecycle.preStop.exec.command = [ (lib.getExe freeswitch.drain) ];
                      volumeMounts = [
                        spoolMount
                      ]
                      ++ lib.mapAttrsToList (name: mountPath: {
                        name = "freeswitch-${name}";
                        inherit mountPath;
                      }) freeswitchMounts;
                    }
                  ];
                  volumes = [
                    (spoolVolume freeswitchSpoolPath)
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
            apiVersion = "apps/v1";
            kind = "DaemonSet";
            metadata = {
              name = "freeswitch-spool";
              namespace = "pbx";
            };
            # FreeSWITCH spools on whichever node runs it, so each such node drains its own spool,
            # including files left behind after FreeSWITCH moved away.
            spec = {
              selector.matchLabels.app = "freeswitch-spool";
              template = {
                metadata.labels.app = "freeswitch-spool";
                spec = {
                  inherit (podSpec) automountServiceAccountToken securityContext;
                  affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [
                    freeswitchNodeTerm
                  ];
                  containers = [ spoolUploader ];
                  volumes = [ (spoolVolume freeswitchSpoolPath) ];
                };
              };
            };
          }
        ];
      };
    };
  };
}
