{ inputs, lib, ... }:

let
  environments = {
    production = rec {
      bootstrapNode = "cluster-1";
      publicHostname = "cattle-not-pets.cse356.compas.cs.stonybrook.edu";
      garageNodes = [
        "cluster-1"
        "cluster-2"
        "cluster-3"
      ];
      # keep in sync with IPs set in openstack!
      nodes = {
        cluster-1 = {
          ip = "10.0.2.160";
          role = "server";
          tags = [ "cluster" ];
        };
        cluster-2 = {
          ip = "10.0.2.229";
          role = "server";
          tags = [ "cluster" ];
        };
        cluster-3 = {
          ip = "10.0.3.224";
          role = "server";
          tags = [ "cluster" ];
        };
        cluster-4 = {
          ip = "10.0.0.78";
          role = "agent";
          tags = [ "cluster" ];
        };
      };
      authorizedKeys = [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL15f9SCYfaJkL/lhPTB5ckvM149HV4UPH2tMpOit/bo aidan@waka"
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGvEj3dnG0JBsnkj88Q78cO/gitN5z8y+SXbJqe1/rao aidan@babel"
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINZNPBrq6mhWKWuz3M+417DeZ9LEbkQNrmCSa4bWUNFX isaac@jupiter"
      ];
      platform = {
        postgresInstances = 3;
        rabbitmqReplicas = 3;
        monitoring.enable = true;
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
          nodes = lib.genAttrs [ "cluster-1" "cluster-4" ] (node: nodes.${node}.ip);
          # The OpenStack port "vip-ingress" reserves this address; the floating IP
          # points at it, and every host port lists it as an allowed address pair.
          virtualAddress = "10.0.0.100";
          interface = "ens3";
          freeswitchNode = "cluster-4";
          # Flannel interface addresses of the edge and FreeSWITCH nodes.
          extraSourceAddresses = [
            "10.42.0.0"
            "10.42.3.0"
          ];
          publicAddress = "130.245.136.47";
          secretsFile = "/var/lib/pbx-platform/kamailio-secret.yaml";
        };
      };
      extraModules = [
        ({ name, ... }: {
          services.k3s.manifests."50-pbx-certificate" = lib.mkIf (name == bootstrapNode) {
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
        })
      ];
    };
  };

  mkHive =
    preloadImages:
    inputs.colmena.lib.makeHive (
      {
        meta = {
          nixpkgs = import inputs.nixpkgs { system = "x86_64-linux"; };
          allowApplyAll = false;
        };

        defaults = { modulesPath, name, ... }: {
          imports = [ "${modulesPath}/virtualisation/openstack-config.nix" ];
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
          system.stateVersion = "26.11";
        };
      }
      // lib.mergeAttrsList (
        map (
          environment:
          lib.mapAttrs (
            name: node:
            { nodes, ... }:
            let
              inherit (environment) bootstrapNode garageNodes;
              bootstrap = name == bootstrapNode;
              k3s = node.role != "plain";
            in
            {
              imports = (node.modules or [ ]) ++ lib.optionals k3s ([ ./platform ] ++ environment.extraModules);
              users.users.root.openssh.authorizedKeys.keys = environment.authorizedKeys;
              deployment = {
                tags = node.tags;
                keys = lib.mkIf (k3s && !bootstrap) {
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
              services = lib.optionalAttrs k3s {
                k3s = {
                  role = lib.mkDefault node.role;
                  nodeIP = node.ip;
                  clusterInit = bootstrap;
                  nodeName = name;
                  serverAddr =
                    if bootstrap then "" else "https://${nodes.${bootstrapNode}.config.services.k3s.nodeIP}:6443";
                  tokenFile = lib.mkIf (!bootstrap) "/var/lib/pbx-platform/k3s-token";
                };
                pbx.platform = environment.platform // {
                  inherit preloadImages garageNodes;
                  # Only Garage nodes have the extra volume; the mount blocks boot without it.
                  garageDisk = lib.mkIf (builtins.elem name garageNodes) "/dev/vdb";
                };
              };
            }
          ) environment.nodes
        ) (lib.attrValues environments)
      )
    );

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
