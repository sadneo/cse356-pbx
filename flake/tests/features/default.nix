{ pkgs, lib }:

let
  kamailio = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  freeswitch = pkgs.callPackage ../../images/freeswitch { };
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
in
# Real calls through Kamailio, FreeSWITCH, RTPEngine, and Telephony's dialplan callbacks.
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "feature-calls";

    nodes.server = {
      virtualisation = {
        cores = 2;
        memorySize = 3072;
        diskSize = 8192;
      };
      virtualisation.podman.enable = true;
      networking.firewall = {
        allowedUDPPorts = [ 5060 ];
        allowedUDPPortRanges = [
          {
            from = 20000;
            to = 20199;
          }
        ];
      };
      environment.systemPackages = [
        pkgs.openssl
        pkgs.netcat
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
        "d /run/test-kamailio 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/run 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/state 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/log 0700 1000 1000 -"
      ];
    };
    nodes.client.environment.systemPackages = [
      pkgs.sipp
      pkgs.python3
    ];
    # Answering phones' RTP echo ports.
    nodes.client.networking.firewall.allowedUDPPorts = [
      8100
      8200
    ];

    testScript = ''
      from datetime import timedelta

      start_all()
      server.wait_for_unit("postgresql.service")
      server.wait_for_unit("rabbitmq.service")
      client.wait_for_unit("multi-user.target")
      server.succeed(
          "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
          "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-database-password'; "
          "CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-kamailio-password'; "
          "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony; "
          "CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio\""
      )
      server.succeed("systemctl start telephony")
      server.wait_for_open_port(3000)
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${./fixtures.sql}")
      for image in ["${kamailio}", "${media}", "${freeswitch}"]:
          server.succeed(f"podman load < {image}")
      container = "podman run -d --network host --read-only --cap-drop ALL --security-opt no-new-privileges "
      database = "-e KAM_DATABASE_URL=postgres://pbx_kamailio@127.0.0.1:5432/pbx -e PGPASSWORD=vm-kamailio-password "
      server.succeed(f"podman run --rm --network host {database}${kamailio.imageRef} --migrate")
      server.succeed("mkdir -p /run/test-tls")
      server.succeed(
          "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=pbx.test "
          "-keyout /run/test-tls/tls.key -out /run/test-tls/tls.crt && chmod 0644 /run/test-tls/tls.key"
      )
      server.succeed(
          container + "--name rtpengine ${media.imageRef} ${lib.escapeShellArgs media.defaultArgs} "
          "--interface=${serverIP} --port-min=20000 --port-max=20199"
      )
      server.succeed(
          container + "--name kamailio -v /run/test-kamailio:/run/kamailio -v /run/test-tls:/secrets/tls:ro "
          + database + "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
          "-e KAM_SIP_IP=${serverIP} -e KAM_PUBLIC_IP=${serverIP} ${kamailio.imageRef}"
      )
      server.succeed(
          container + "--name freeswitch --tmpfs /tmp:mode=1777 "
          "-v /var/lib/freeswitch-test/run:/run/freeswitch "
          "-v /var/lib/freeswitch-test/state:/var/lib/freeswitch "
          "-v /var/lib/freeswitch-test/log:/var/log/freeswitch "
          "-e FS_EVENT_SOCKET_PASSWORD=vm-esl-password -e FS_XML_CURL_PASSWORD=vm-xml-password "
          "-e SIP_REALM=pbx.test -e FS_SIP_IP=127.0.0.1 -e FS_SIP_PORT=5080 -e FS_RTP_IP=${serverIP} "
          "-e FS_XML_CURL_URL=http://127.0.0.1:3000/internal/freeswitch/xml ${freeswitch.imageRef}"
      )
      server.wait_for_open_port(9900, addr="127.0.0.1")
      server.wait_for_open_port(5060, addr="${serverIP}", timeout=timedelta(seconds=60))
      server.wait_for_open_port(8021, timeout=timedelta(seconds=60))
      cli = "podman exec freeswitch fs_cli -p vm-esl-password -x "
      server.wait_until_succeeds(cli + "'sofia status' | grep -q 'internal.*RUNNING'", timeout=60)
      # Dialplan steps appear in the container log if a call fails.
      server.succeed(cli + "'fsctl loglevel info'")

      call = (
          "python3 ${./run.py} ${serverIP} ${../sip/register.py} ${../sip/register.xml} "
          "{caller} ${../kamailio/calls/callee.xml} ${../sipp/busy.xml} "
      )
      direct = call.format(caller="${../kamailio/calls/caller.xml}")
      try:
          for name, arguments in [
              ("a ring group number rings its member", direct + "200"),
              ("a menu digit routes to an extension", call.format(caller="${./ivr-caller.xml}") + "300"),
              ("a busy extension forwards to its busy target", direct + "103 --busy phone_c"),
              ("an offline extension forwards to its no-answer target", direct + "104"),
          ]:
              with subtest(name):
                  client.succeed(arguments)
                  server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
                  server.wait_until_succeeds(cli + "'show calls count' | grep -qx '0 total.'")
      except Exception:
          for name in ["kamailio", "freeswitch", "rtpengine"]:
              print(server.execute(f"podman logs --tail 80 {name}")[1])
          print(server.execute("journalctl -u telephony --no-pager -n 40")[1])
          raise
    '';
  }
)
