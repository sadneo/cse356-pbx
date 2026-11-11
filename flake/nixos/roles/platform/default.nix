{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.pbx.platform;
  coordinator = config.services.k3s.role == "server" && config.services.k3s.serverAddr == "";
in
{
  options.services.pbx.platform = {
    deploy = lib.mkOption {
      type = lib.types.bool;
      default = coordinator;
      description = "Install shared PBX manifests on this node. Joining nodes only need the images.";
    };
    images = {
      identity = lib.mkPackageOption pkgs "identity-image" { };
      pbx = lib.mkPackageOption pkgs "configuration-image" { };
      telephony = lib.mkPackageOption pkgs "telephony-image" { };
      calls-media = lib.mkPackageOption pkgs "calls-media-image" { };
      billing = lib.mkPackageOption pkgs "billing-image" { };
      provisioning = lib.mkPackageOption pkgs "provisioning-image" { };
      web = lib.mkPackageOption pkgs "web-image" { };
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
  };

  config = {
    boot.kernel.sysctl."net.ipv4.ip_forward" = 1;
    networking.firewall = {
      allowedTCPPorts = [
        80
        443
      ];
      trustedInterfaces = [
        "cni0"
        "flannel.1"
      ];
      checkReversePath = "loose";
    };

    # Joining nodes use the standard services.k3s role/serverAddr/tokenFile options.
    # Private-interface firewall rules belong in each host's configuration.
    services.k3s = {
      enable = true;
      clusterInit = lib.mkDefault coordinator;
      extraFlags = lib.optional (config.services.k3s.role == "server") "--secrets-encryption";
      images = lib.attrValues cfg.images;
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
        "10-rabbitmq-operator".source = pkgs.fetchurl {
          url = "https://github.com/rabbitmq/cluster-operator/releases/download/v2.23.2/cluster-operator.yml";
          hash = "sha256-WLdL1RV2cSPDujvN0BAW6AhWXJP9pQHrTwVnm/Tcdz8=";
        };
        "20-pbx-infrastructure".content = import ../../../../k3s/infrastructure.nix {
          inherit lib;
          inherit (cfg) postgresInstances rabbitmqReplicas storageClass;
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
            DIDWW_URL = cfg.didwwUrl;
            IDENTITY_URL = "http://identity.pbx.svc.cluster.local";
            AMQP_HOST = "rabbitmq.pbx.svc.cluster.local";
          };
        };
        "40-pbx-services".content = import ../../../../k3s/services.nix {
          inherit (cfg) images tlsSecretName;
        };
      };
    };
  };
}
