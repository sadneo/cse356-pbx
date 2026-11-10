{ pkgs }:

pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "freeswitch-startup";

    nodes = {
      server = { pkgs, ... }: {
        imports = [ ../nixos/roles/telephony ];

        networking.firewall.allowedUDPPorts = [ 5060 ];

        services.freeswitch.configDir."vars.xml" = pkgs.writeText "freeswitch-test-vars.xml" ''
          <include>
            <X-PRE-PROCESS cmd="set" data="local_ip_v4=${serverIP}"/>
            <X-PRE-PROCESS cmd="include" data="${../nixos/roles/telephony/freeswitch/conf/vars.xml}"/>
          </include>
        '';
      };
    };

    testScript = ''
      from datetime import timedelta

      start_all()
      startup_timeout = timedelta(seconds=45)

      with subtest("FreeSWITCH starts with the custom codec"):
          try:
              server.wait_for_unit("freeswitch.service", timeout=startup_timeout)
              server.wait_for_open_port(8021, timeout=startup_timeout)
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=startup_timeout)
              server.wait_until_succeeds(
                  "fs_cli -x 'module_exists mod_bcg729' | grep -qx true",
                  timeout=startup_timeout,
              )
              server.succeed("fs_cli -x 'module_exists mod_xml_curl' | grep -qx true")
          except Exception:
              print(server.succeed("ss -lntup"))
              print(server.execute("fs_cli -x 'sofia status'"))
              print(server.succeed("journalctl -u freeswitch --no-pager -n 80"))
              raise
    '';
  }
)
