{ pkgs }:

pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
    clientIP = config.nodes.client.networking.primaryIPAddress;
  in
  {
    name = "freeswitch-registration";

    nodes = {
      server = { pkgs, ... }: {
        imports = [ ../nixos/roles/telephony ];

        networking.firewall.allowedUDPPorts = [ 5060 ];

        # Bind to the test network and avoid external STUN lookups.
        services.freeswitch.configDir."vars.xml" = pkgs.runCommand "freeswitch-test-vars.xml" { } ''
          substitute ${pkgs.freeswitch-custom.core}/share/freeswitch/conf/vanilla/vars.xml "$out" \
            --replace-fail '<include>' $'<include>\n<X-PRE-PROCESS cmd="set" data="local_ip_v4=${serverIP}"/>' \
            --replace-fail 'cmd="stun-set" data="external_rtp_ip=stun:stun.freeswitch.org"' 'cmd="set" data="external_rtp_ip=${serverIP}"' \
            --replace-fail 'cmd="stun-set" data="external_sip_ip=stun:stun.freeswitch.org"' 'cmd="set" data="external_sip_ip=${serverIP}"'
        '';
      };

      client = { pkgs, ... }: { environment.systemPackages = [ pkgs.sipp ]; };
    };

    testScript = ''
      from datetime import timedelta

      start_all()
      startup_timeout = timedelta(seconds=60)

      with subtest("FreeSWITCH starts with the custom codec"):
          try:
              server.wait_for_unit("freeswitch.service", timeout=startup_timeout)
              server.wait_for_open_port(8021, timeout=startup_timeout)
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=startup_timeout)
              server.wait_until_succeeds(
                  "fs_cli -x 'module_exists mod_bcg729' | grep -qx true",
                  timeout=startup_timeout,
              )
          except Exception:
              print(server.succeed("ss -lntup"))
              print(server.execute("fs_cli -x 'sofia status'"))
              print(server.succeed("journalctl -u freeswitch --no-pager -n 80"))
              raise

      with subtest("A SIP client can authenticate and register"):
          client.wait_for_unit("network.target")
          client.succeed(
              "sipp ${serverIP}:5060 -sf ${./register.xml} "
              "-i ${clientIP} -p 5062 -m 1 -l 1 -r 1 -nostdin "
              "-timeout 20s -timeout_error -recv_timeout 5000"
          )
          server.succeed("fs_cli -x 'sofia_count_reg 1000@${serverIP}' | grep -qx 1")
    '';
  }
)
