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
in
{
  imports = [
    ./cinder-csi.nix
    ./garage-disk.nix
    ./garage.nix
    ./helm-charts.nix
    ./homer.nix
    ./infrastructure.nix
    ./k3s.nix
    ./monitoring.nix
    ./node-local-dns.nix
    ./postgres-backup.nix
    ./services.nix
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

    replicas = lib.mkOption {
      type = lib.types.attrsOf lib.types.ints.positive;
      default.telephony = 2;
      description = "Replica count per application Deployment (default 1). Telephony serves call setup for Kamailio and FreeSWITCH, so it keeps one replica up during rollouts. Each replica adds up to five PostgreSQL connections against max_connections = 200.";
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

    postgresStorageClass = lib.mkOption {
      type = lib.types.str;
      default = "local-path";
      description = "Storage class for new PostgreSQL volumes; existing instances keep theirs until CloudNativePG recreates them.";
    };

    rabbitmqStorageClass = lib.mkOption {
      type = lib.types.str;
      default = "local-path";
      description = "Storage class for RabbitMQ volumes; the StatefulSet cannot change it in place.";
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

  # Manifests given as content are written as JSON, which k3s reads as YAML. nixpkgs renders them
  # with remarshal, whose line folding can split an escaped backslash from the next character and
  # change long strings such as embedded dashboard JSON.
  options.services.k3s.manifests = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule (
        { name, config, ... }: {
          config.source = lib.mkIf (config.content != null) (
            lib.mkForce (
              pkgs.writeText "${name}-manifest.json" (
                builtins.toJSON (
                  if builtins.isList config.content then
                    {
                      apiVersion = "v1";
                      kind = "List";
                      items = config.content;
                    }
                  else
                    config.content
                )
              )
            )
          );
        }
      )
    );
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
      # HTTP/3
      allowedUDPPorts = [ 443 ];
    };

    services.pbx.platform.helmCharts.cloudnative-pg = {
      package = (pkgs.callPackages ../../packages/charts { }).cloudnative-pg;
      targetNamespace = "cnpg-system";
      createNamespace = true;
    };

    services.k3s = {
      clusterInit = lib.mkDefault coordinator;
      images = lib.optionals cfg.preloadImages (lib.attrValues cfg.images);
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
        # Declares RabbitMQ policies and queues as Kubernetes resources (infrastructure.nix).
        "11-rabbitmq-topology-operator".source = pkgs.fetchurl {
          url = "https://github.com/rabbitmq/messaging-topology-operator/releases/download/v1.20.6/messaging-topology-operator-with-certmanager.yaml";
          hash = "sha256-HFjeT4OP5JoVbNZ7PG8A7LJ4Lu9Pb6nPlfZk/Bn0Fk8=";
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
            BILLING_URL = "http://billing.pbx.svc.cluster.local";
            PBX_URL = "http://pbx.pbx.svc.cluster.local";
            IDENTITY_URL = "http://identity.pbx.svc.cluster.local";
            PROVISIONING_URL = "http://provisioning.pbx.svc.cluster.local";
            CALLS_MEDIA_URL = "http://calls-media.pbx.svc.cluster.local";
            TELEPHONY_URL = "http://telephony.pbx.svc.cluster.local";
            AMQP_HOST = "rabbitmq.pbx.svc.cluster.local";
          };
        };
      };
    };
  };
}
