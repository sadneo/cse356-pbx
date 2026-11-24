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
  valkey = pkgs.callPackage ../../images/valkey { };
  # Fixed, so RTPEngine starts without cluster DNS. In the static band of k3s' default service
  # range, which dynamic allocation avoids.
  valkeyAddress = "10.43.0.56";
  replication = cfg.mediaReplication;
  # A DaemonSet has one argument list, so each edge picks its section of this file by node name.
  # Each edge writes its sessions to its own Valkey database and copies its peers' as they change.
  rtpengineSessions = lib.concatStrings (
    lib.mapAttrsToList (name: database: ''
      [${name}]
      redis = ${valkeyAddress}:6379/${toString database}
      subscribe-keyspace = ${
        lib.concatMapStringsSep ";" toString (
          builtins.attrValues (removeAttrs replication.databases [ name ])
        )
      }
    '') replication.databases
  );
  # Calls end within FreeSWITCH's 6-hour cap, when Kamailio's dialogs expire too. A copied session
  # whose delete was missed, such as during a Valkey outage, is dropped a minute after that.
  finalTimeout = toString (21600 + 60);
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
  freeswitchHost = cfg.freeswitchNode == nodeName;
  freeswitchAddress = cfg.nodes.${cfg.freeswitchNode};
  edgeAddresses = builtins.attrValues cfg.nodes;
  replicated = builtins.length edgeAddresses > 1;
  mediaReplicated = replicated && replication.enable;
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
    env = [ (secretEnv "INTERNAL_TOKEN" "pbx-internal" "token") ];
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
  port = name: containerPort: protocol: { inherit name containerPort protocol; };
  ports = [
    (port "sip-udp" 5060 "UDP")
    (port "sip-tcp" 5060 "TCP")
    (port "sips" 5061 "TCP")
    (port "wss" 8443 "TCP")
    (port "dmq" dmqPort "UDP")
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
      description = "Private IPv4 address of each Kubernetes node that runs Kamailio and RTPEngine, keyed by node name.";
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
    freeswitchNode = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Edge node that runs FreeSWITCH and its spool.";
    };
    extraSourceAddresses = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Additional host IPv4 source addresses allowed to reach PostgreSQL, including each SIP host's Flannel interface address.";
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
    mediaReplication = {
      enable = lib.mkEnableOption "copying each edge's RTPEngine media sessions to the other edges through Valkey, so calls keep their audio when the virtual address moves. Needs the pbx-rtpengine-valkey Secret";
      databases = lib.mkOption {
        type = lib.types.attrsOf (lib.types.ints.between 0 15);
        default = { };
        description = "Valkey database each edge node writes its media sessions to, keyed by node name. Pinned, so changing the edge set never moves a node's sessions into another node's database.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion =
          cfg.publicAddress != ""
          && cfg.nodes ? ${cfg.freeswitchNode}
          && (replicated -> cfg.virtualAddress != null && cfg.interface != "");
        message = "The SIP edge requires a public address and a FreeSWITCH edge node; replicated edge nodes also need a virtual address and its interface.";
      }
      {
        assertion = platform.tlsSecretName != null;
        message = "The SIP edge requires a TLS Secret for SIPS and WSS.";
      }
      {
        assertion =
          replication.enable
          ->
            replicated
            && builtins.attrNames replication.databases == builtins.attrNames cfg.nodes
            && lib.allUnique (builtins.attrValues replication.databases);
        message = "Media replication needs two or more edge nodes, each with its own Valkey database.";
      }
    ];

    systemd.tmpfiles.rules =
      lib.optional edge "d ${edgeSpoolPath} 0700 1000 1000 -"
      ++ lib.optional freeswitchHost "d ${freeswitchSpoolPath} 0700 1000 1000 -";

    # The standby binds the virtual address before keepalived assigns it.
    boot.kernel.sysctl."net.ipv4.ip_nonlocal_bind" = lib.mkIf edge 1;

    networking.firewall = {
      allowedUDPPorts = lib.optional edge 5060;
      allowedUDPPortRanges = lib.optional edge cfg.mediaPorts;
      allowedTCPPorts = lib.optionals edge [
        5060
        5061
        8443
      ];

      # Kamailio signals from the virtual address; RTPEngine reaches FreeSWITCH from node addresses.
      # Kamailio listens on 5070 for FreeSWITCH, which listens on 5080 with RTP on 16384-19999.
      extraCommands =
        lib.optionalString edge (
          allowFrom [ freeswitchAddress ] "5070"
          + allowFrom edgeAddresses (toString dmqPort)
          + lib.optionalString replicated (allowVrrpFrom keepalivedPeers)
        )
        + lib.optionalString freeswitchHost (
          allowFrom (edgeAddresses ++ [ virtualAddress ]) "5080" + allowFrom edgeAddresses "16384:19999"
        );
    };

    services.keepalived = lib.mkIf (edge && replicated) {
      enable = true;
      # The module's own rule is removed on every firewall reload, and iptables fails the whole
      # reload when no such rule exists yet. allowVrrpFrom opens the protocol to the peers instead.
      openFirewall = false;
      vrrpScripts.sip_edge = {
        # Kamailio's health listener and RTPEngine's CLI port. With media replication, RTPEngine's
        # CLI must answer: it does so only after RTPEngine has copied its peers' sessions from Valkey.
        # nc keeps its side open until the reply: RTPEngine may drop a reply to a client that has
        # already closed its side.
        script =
          if mediaReplicated then
            "${pkgs.writeShellScript "sip-edge-health" ''
              </dev/tcp/${cfg.nodes.${nodeName}}/5065 &&
                echo 'list numsessions' | ${pkgs.netcat}/bin/nc -w 1 127.0.0.1 9900 |
                ${pkgs.gnugrep}/bin/grep -q '^Current sessions'
            ''}"
          else
            "${pkgs.writeShellScript "sip-edge-health" "</dev/tcp/${cfg.nodes.${nodeName}}/5065 && </dev/tcp/127.0.0.1/9900"}";
        user = "nobody";
        fall = 2;
        rise = 2;
        # With media replication, failed containers on a live node move the address within about
        # 1 s: two failed checks 0.5 s apart, each cut off after 1 s. A node that dies or loses its
        # network stops advertising instead, and its peer takes over after three missed 1 s
        # advertisements plus a skew of about 0.6 s.
        timeout = lib.mkIf mediaReplicated 1;
        # Overrides the module's whole-second interval.
        extraConfig = lib.mkIf mediaReplicated "interval 0.5";
      };
      vrrpInstances.sip_edge = {
        inherit (cfg) interface;
        # No node takes the address back after recovering, which would interrupt calls again.
        state = "BACKUP";
        noPreempt = true;
        virtualRouterId = 56;
        priority = 100;
        unicastSrcIp = cfg.nodes.${nodeName};
        unicastPeers = keepalivedPeers;
        virtualIps = [ { addr = "${virtualAddress}/32"; } ];
        trackScripts = [ "sip_edge" ];
        extraConfig = lib.mkIf mediaReplicated "advert_int 1";
      };
    };

    services.k3s = {
      images =
        lib.optionals edge [
          cfg.image
          media
        ]
        ++ lib.optional freeswitchHost freeswitch
        ++ lib.optional (mediaReplicated && !edge) valkey;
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
                metadata = {
                  labels.app = "sip-edge";
                }
                # Restarts the edges when their Valkey settings change.
                // lib.optionalAttrs mediaReplicated {
                  annotations."pbx/rtpengine-sessions" = builtins.hashString "sha256" rtpengineSessions;
                };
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
                      name = "rtpengine";
                      image = media.imageRef;
                      imagePullPolicy = "Never";
                      env = [
                        {
                          name = "HOST_IP";
                          valueFrom.fieldRef.fieldPath = "status.hostIP";
                        }
                        {
                          name = "NODE_NAME";
                          valueFrom.fieldRef.fieldPath = "spec.nodeName";
                        }
                      ]
                      ++ lib.optional mediaReplicated (
                        secretEnv "RTPENGINE_REDIS_AUTH_PW" "pbx-rtpengine-valkey" "password"
                      );
                      # Kamailio's offers pick "pub" for phones and "priv" for FreeSWITCH.
                      args =
                        media.defaultArgs
                        ++ [
                          "--interface=pub/${virtualAddress}!${cfg.publicAddress}"
                          "--interface=priv/$(HOST_IP)"
                          "--port-min=${toString cfg.mediaPorts.from}"
                          "--port-max=${toString cfg.mediaPorts.to}"
                        ]
                        ++ lib.optionals mediaReplicated [
                          "--config-file=/etc/rtpengine/rtpengine.conf"
                          "--config-section=$(NODE_NAME)"
                          # Media arriving at a copied session means the virtual address moved here.
                          "--active-switchover"
                          # Without Valkey at startup RTPEngine exits, rather than serving with no
                          # copies of its peers' calls; keepalived keeps the address away meanwhile.
                          # Once running it carries on without Valkey. Valkey commands share one lock
                          # with call setup, so an unreachable Valkey costs at most 1.5 s once, then is
                          # skipped for 10 s. Calls set up while it is skipped are never copied.
                          "--redis-connect-timeout=1000"
                          "--redis-cmd-timeout=500"
                          "--redis-allowed-errors=0"
                          "--redis-disable-time=10"
                          # The keyspace subscription is otherwise silent, so a lost Valkey would leave
                          # it hung; keepalives notice within about 8 s and RTPEngine resubscribes.
                          "--redis-tcp-keepalive-time=5"
                          "--final-timeout=${finalTimeout}"
                          "--redis-expires=${finalTimeout}"
                        ];
                      readinessProbe.exec.command = media.readinessCommand;
                      securityContext = containerSecurity;
                      volumeMounts = lib.optional mediaReplicated {
                        name = "rtpengine";
                        mountPath = "/etc/rtpengine";
                        readOnly = true;
                      };
                      resources = {
                        requests = {
                          # Media relaying uses 0.75-1.4 cores per busy edge.
                          cpu = "1000m";
                          # Transcoded calls hold several MiB of codec state each.
                          memory = "256Mi";
                        };
                        limits.memory = "1Gi";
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
                          KAM_DID_IP = cfg.didAddress;
                          KAM_FREESWITCH_IP = freeswitchAddress;
                          # Resolves to every edge node, including those still starting.
                          KAM_DMQ_NOTIFY = "sip:sip-edge-dmq.pbx.svc.cluster.local:${toString dmqPort}";
                          SIP_REALM = platform.sipRealm;
                          PUBLIC_ORIGIN = platform.publicOrigin;
                          PSTN_US_HOST = cfg.pstnUsHost;
                          PSTN_INTL_HOST = cfg.pstnIntlHost;
                        };
                      securityContext = containerSecurity;
                      resources = {
                        requests = {
                          cpu = "50m";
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
                  ]
                  ++ lib.optional mediaReplicated {
                    name = "rtpengine";
                    configMap.name = "rtpengine-sessions";
                  };
                };
              };
            };
          }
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
              replicas = 1;
              # The replacement needs the same host ports and spool as the old process.
              strategy.type = "Recreate";
              selector.matchLabels.app = "freeswitch";
              template = {
                metadata.labels.app = "freeswitch";
                # Pod traffic to the virtual address is masqueraded, which breaks Kamailio's
                # per-dialog source checks, so FreeSWITCH uses its node's fixed address.
                spec = podSpec // {
                  nodeSelector."kubernetes.io/hostname" = cfg.freeswitchNode;
                  containers = [
                    {
                      name = "freeswitch";
                      image = freeswitch.imageRef;
                      imagePullPolicy = "Never";
                      env =
                        lib.mapAttrsToList (lib.nameValuePair) {
                          SIP_REALM = platform.sipRealm;
                          FS_SIP_IP = freeswitchAddress;
                          FS_SIP_PORT = "5080";
                          FS_KAMAILIO_IP = virtualAddress;
                          FS_XML_CURL_URL = "http://telephony.pbx.svc.cluster.local/internal/freeswitch/xml";
                        }
                        ++ [
                          (trunkToken "FS_TRUNK_TOKEN")
                          (secretEnv "FS_XML_CURL_PASSWORD" "pbx-internal" "token")
                          (secretEnv "FS_EVENT_SOCKET_PASSWORD" "pbx-freeswitch" "eventSocketPassword")
                        ];
                      securityContext = containerSecurity;
                      resources = {
                        requests = {
                          cpu = "500m";
                          memory = "512Mi";
                        };
                        limits.memory = "2Gi";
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
                    spoolUploader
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
        ]
        # Each edge's RTPEngine writes its sessions here and copies its peers' as they change, so
        # the edge that takes the virtual address already holds every call's media session.
        ++ lib.optionals mediaReplicated [
          {
            apiVersion = "v1";
            kind = "ConfigMap";
            metadata = {
              name = "rtpengine-sessions";
              namespace = "pbx";
            };
            data."rtpengine.conf" = rtpengineSessions;
          }
          {
            apiVersion = "apps/v1";
            kind = "Deployment";
            metadata = {
              name = "rtpengine-valkey";
              namespace = "pbx";
            };
            spec = {
              replicas = 1;
              # Two instances behind the Service would split the sessions between them.
              strategy.type = "Recreate";
              selector.matchLabels.app = "rtpengine-valkey";
              template = {
                metadata.labels.app = "rtpengine-valkey";
                spec = {
                  automountServiceAccountToken = false;
                  inherit (podSpec) securityContext;
                  # Losing an edge node must not also lose the sessions it replicated.
                  affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms = [
                    {
                      matchExpressions = [
                        {
                          key = "kubernetes.io/hostname";
                          operator = "NotIn";
                          values = builtins.attrNames cfg.nodes;
                        }
                      ];
                    }
                  ];
                  containers = [
                    {
                      name = "valkey";
                      image = valkey.imageRef;
                      imagePullPolicy = "Never";
                      env = [ (secretEnv "VALKEY_PASSWORD" "pbx-rtpengine-valkey" "password") ];
                      args = valkey.defaultArgs ++ [
                        "--requirepass"
                        "$(VALKEY_PASSWORD)"
                      ];
                      ports = [ (port "valkey" 6379 "TCP") ];
                      readinessProbe.tcpSocket.port = 6379;
                      securityContext = containerSecurity;
                      resources = {
                        requests = {
                          cpu = "100m";
                          memory = "64Mi";
                        };
                        # Above the image's 192 MB maxmemory plus Valkey's own overhead.
                        limits.memory = "256Mi";
                      };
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
              name = "rtpengine-valkey";
              namespace = "pbx";
            };
            spec = {
              clusterIP = valkeyAddress;
              selector.app = "rtpengine-valkey";
              ports = [
                {
                  name = "valkey";
                  protocol = "TCP";
                  port = 6379;
                  targetPort = "valkey";
                }
              ];
            };
          }
          {
            apiVersion = "networking.k8s.io/v1";
            kind = "NetworkPolicy";
            metadata = {
              name = "rtpengine-valkey-ingress";
              namespace = "pbx";
            };
            # Only the edges' RTPEngines; the namespace-wide internal-ingress policy skips this pod.
            spec = {
              podSelector.matchLabels.app = "rtpengine-valkey";
              policyTypes = [ "Ingress" ];
              ingress = [
                {
                  from = map (address: { ipBlock.cidr = "${address}/32"; }) (
                    edgeAddresses ++ cfg.extraSourceAddresses
                  );
                  ports = [
                    {
                      protocol = "TCP";
                      port = 6379;
                    }
                  ];
                }
              ];
            };
          }
        ];
      };
    };
  };
}
