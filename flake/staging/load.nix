{ lib, pkgs, ... }:

let
  # staging-load's address; staging points its DID provider and PSTN vendors here.
  address = "10.0.3.79";
in
{
  # Also installs the Python used by flake/tests, with the guard.
  imports = [ ./tools.nix ];

  environment.systemPackages = [
    pkgs.sipp
    (pkgs.writers.writePython3Bin "pbx-staging-users" { } (builtins.readFile ./users.py))
  ];

  # The base image runs host FreeSWITCH, which would hold port 5060.
  services.freeswitch.enable = lib.mkForce false;

  networking.firewall = {
    # Inserted ahead of nixos-fw's final refuse rule. Port 9 is the staging Stripe and DIDWW
    # address, so stray calls fail at once.
    extraCommands = ''
      iptables -w -I nixos-fw -p tcp --dport 9 -j REJECT --reject-with tcp-reset
      iptables -w -I nixos-fw -s 10.0.0.0/16 -p tcp --dport 5060:5099 -j nixos-fw-accept
      iptables -w -I nixos-fw -s 10.0.0.0/16 -p udp --dport 5060:65535 -j nixos-fw-accept
    '';
  };

  security.pam.loginLimits =
    map
      (domain: {
        inherit domain;
        type = "soft";
        item = "nofile";
        value = "65536";
      })
      [
        "*"
        "root"
      ];

  # Answers as both PSTN vendors with flake/tests/features/vendor.xml; SIPp keeps cumulative call
  # counts in stats.csv.
  systemd.services.pbx-fake-vendor = {
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    # Keep retrying while 10.0.3.79 is not yet assigned at boot.
    startLimitIntervalSec = 0;
    serviceConfig = {
      DynamicUser = true;
      StateDirectory = "pbx-fake-vendor";
      WorkingDirectory = "/var/lib/pbx-fake-vendor";
      ExecStart = lib.escapeShellArgs [
        "${pkgs.sipp}/bin/sipp"
        "-sf"
        "${../tests/features/vendor.xml}"
        "-i"
        address
        "-p"
        "5070"
        "-mp"
        "6000"
        "-rtp_echo"
        "-nostdin"
        # shortcut: stats.csv gains a row a second until the service restarts; rotate it if
        # staging-load ever runs for weeks.
        "-trace_stat"
        "-stf"
        "/var/lib/pbx-fake-vendor/stats.csv"
        "-fd"
        "1"
      ];
      # SIPp redraws its status screen on stdout every second.
      StandardOutput = "null";
      LimitNOFILE = 65536;
      Restart = "always";
      RestartSec = 2;
    };
  };
}
