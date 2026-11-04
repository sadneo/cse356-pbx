{ lib, pkgs, ... }:

{
  systemd.services.pbx = {
    description = "PBX configuration backend";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    before = [ "freeswitch.service" ];

    environment = {
      RUST_LOG = "pbx=debug";
      RUST_BACKTRACE = "1";
    };

    serviceConfig = {
      ExecStart = "${lib.getExe pkgs.pbx}";
      # EnvironmentFile = "/var/lib/pbx/environment";
      WorkingDirectory = "/var/lib/pbx";

      DynamicUser = true;
      StateDirectory = "pbx";
      StateDirectoryMode = "0700";
      Restart = "on-failure";
      RestartSec = 2;

      # hardening
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      RestrictAddressFamilies = [
        "AF_UNIX"
        "AF_INET"
        "AF_INET6"
      ];
    };
  };

  systemd.services.freeswitch = {
    wants = [ "pbx.service" ];
    after = [ "pbx.service" ];
  };
}
