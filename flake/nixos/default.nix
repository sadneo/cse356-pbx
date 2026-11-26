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
      # Floating IPs of the node ports; keep in sync with OpenStack.
      mediaPublicAddresses = {
        cluster-1 = "130.245.136.193";
        cluster-2 = "130.245.168.209";
        cluster-3 = "130.245.168.238";
        cluster-4 = "130.245.168.215";
        cluster-5 = "130.245.168.233";
      };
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
        cluster-5 = {
          ip = "10.0.1.120";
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
        homer.enable = true;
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
          # FreeSWITCH may run on any node.
          freeswitchNodes = lib.mapAttrs (_: node: node.ip) nodes;
          # Every node relays media. Each public address is an OpenStack floating IP on the
          # node's port, which also carries the "tele" security group.
          mediaNodes = lib.mapAttrs (name: node: {
            address = node.ip;
            publicAddress = mediaPublicAddresses.${name};
          }) nodes;
          preferredNode = "cluster-1";
          # Host-network processes reach pods on other nodes from the node's Flannel address,
          # which k3s assigns from the cluster's pod network as nodes join.
          extraSourceAddresses = [ "10.42.0.0/16" ];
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
    staging = rec {
      bootstrapNode = "staging-1";
      publicHostname = "pbx-staging.test";
      garageNodes = [
        "staging-1"
        "staging-2"
        "staging-3"
      ];
      nodes = lib.mapAttrs (_: node: node // { targetHost = node.ip; }) {
        staging-1 = {
          ip = "10.0.3.119";
          role = "server";
          tags = [
            "staging"
            "staging-cluster"
          ];
        };
        staging-2 = {
          ip = "10.0.1.10";
          role = "server";
          tags = [
            "staging"
            "staging-cluster"
          ];
        };
        staging-3 = {
          ip = "10.0.0.200";
          role = "server";
          tags = [
            "staging"
            "staging-cluster"
          ];
        };
        staging-4 = {
          ip = "10.0.3.204";
          role = "agent";
          tags = [
            "staging"
            "staging-cluster"
          ];
        };
        staging-5 = {
          ip = "10.0.3.64";
          role = "agent";
          tags = [
            "staging"
            "staging-cluster"
          ];
        };
        staging-load = {
          ip = "10.0.3.79";
          role = "plain";
          tags = [ "staging" ];
          modules = [ ../staging/load.nix ];
        };
        staging-build = {
          ip = "10.0.0.33";
          role = "plain";
          tags = [ "staging" ];
          modules = [
            ../staging/build.nix
            { pbx.staging.slotHost = true; }
          ];
        };
        staging-build2 = {
          ip = "10.0.2.102";
          role = "plain";
          tags = [ "staging" ];
          modules = [ ../staging/build.nix ];
        };
      };
      authorizedKeys = environments.production.authorizedKeys ++ [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeFmN6z0Qbo6ek7pfbKkUaTEz739f8d3Mjaaz7aoXqy pbx-staging-deploy"
      ];
      # The guard's allowlist and the smoke test's defaults (flake/staging/tools.nix).
      tools = rec {
        target = platform.sipEdge.virtualAddress or platform.sipEdge.publicAddress;
        realm = platform.sipRealm;
        # Reserved for the staging SIP edge (decision D5); job 6 assigns it to sipEdge.
        virtualAddress = "10.0.0.154";
        machines = lib.mapAttrs (_: node: node.ip) nodes;
        hosts =
          machines
          // lib.listToAttrs (lib.mapAttrsToList (_: ip: lib.nameValuePair ip ip) machines)
          // {
            ${virtualAddress} = virtualAddress;
            ${publicHostname} = target;
          };
      };
      nodeModules = [
        ({ pkgs, ... }: {
          _module.args.stagingTools = tools;
          deployment.sshOptions = [
            "-i"
            "/root/.ssh/pbx-staging"
            "-o"
            "IdentitiesOnly=yes"
            "-o"
            "ForwardAgent=no"
          ];
          environment.systemPackages = [
            pkgs.tcpdump
            pkgs.wireshark-cli
          ];
          services.freeswitch.enable = false;
        })
      ];
      platform = {
        preloadImages = true;
        garageDisk = null;
        postgresInstances = 3;
        rabbitmqReplicas = 3;
        postgresStorageClass = "local-path";
        rabbitmqStorageClass = "local-path";
        cinderCsiSecretsFile = null;
        monitoring = {
          enable = true;
          storageClass = "local-path";
        };
        # Billing accepts only HTTPS for a non-loopback Stripe origin.
        stripeApiUrl = "https://10.0.3.79:9";
        stripeJsUrl = "http://10.0.3.79:9/stripe.js";
        didwwUrl = "http://10.0.3.79:9";
        didwwTrunkId = "";
        publicOrigin = "https://${publicHostname}";
        sipRealm = publicHostname;
        sipWebSocketUrl = "wss://${publicHostname}:8443";
        tlsSecretName = "pbx-staging-tls";
        sipEdge =
          let
            edge = lib.removeSuffix "\n" (builtins.readFile ../staging/edge);
          in
          {
            enable = true;
            nodes = {
              ${edge} = nodes.${edge}.ip;
            };
            publicAddress = nodes.${edge}.ip;
            extraSourceAddresses = [ "10.42.0.0/16" ];
            didAddresses = [ "10.0.3.79" ];
            pstnUsHost = "10.0.3.79:5070";
            pstnIntlHost = "10.0.3.79:5070";
            secretsFile = "/var/lib/pbx-platform/kamailio-secret.yaml";
          };
      };
      extraModules = [
        ({ config, name, ... }: {
          networking.firewall = lib.mkIf (name == bootstrapNode) {
            # Filter before Kubernetes DNAT and its INPUT/FORWARD accept rules.
            extraCommands = lib.mkBefore ''
              ip46tables -t mangle -N pbx-staging-ingress
              ip46tables -t mangle -A pbx-staging-ingress -i lo -j RETURN
              # k3s pod (10.42.0.0/16) and service (10.43.0.0/16) traffic, before kube-proxy translation.
              iptables -w -t mangle -A pbx-staging-ingress -s 10.42.0.0/15 -j RETURN
              iptables -w -t mangle -A pbx-staging-ingress ! -s 10.0.0.0/16 -p tcp -m multiport --dports 80,443,5060,5061,8443 -j DROP
              iptables -w -t mangle -A pbx-staging-ingress ! -s 10.0.0.0/16 -p udp -m multiport --dports 443,5060,${toString config.services.pbx.platform.sipEdge.mediaPorts.from}:${toString config.services.pbx.platform.sipEdge.mediaPorts.to} -j DROP
              ${lib.optionalString config.networking.enableIPv6 ''
                ip6tables -w -t mangle -A pbx-staging-ingress -p tcp -m multiport --dports 80,443,5060,5061,8443 -j DROP
                ip6tables -w -t mangle -A pbx-staging-ingress -p udp -m multiport --dports 443,5060,${toString config.services.pbx.platform.sipEdge.mediaPorts.from}:${toString config.services.pbx.platform.sipEdge.mediaPorts.to} -j DROP
              ''}
              ip46tables -t mangle -I PREROUTING 1 -j pbx-staging-ingress
            '';
            extraStopCommands = ''
              ip46tables -t mangle -D PREROUTING -j pbx-staging-ingress 2>/dev/null || true
              ip46tables -t mangle -F pbx-staging-ingress 2>/dev/null || true
              ip46tables -t mangle -X pbx-staging-ingress 2>/dev/null || true
            '';
          };
        })
        ({ name, ... }: {
          deployment.keys = lib.mkIf (name == bootstrapNode) (
            lib.genAttrs [ "secrets.yaml" "kamailio-secret.yaml" "pstn-secret.yaml" ] (file: {
              keyCommand = [
                "cat"
                "/root/.local/state/pbx-staging/${file}"
              ];
              destDir = "/var/lib/pbx-platform";
              permissions = "0600";
            })
          );
          services.k3s.manifests = lib.mkIf (name == bootstrapNode) {
            "02-pbx-pstn-secret".source = "/var/lib/pbx-platform/pstn-secret.yaml";
            "50-pbx-certificate".content = import ./self-signed-tls.nix {
              dnsNames = [ publicHostname ];
              secretName = platform.tlsSecretName;
            };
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
              imports =
                (node.modules or [ ])
                ++ (environment.nodeModules or [ ])
                ++ lib.optionals k3s ([ ./platform ] ++ environment.extraModules);
              users.users.root.openssh.authorizedKeys.keys = environment.authorizedKeys;
              deployment = {
                tags = node.tags;
                targetHost = node.targetHost or name;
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
                  inherit garageNodes;
                  preloadImages = environment.platform.preloadImages or preloadImages;
                  # Only Garage nodes have the extra volume; the mount blocks boot without it.
                  garageDisk =
                    environment.platform.garageDisk or (lib.mkIf (builtins.elem name garageNodes) "/dev/vdb");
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
