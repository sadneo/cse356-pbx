{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.pbx.platform;
  release = lib.importJSON ../../release.json;
  catalog = lib.importJSON ../../../services/catalog.json;
  coordinator = config.services.k3s.role == "server" && config.services.k3s.serverAddr == "";
  publicHost = builtins.head (builtins.match "https?://([^/:]+)(:[0-9]+)?" cfg.publicOrigin);
in
{
  imports = [
    ./garage-disk.nix
    ./k3s.nix
    ./sip-edge.nix
  ];

  options.services.pbx.platform = {
    deploy = lib.mkOption {
      type = lib.types.bool;
      default = coordinator;
      description = "Install shared PBX manifests on this node.";
    };

    images = lib.mapAttrs (lib.const (
      service: lib.mkPackageOption pkgs "${service.package}-image" { }
    )) catalog;

    preloadImages = lib.mkOption {
      type = lib.types.bool;
      default = release.revision == null;
      description = "Preload locally built application images; used by offline tests and before the first registry release.";
    };

    imageRefs = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default =
        if cfg.preloadImages then
          lib.mapAttrs (lib.const (image: image.imageRef)) cfg.images
        else
          release.images;
      description = "Application image references, pinned to registry digests for promoted releases.";
    };

    postgresInstances = lib.mkOption {
      type = lib.types.enum [
        1
        3
      ];
      default = 1;
      description = "PostgreSQL instances; use three on the three-node cluster.";
    };

    rabbitmqReplicas = lib.mkOption {
      type = lib.types.enum [
        1
        3
      ];
      default = 1;
      description = "RabbitMQ members; use three for quorum queue availability.";
    };

    garageNodes = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [
        (
          if config.services.k3s.nodeName == null then
            config.networking.hostName
          else
            config.services.k3s.nodeName
        )
      ];
      defaultText = lib.literalExpression "[ <this node's k3s name> ]";
      description = "k3s node names that each run one Garage replica, in StatefulSet ordinal order; the length is the replication factor (1 or 3).";
    };

    storageClass = lib.mkOption {
      type = lib.types.str;
      default = "local-path";
      description = "Persistent storage class for PostgreSQL and RabbitMQ.";
    };

    secretsFile = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/pbx-platform/secrets.yaml";
      description = "Runtime Kubernetes Secret manifest, supplied outside the Nix store (for example by sops-nix).";
    };

    publicOrigin = lib.mkOption {
      type = lib.types.str;
      default = "https://pbx.local";
      description = "Exact public website origin, used for cookies and CSRF checks.";
    };

    sipRealm = lib.mkOption {
      type = lib.types.str;
      default = "pbx.local";
      description = "Immutable shared SIP realm; set before creating extensions.";
    };

    sipWebSocketUrl = lib.mkOption {
      type = lib.types.str;
      default = "wss://pbx.local:8443";
      description = "Browser-facing Kamailio WSS URL.";
    };

    blockedCardFingerprints = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [
        "mLG0z95Rrl4XMkFf"
        "tb2AAbguTLFttdzt"
        "9AvWAJLWWbhKHtob"
        "9MCYu9kN3VP1eDw5"
        "bEPZt2pGW0yL1J93"
        "vsrvZhuLrqk9l57w"
        "K8GYy5EO-eGinll2"
        "01vA5RnMR4HUQZsm"
        "eH_zR--CdJQQinD8"
        "XHuxVI8Lj13nTcNW"
        "eB_HXqSpARa8--_C"
        "-KjGDJkWZgnMZkTl"
        "_3aZbJt4mOhgcAgk"
        "aAxHmPQ9XgekN_Q3"
        "hD_VRbLXhu679Qh4"
        "yggPIAgbU5Usk03c"
        "FaGB5BPonQUPYSY1"
        "zkzwv0_V9YmsNCM5"
        "4vvguJvQCZB5OK2Y"
        "0BHf9A52HYCX1mhc"
        "Qr4REwyPlVcO7dzu"
        "OAluGbZDnNFHHaj1"
        "MWgqfCAsgVcI02rB"
        "IUc_TnDpxPdeA0-P"
        "aC_be5waIt3_TFxF"
        "5RThwZlrh0CtbZcW"
        "g0aOwzLu0kP67LJ2"
        "8Hm1OO0-os1wANL6"
      ];
      description = "Payment gateway card fingerprints Billing rejects when saving a card: every Stripe test card the course gateway accepts for this account's keys.";
    };

    didwwTrunkId = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "Existing DIDWW inbound trunk ID; number purchases remain disabled until configured.";
    };

    didwwUrl = lib.mkOption {
      type = lib.types.str;
      default = "https://didww.cse356.compas.cs.stonybrook.edu/v3";
      description = "DIDWW API v3 base URL of the course DID provider; the api-key is in the pbx-didww Secret.";
    };

    tlsSecretName = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "TLS Secret in the pbx namespace; null uses Traefik's default certificate.";
    };

    stripeApiUrl = lib.mkOption {
      type = lib.types.str;
      default = "https://stripe.cse356.compas.cs.stonybrook.edu";
      description = "Course gateway API origin; credentials are supplied in a runtime Secret.";
    };
    stripeJsUrl = lib.mkOption {
      type = lib.types.str;
      default = "https://stripe.cse356.compas.cs.stonybrook.edu/v3/";
      description = "Browser Stripe.js URL served by the course gateway.";
    };
    stripePublicKey = lib.mkOption {
      type = lib.types.str;
      default = "pk_test_b90c7f81fd90bdee65bc2c296331cc3ec7a2e5af0e635bc6";
      description = "Publishable course gateway key.";
    };
  };

  config = {
    assertions = [
      {
        assertion = builtins.attrNames cfg.imageRefs == builtins.attrNames cfg.images;
        message = "PBX image references must match the service catalog.";
      }
      {
        assertion =
          cfg.preloadImages
          || lib.all (ref: builtins.match "ghcr[.]io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}" ref != null) (
            lib.attrValues cfg.imageRefs
          );
        message = "Registry-backed PBX images must use GHCR SHA-256 digest references.";
      }
      {
        assertion = cfg.preloadImages || release.system == pkgs.stdenv.hostPlatform.system;
        message = "The promoted PBX release must support this node's architecture.";
      }
      {
        assertion = builtins.elem (builtins.length cfg.garageNodes) [
          1
          3
        ];
        message = "Garage needs one or three nodes.";
      }
    ];

    networking.firewall = {
      allowedTCPPorts = [
        80
        443
      ];
    };

    services.k3s = {
      clusterInit = lib.mkDefault coordinator;
      images = lib.optionals cfg.preloadImages (lib.attrValues cfg.images);
      autoDeployCharts = lib.mkIf cfg.deploy {
        cloudnative-pg = {
          package = pkgs.fetchurl {
            url = "https://github.com/cloudnative-pg/charts/releases/download/cloudnative-pg-v0.29.1/cloudnative-pg-0.29.1.tgz";
            hash = "sha256-tT05kf6EvPOHZ+dwLK54ZmJlQnoSeib/8WirQgfSsd8=";
          };
          targetNamespace = "cnpg-system";
          createNamespace = true;
        };
      };
      manifests = lib.mkIf cfg.deploy {
        "00-pbx-namespace".content = {
          apiVersion = "v1";
          kind = "Namespace";
          metadata.name = "pbx";
        };
        "01-pbx-secrets".source = cfg.secretsFile;
        "05-cert-manager".source = pkgs.fetchurl {
          url = "https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml";
          hash = "sha256-wEpRKVrdorGndRRnUflz54cZB3jH81GAhh2WeIduXHQ=";
        };
        "10-rabbitmq-operator".source = pkgs.fetchurl {
          url = "https://github.com/rabbitmq/cluster-operator/releases/download/v2.23.2/cluster-operator.yml";
          hash = "sha256-WLdL1RV2cSPDujvN0BAW6AhWXJP9pQHrTwVnm/Tcdz8=";
        };
        "20-pbx-infrastructure".content = import ./infrastructure.nix {
          inherit lib;
          inherit (cfg) postgresInstances rabbitmqReplicas storageClass;
          sipEdgeEnabled = cfg.sipEdge.enable;
          sipEdgeAddresses = [ cfg.sipEdge.privateAddress ] ++ cfg.sipEdge.extraSourceAddresses;
        };
        "25-pbx-garage".content = import ./garage.nix {
          nodes = cfg.garageNodes;
          callsMediaImage = cfg.imageRefs.calls-media;
        };
        "30-pbx-config".content = {
          apiVersion = "v1";
          kind = "ConfigMap";
          metadata = {
            name = "pbx-config";
            namespace = "pbx";
          };
          data = {
            PUBLIC_ORIGIN = cfg.publicOrigin;
            SIP_REALM = cfg.sipRealm;
            SIP_WS_URL = cfg.sipWebSocketUrl;
            STRIPE_API_URL = cfg.stripeApiUrl;
            STRIPE_JS_URL = cfg.stripeJsUrl;
            STRIPE_PUBLIC_KEY = cfg.stripePublicKey;
            DIDWW_URL = cfg.didwwUrl;
            DIDWW_TRUNK_ID = cfg.didwwTrunkId;
            BLOCKED_CARD_FINGERPRINTS = lib.concatStringsSep "," cfg.blockedCardFingerprints;
            BILLING_URL = "http://billing.pbx.svc.cluster.local";
            IDENTITY_URL = "http://identity.pbx.svc.cluster.local";
            PROVISIONING_URL = "http://provisioning.pbx.svc.cluster.local";
            CALLS_MEDIA_URL = "http://calls-media.pbx.svc.cluster.local";
            TELEPHONY_URL = "http://telephony.pbx.svc.cluster.local";
            AMQP_HOST = "rabbitmq.pbx.svc.cluster.local";
          };
        };
        "40-pbx-services".content = import ./services.nix {
          inherit lib publicHost;
          inherit (cfg) imageRefs tlsSecretName;
          sipEdgeEnabled = cfg.sipEdge.enable;
        };
      };
    };
  };
}
