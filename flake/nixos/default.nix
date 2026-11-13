{ inputs, lib, ... }:

let
  publicHostname = "cattle-not-pets.cse356.compas.cs.stonybrook.edu";

  nodes = {
    cluster-1 = "10.0.2.160";
    cluster-2 = "10.0.2.229";
    cluster-3 = "10.0.3.224";
  };

  modulesFor = role: [
    ({ modulesPath, ... }: {
      imports = [ "${modulesPath}/virtualisation/openstack-config.nix" ];

      nixpkgs.hostPlatform.system = "x86_64-linux";
      system.stateVersion = "26.11";
      nixpkgs.overlays = [ inputs.self.overlays.default ];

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
    })

    ./roles/${role}
  ];

  clusterConfig = name: address: { lib, ... }: {
    networking.hostName = name;
    deployment = {
      targetHost = name;
      tags = [ "cluster" ];
      keys = lib.mkIf (name != "cluster-1") {
        k3s-token = {
          keyCommand = [
            "ssh"
            "cluster-1"
            "cat /var/lib/rancher/k3s/server/token"
          ];
          destDir = "/var/lib/pbx-platform";
          permissions = "0600";
        };
      };
    };
    services.k3s = {
      role = "server";
      clusterInit = name == "cluster-1";
      nodeName = name;
      nodeIP = address;
      serverAddr = if name == "cluster-1" then "" else "https://${nodes.cluster-1}:6443";
      tokenFile = lib.mkIf (name != "cluster-1") "/var/lib/pbx-platform/k3s-token";
      manifests."50-pbx-certificate" = lib.mkIf (name == "cluster-1") {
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
      postgresInstances = 3;
      rabbitmqReplicas = 3;
      garageReplicas = 3;
      publicOrigin = "https://${publicHostname}";
      sipRealm = publicHostname;
      sipWebSocketUrl = "wss://${publicHostname}:8443";
      tlsSecretName = "pbx-tls";
    };
  };

  mkConfig =
    role:
    inputs.nixpkgs.lib.nixosSystem {
      modules =
        modulesFor role
        ++ lib.optional (role == "platform") { services.pbx.platform.preloadImages = lib.mkDefault true; };
    };
  mkHive =
    preloadImages:
    inputs.colmena.lib.makeHive (
      {
        meta = {
          nixpkgs = import inputs.nixpkgs { system = "x86_64-linux"; };
          allowApplyAll = false;
        };
        defaults = {
          imports = modulesFor "platform";
          services.pbx.platform.preloadImages = preloadImages;
        };
      }
      // builtins.mapAttrs clusterConfig nodes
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

    nixosModules = {
      k3s-cluster = ./modules/k3s-cluster.nix;
      platform = ./roles/platform;
    };

    nixosConfigurations = {
      telephony = mkConfig "telephony";
      platform = mkConfig "platform";
    };
  };
}
