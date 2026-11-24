{ lib, pkgs, ... }:
let
  # Host keys collected with ssh-keyscan from staging-build and matched against
  # the keys read over the laptop's jump-host sessions.
  hosts = {
    staging-1 = {
      ip = "10.0.3.119";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIERaOf6v6A5JSWC8TyvBLuomS/8wX/+gxGDX+lXKs5Au";
    };
    staging-2 = {
      ip = "10.0.1.10";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOOio2pF9SjGiuX+FzGdrla+7HmJG/xkjbsxtb87/4+q";
    };
    staging-3 = {
      ip = "10.0.0.200";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH/3J7LP0Uo5c3r3z5pJsEJQ9vxByEdJ8VO38Wih+qVD";
    };
    staging-4 = {
      ip = "10.0.3.204";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIksZ+YaULpMvQgudxvhySqJ3Vx/FzVVBo1Ky9zTwjpW";
    };
    staging-load = {
      ip = "10.0.3.79";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEFM1MvIFXAnxAQq0q0WkVTtwgheWGMRIjELNS/sL8hf";
    };
  };
  names = lib.attrNames hosts;
  ips = lib.mapAttrsToList (_: host: host.ip) hosts;
in
{
  deployment.allowLocalDeployment = true;

  nix.settings = {
    experimental-features = [
      "nix-command"
      "flakes"
    ];
    max-jobs = 2;
    cores = 4;
    system-features = [
      "kvm"
      "nixos-test"
      "big-parallel"
      "benchmark"
    ];
    inherit ((import ../../flake.nix).nixConfig) extra-substituters extra-trusted-public-keys;
  };

  # Testcontainers in `pnpm test:integration`.
  virtualisation.docker.enable = true;

  environment.systemPackages = [
    pkgs.colmena
    pkgs.git
    pkgs.just
    pkgs.rsync
  ];

  programs.ssh = {
    knownHosts = lib.mapAttrs (name: host: {
      hostNames = [
        name
        host.ip
      ];
      publicKey = host.key;
    }) hosts;
    extraConfig = ''
      ${lib.concatStrings (
        lib.mapAttrsToList (name: host: ''
          Host ${name}
            HostName ${host.ip}
        '') hosts
      )}
      Host ${toString (names ++ ips)}
        User root
        IdentityFile /root/.ssh/pbx-staging
        IdentitiesOnly yes
        ForwardAgent no
        BatchMode yes
        StrictHostKeyChecking yes
        # Trust only the pinned keys in /etc/ssh/ssh_known_hosts.
        UserKnownHostsFile /dev/null
        ServerAliveInterval 15
        ServerAliveCountMax 3
    '';
  };
}
