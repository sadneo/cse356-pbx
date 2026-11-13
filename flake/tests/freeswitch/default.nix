{ pkgs, lib }:

let
  image = pkgs.callPackage ../../images/freeswitch { };
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "freeswitch-container";

    nodes.server = {
      virtualisation = {
        cores = 2;
        memorySize = 3072;
        diskSize = 8192;
      };
      virtualisation.podman.enable = true;
      networking.firewall.allowedUDPPorts = [ 5060 ];
      networking.firewall.allowedUDPPortRanges = [
        {
          from = 16384;
          to = 32768;
        }
      ];
      services.postgresql = {
        enable = true;
        package = pkgs.postgresql_18;
        ensureDatabases = [ "pbx" ];
        authentication = lib.mkForce ''
          local all all peer
          host all all 127.0.0.1/32 scram-sha-256
        '';
      };
      services.rabbitmq.enable = true;
      systemd.services.telephony = {
        requires = [
          "postgresql.service"
          "rabbitmq.service"
        ];
        after = [
          "postgresql.service"
          "rabbitmq.service"
        ];
        environment = {
          DATABASE_URL = "postgres://pbx_telephony:vm-database-password@127.0.0.1/pbx";
          AMQP_URL = "amqp://guest:guest@127.0.0.1";
          INTERNAL_TOKEN = "vm-xml-password";
          SIP_REALM = "pbx.test";
          PUBLIC_ORIGIN = "https://pbx.test";
        };
        preStart = "${pkgs.nodejs_24}/bin/node ${telephony}/app/main.mjs --migrate";
        serviceConfig = {
          DynamicUser = true;
          ExecStart = "${pkgs.nodejs_24}/bin/node ${telephony}/app/main.mjs";
        };
      };
      systemd.tmpfiles.rules = [
        "d /var/lib/freeswitch-test/run 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/state 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/log 0700 1000 1000 -"
      ];
      # Public, disposable fixture; exercises XML escaping through the preprocessor.
      environment.etc."freeswitch-test-password".text = ''
        vm-test<&"password
      '';
      environment.etc."freeswitch-xml-password".text = "vm-xml-password";
    };
    nodes.client.environment.systemPackages = [
      pkgs.sipp
      pkgs.python3
    ];

    testScript = ''
      from datetime import timedelta
      import shlex

      start_all()
      server.wait_for_unit("multi-user.target")
      client.wait_for_unit("multi-user.target")
      server.wait_for_unit("postgresql.service")
      server.wait_for_unit("rabbitmq.service")
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \"CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-database-password'; CREATE SCHEMA telephony AUTHORIZATION pbx_telephony\"")
      server.succeed("systemctl start telephony")
      server.wait_for_open_port(3000)
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${./directory.sql}")
      server.succeed("podman load < ${image}")
      startup_timeout = timedelta(seconds=60)
      cli = "podman exec freeswitch fs_cli -p " + shlex.quote('vm-test<&"password')

      with subtest("Missing secrets fail closed"):
          output = server.fail(
              "podman run --rm --network none "
              "-e SIP_REALM=pbx.test -e FS_SIP_IP=${serverIP} "
              "-e FS_XML_CURL_URL=http://127.0.0.1:8080/fs/xml ${image.imageRef} 2>&1"
          )
          assert "FS_EVENT_SOCKET_PASSWORD" in output, output

      with subtest("FreeSWITCH starts unprivileged with a read-only image"):
          try:
              server.succeed(
                  "podman run -d --name freeswitch --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  "--tmpfs /tmp:mode=1777 "
                  "-v /var/lib/freeswitch-test/run:/run/freeswitch "
                  "-v /var/lib/freeswitch-test/state:/var/lib/freeswitch "
                  "-v /var/lib/freeswitch-test/log:/var/log/freeswitch "
                  "-v /etc/freeswitch-test-password:/secrets/esl-password:ro "
                  "-v /etc/freeswitch-xml-password:/secrets/xml-password:ro "
                  "-v ${./dialplan.xml}:/etc/pbx-freeswitch/dialplan/echo.xml:ro "
                  "-e FS_EVENT_SOCKET_PASSWORD_FILE=/secrets/esl-password "
                  "-e FS_XML_CURL_PASSWORD_FILE=/secrets/xml-password "
                  "-e SIP_REALM=pbx.test -e FS_SIP_IP=${serverIP} "
                  "-e FS_XML_CURL_URL=http://127.0.0.1:3000/internal/freeswitch/xml "
                  "-e FS_CDR_URL=http://127.0.0.1:3000/internal/freeswitch/cdr "
                  "${image.imageRef}"
              )
              server.wait_for_open_port(8021, timeout=startup_timeout)
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=startup_timeout)
              server.wait_until_succeeds(cli + " -x 'module_exists mod_bcg729' | grep -qx true", timeout=startup_timeout)
              server.succeed(cli + " -x 'module_exists mod_xml_curl' | grep -qx true")
              server.succeed(cli + " -x 'global_getvar domain' | grep -qx pbx.test")
              server.succeed(cli + " -x 'global_getvar fs_sip_ip' | grep -qx ${serverIP}")
              assert server.succeed("podman inspect --format '{{.Config.User}}' freeswitch").strip() == "1000:1000"
              assert server.succeed("podman inspect --format '{{.HostConfig.ReadonlyRootfs}}' freeswitch").strip() == "true"

              register = "python3 ${../sip/register.py} ${serverIP} ${../sip/register.xml} "
              with subtest("real directory callbacks authenticate projected credentials"):
                  client.succeed(register + "phone_a vm-phone-password")
                  client.succeed(register + "phone_a wrong-password --expected 403")
                  client.succeed(register + "unknown vm-phone-password --expected 403")
                  client.succeed(register + "phone_b vm-phone-password")

              with subtest("authenticated calls exchange verified PCMU RTP"):
                  # SIPp counts an echo arriving later than the next 20 ms send as an error, which CPU contention causes.
                  echo = "sipp ${serverIP}:5060 -sf ${./echo.xml} -s 9196 -au phone_a -ap vm-phone-password -m 1 -l 1 -timeout 15s -nostdin -audiotolerance 0.5"
                  client.succeed(echo)
                  server.succeed("iptables -I INPUT -p udp --dport 16384:32768 -j DROP")
                  try:
                      status, output = client.execute(echo)
                      assert status == 253, (status, output)  # SIPp's RTP validation failure.
                  finally:
                      server.succeed("iptables -D INPUT -p udp --dport 16384:32768 -j DROP")
                  client.succeed(echo)

              with subtest("completed calls deliver call records with Basic authentication"):
                  server.wait_until_succeeds(
                      "sudo -u postgres psql -d pbx -tAc \"SELECT count(*) FROM telephony.cdr_receipts\" | grep -qv '^0$'",
                      timeout=30,
                  )
                  server.succeed(cli + " -x 'module_exists mod_json_cdr' | grep -qx true")

              with subtest("disabled users and unavailable directory fail closed"):
                  server.succeed("sudo -u postgres psql -d pbx -c \"UPDATE telephony.sip_directory SET enabled=false WHERE sip_username='phone_a'\"")
                  client.succeed(register + "phone_a vm-phone-password --expected 403")
                  server.succeed("systemctl stop telephony")
                  client.succeed(register + "phone_b vm-phone-password --expected 403")
          except Exception:
              print(server.succeed("ss -lntup"))
              print(server.execute("podman logs freeswitch"))
              print(server.execute("journalctl -u telephony --no-pager -n 40"))
              raise

      with subtest("Container stops cleanly"):
          server.succeed("podman stop --time 30 freeswitch")
          assert server.succeed("podman inspect --format '{{.State.ExitCode}}' freeswitch").strip() == "0"
    '';
  }
)
