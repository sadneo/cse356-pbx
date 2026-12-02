{ inputs, lib, ... }:

let
  publicHostname = "cattle-not-pets.cse356.compas.cs.stonybrook.edu";
  # Floating IPs of the node ports; keep in sync with OpenStack.
  mediaPublicAddresses = {
    cluster-1 = "130.245.136.193";
    cluster-2 = "130.245.168.209";
    cluster-3 = "130.245.168.238";
    cluster-4 = "130.245.168.215";
    cluster-5 = "130.245.168.233";
    cluster-6 = "130.245.168.218";
    cluster-7 = "130.245.170.33";
  };
  mkHive =
    preloadImages:
    inputs.colmena.lib.makeHive {
      meta = {
        nixpkgs = import inputs.nixpkgs { system = "x86_64-linux"; };
        allowApplyAll = false;
      };

      defaults =
        {
          lib,
          modulesPath,
          name,
          nodes,
          ...
        }:
        let
          bootstrapNode = "cluster-1";
          bootstrap = name == bootstrapNode;
          garageNodes = [
            "cluster-1"
            "cluster-2"
            "cluster-3"
          ];
        in
        {
          imports = [
            "${modulesPath}/virtualisation/openstack-config.nix"
            ./platform
          ];

          # colmena deployment options
          deployment = {
            tags = [ "cluster" ];
            keys = lib.mkIf (!bootstrap) {
              # grab the k3s token from the bootstrap node so that the other nodes can join the cluster
              k3s-token = {
                keyCommand = [
                  "ssh"
                  bootstrapNode
                  "cat /var/lib/rancher/k3s/server/token"
                ];
                destDir = "/var/lib/pbx-platform";
                permissions = "0600";
              };
            };
          };

          nixpkgs = {
            hostPlatform.system = "x86_64-linux";
            overlays = [ inputs.self.overlays.default ];
          };

          networking.hostName = name;

          # Keep slow-disk warnings from adding persistent I/O alongside etcd.
          services.journald.settings.Journal = {
            Storage = "volatile";
            RuntimeMaxUse = "64M";
          };

          services.openssh = {
            enable = true;
            openFirewall = true;
            settings.PasswordAuthentication = false;
          };

          users.users.root.openssh.authorizedKeys.keys = [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL15f9SCYfaJkL/lhPTB5ckvM149HV4UPH2tMpOit/bo aidan@waka"
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGvEj3dnG0JBsnkj88Q78cO/gitN5z8y+SXbJqe1/rao aidan@babel"
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINZNPBrq6mhWKWuz3M+417DeZ9LEbkQNrmCSa4bWUNFX isaac@jupiter"
          ];

          services.k3s = {
            role = lib.mkDefault "server";
            clusterInit = bootstrap;
            nodeName = name;
            serverAddr =
              if bootstrap then "" else "https://${nodes.${bootstrapNode}.config.services.k3s.nodeIP}:6443";
            tokenFile = lib.mkIf (!bootstrap) "/var/lib/pbx-platform/k3s-token";
            manifests."50-pbx-certificate" = lib.mkIf bootstrap {
              content = [
                {
                  apiVersion = "cert-manager.io/v1";
                  kind = "Issuer";
                  metadata = {
                    name = "letsencrypt";
                    namespace = "pbx";
                  };
                  spec.acme = {
                    server = "https://acme-v02.api.letsencrypt.org/directory";
                    privateKeySecretRef.name = "letsencrypt-account";
                    solvers = [ { http01.ingress.ingressClassName = "traefik"; } ];
                  };
                }
                {
                  apiVersion = "cert-manager.io/v1";
                  kind = "Certificate";
                  metadata = {
                    name = "pbx-tls";
                    namespace = "pbx";
                  };
                  spec = {
                    secretName = "pbx-tls";
                    dnsNames = [ publicHostname ];
                    issuerRef = {
                      name = "letsencrypt";
                      kind = "Issuer";
                    };
                  };
                }
              ];
            };
          };

          services.pbx.platform = {
            inherit preloadImages;
            postgresInstances = 3;
            rabbitmqReplicas = 3;
            inherit garageNodes;
            monitoring.enable = true;
            homer.enable = true;
            # Only Garage nodes have the extra volume; the mount blocks boot without it.
            garageDisk = lib.mkIf (builtins.elem name garageNodes) "/dev/vdb";
            cinderCsiSecretsFile = "/var/lib/pbx-platform/cinder-csi-secret.yaml";
            postgresStorageClass = "csi-cinder-sc-delete";
            rabbitmqStorageClass = "csi-cinder-sc-delete";
            publicOrigin = "https://${publicHostname}";
            sipRealm = publicHostname;
            sipWebSocketUrl = "wss://${publicHostname}:8443";
            tlsSecretName = "pbx-tls";
            didwwTrunkId = "8f5a7bf5-4135-4b2d-9d0e-9622fc73985b";
            sipEdge = {
              enable = true;
              nodes = lib.genAttrs [ "cluster-1" "cluster-4" ] (node: nodes.${node}.config.services.k3s.nodeIP);
              # The OpenStack port "vip-ingress" reserves this address; the floating IP
              # points at it, and every host port lists it as an allowed address pair.
              virtualAddress = "10.0.0.100";
              interface = "ens3";
              # cluster-1 holds the virtual address while healthy, so its CPU goes to Kamailio and
              # media. The fourth node lets a rollout start a replacement while an instance drains.
              freeswitchNodes = lib.genAttrs [
                "cluster-2"
                "cluster-3"
                "cluster-4"
                "cluster-5"
                "cluster-6"
                "cluster-7"
              ] (node: nodes.${node}.config.services.k3s.nodeIP);
              freeswitchReplicas = 3;
              # Every node relays media. Each public address is an OpenStack floating IP on the
              # node's port, which also carries the "tele" security group.
              # 16-vCPU nodes take twice the media of the 8-vCPU ones.
              mediaNodes = lib.mapAttrs (name: node: {
                address = node.config.services.k3s.nodeIP;
                publicAddress = mediaPublicAddresses.${name};
                weight =
                  if
                    builtins.elem name [
                      "cluster-5"
                      "cluster-6"
                      "cluster-7"
                    ]
                  then
                    2
                  else
                    1;
              }) nodes;
              preferredNode = "cluster-1";
              # Host-network processes reach pods on other nodes from the node's Flannel address,
              # which k3s assigns from the cluster's pod network as nodes join.
              extraSourceAddresses = [ "10.42.0.0/16" ];
              publicAddress = "130.245.136.47";
              secretsFile = "/var/lib/pbx-platform/kamailio-secret.yaml";
            };
          };

          system.stateVersion = "26.11";
        };

      # keep in sync with IPs set in openstack!
      cluster-1.services.k3s.nodeIP = "10.0.2.160";
      cluster-2.services.k3s.nodeIP = "10.0.2.229";
      cluster-3.services.k3s.nodeIP = "10.0.3.224";
      cluster-4.services.k3s = {
        role = "agent";
        nodeIP = "10.0.0.78";
      };
      cluster-5.services.k3s = {
        role = "agent";
        nodeIP = "10.0.1.120";
      };
      cluster-6.services.k3s = {
        role = "agent";
        nodeIP = "10.0.2.41";
      };
      cluster-7.services.k3s = {
        role = "agent";
        nodeIP = "10.0.2.168";
      };
    };

in
{
  perSystem = { pkgs, ... }: {
    checks = lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
      source-cluster =
        let
          paths = builtins.mapAttrs (_: node: node.config.system.build.toplevel.drvPath) (mkHive true).nodes;
        in
        builtins.deepSeq paths (pkgs.runCommand "pbx-source-cluster-check" { } "touch $out");
    };
  };

  flake = {
    colmenaHive = mkHive false;
    nixosModules.default = ./platform;
    nixosConfigurations = inputs.self.colmenaHive.nodes;
  };
}
