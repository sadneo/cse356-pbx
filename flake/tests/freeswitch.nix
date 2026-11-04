{ pkgs }:

pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
    clientIP = config.nodes.client.networking.primaryIPAddress;
    sipDomain = "cattle-not-pets.cse356.compas.cs.stonybrook.edu";
  in
  {
    name = "freeswitch-registration";

    nodes = {
      server = { pkgs, lib, ... }: {
        imports = [ ../nixos/roles/telephony ];

        networking.firewall.allowedUDPPorts = [ 5060 ];
        environment.systemPackages = [ pkgs.curl ];

        systemd.services.pbx = {
          environment = {
            PBX_ADMIN_TOKEN = "test-administrator-token-at-least-32-characters";
          };
          serviceConfig.EnvironmentFile = lib.mkForce [ ];
        };

        services.freeswitch.configDir."vars.xml" = pkgs.writeText "freeswitch-test-vars.xml" ''
          <include>
            <X-PRE-PROCESS cmd="set" data="local_ip_v4=${serverIP}"/>
            <X-PRE-PROCESS cmd="include" data="${../nixos/roles/telephony/freeswitch/conf/vars.xml}"/>
          </include>
        '';
      };

      client = { pkgs, ... }: {
        environment.systemPackages = [ pkgs.sipp ];
        networking.firewall.allowedUDPPorts = [ 5062 ];
      };
    };

    # SIPp:
    # -au = authentication username
    # -ap = authentication password
    # -s = service (extension) to call, or the username to register
    # -i = local IP
    # -p = local port
    testScript = ''
      from datetime import timedelta
      import xml.etree.ElementTree as ET

      start_all()
      startup_timeout = timedelta(seconds=45)

      with subtest("FreeSWITCH starts with the custom codec"):
          try:
              server.wait_for_unit("freeswitch.service", timeout=startup_timeout)
              server.wait_for_unit("pbx.service", timeout=startup_timeout)
              server.wait_for_open_port(8080, timeout=startup_timeout)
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

      def register(username, password, port):
          return (
              "sipp ${serverIP}:5060 -sf ${./sipp/register.xml} "
              f"-i ${clientIP} -p {port} -s {username} -au {username} -ap {password} "
              "-m 1 -l 1 -r 1 -nostdin -timeout 20s -timeout_error -recv_timeout 5000"
          )

      with subtest("SIP clients authenticate against the dynamic directory"):
          client.wait_for_unit("network.target")
          client.succeed(register("alice", "a-long-test-sip-password", 5062))
          client.succeed(register("bob", "a-long-test-sip-password", 5063))
          client.succeed(register("charlie", "a-long-test-sip-password", 5064))
          for username in ("alice", "bob", "charlie"):
              server.succeed(f"fs_cli -x 'sofia_count_reg {username}@${sipDomain}' | grep -qx 1")

      with subtest("Directory users retain their tenant and overlapping extensions"):
          for username, tenant, extension in (("alice", "1", "1001"), ("charlie", "1", "1002"), ("bob", "2", "1001")):
              server.succeed(
                  f"fs_cli -x 'user_data {username}@${sipDomain} var user_context' | grep -qx tenant_{tenant}"
              )
              server.succeed(
                  f"fs_cli -x 'user_data {username}@${sipDomain} var extension' | grep -qx {extension}"
              )

      with subtest("Dialplan lookups return info only in the requested context"):
          for context in ("tenant_1", "tenant_2", "public"):
              xml = server.succeed(f"fs_cli -x 'xml_locate dialplan context name {context}'")
              node = ET.fromstring(xml)
              assert node.tag == "context" and node.attrib["name"] == context
    '';
  }
)
