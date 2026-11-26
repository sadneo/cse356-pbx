{
  config,
  lib,
  pkgs,
  ...
}:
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
    staging-5 = {
      ip = "10.0.3.64";
      key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL5svIUsT2OtMRoN79f1YH4dGbD5P7GULXDpyEicJuRz";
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
  imports = [ ./tools.nix ];

  options.pbx.staging.slotHost = lib.mkEnableOption "staging slots (`just slot`) and staging deploys from this builder";

  config = {
    deployment.allowLocalDeployment = true;

    environment.etc."pbx-staging-slot-host" = lib.mkIf config.pbx.staging.slotHost { text = ""; };

    nix.settings = {
      experimental-features = [
        "nix-command"
        "flakes"
      ];
      # 3 build slots x 2 jobs each.
      max-jobs = 6;
      cores = 4;
      # Garbage-collect during builds when the disk runs low.
      min-free = 10 * 1024 * 1024 * 1024;
      max-free = 20 * 1024 * 1024 * 1024;
      inherit ((import ../../flake.nix).nixConfig) extra-substituters extra-trusted-public-keys;
    };

    # Testcontainers in `pnpm test:integration`.
    virtualisation.docker = {
      enable = true;
      autoPrune.enable = true;
    };

    environment.systemPackages = [
      pkgs.colmena
      pkgs.git
      pkgs.just
      pkgs.rsync
    ];

    # Remove idle build worktrees, oldest first, while the disk is low.
    systemd.services.pbx-worktree-cleanup = {
      path = [
        pkgs.coreutils
        pkgs.git
        pkgs.util-linux
      ];
      startAt = "hourly";
      script = ''
        low() { (($(df --output=avail -B1G /srv | tail -1) < 15)); }
        shopt -s nullglob
        worktrees=(/srv/wt/*)
        ((''${#worktrees[@]})) || exit 0
        for worktree in $(ls -dtr "''${worktrees[@]}"); do
          low || break
          sha=$(basename "$worktree")
          [[ -n $(find "$worktree" -maxdepth 0 -mmin +360) ]] || continue
          # A build or slot on this commit holds its SHA lock for the whole run.
          flock -n "/run/pbx-build.$sha.lock" \
            flock /run/pbx-build.repo git --git-dir=/srv/pbx.git worktree remove --force "$worktree" ||
            continue
          echo "removed $worktree"
        done
      '';
    };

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
  };
}
