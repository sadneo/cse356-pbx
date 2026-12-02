{ pkgs, lib }:

let
  kamailio = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  freeswitch = pkgs.callPackage ../../images/freeswitch { };
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
  callsMedia = pkgs.callPackage ../../../services/calls-media/package.nix { };
  storage = {
    S3_ENDPOINT = "http://127.0.0.1:3900";
    S3_REGION = "garage";
    S3_BUCKET = "pbx-audio";
    S3_ACCESS_KEY_ID = "GK000000000000000000000000";
    S3_SECRET_ACCESS_KEY = "0000000000000000000000000000000000000000000000000000000000000000";
  };
  garageConfig = pkgs.writeText "garage.toml" ''
    metadata_dir = "/var/lib/garage/meta"
    data_dir = "/var/lib/garage/data"
    db_engine = "sqlite"
    replication_factor = 1
    rpc_bind_addr = "127.0.0.1:3901"
    rpc_public_addr = "127.0.0.1:3901"
    rpc_secret = "0000000000000000000000000000000000000000000000000000000000000000"

    [s3_api]
    s3_region = "garage"
    api_bind_addr = "127.0.0.1:3900"
  '';
  logfileConfig = pkgs.writeText "logfile.conf.xml" ''
    <configuration name="logfile.conf" description="Test log file">
      <profiles><profile name="default"><settings>
        <param name="logfile" value="/var/log/freeswitch/freeswitch.log"/>
      </settings><mappings><map name="all" value="debug,info,notice,warning,err,crit,alert"/></mappings>
      </profile></profiles>
    </configuration>
  '';
  # Logs each httapi request and document when a voicemail step fails.
  httapiDebug = pkgs.writeText "httapi.conf.xml" (
    builtins.replaceStrings [ "<settings>" ] [ "<settings><param name=\"debug\" value=\"true\"/>" ] (
      builtins.readFile ../../images/freeswitch/conf/autoload_configs/httapi.conf.xml
    )
  );
  services = {
    CALLS_MEDIA_URL = "http://127.0.0.1:3001";
    TELEPHONY_URL = "http://127.0.0.1:3000";
    INTERNAL_TOKEN = "vm-xml-password";
  };
  # Fails a call that is not answered within 3 s of its authenticated INVITE, so a call that waits
  # out FreeSWITCH's 2 s timeout before failing over fails the test.
  answered = ''<recv response="200" rrs="true" timeout="5000"/>'';
  callerScenario = builtins.readFile ../kamailio/calls/caller.xml;
  fastCaller =
    assert lib.hasInfix answered callerScenario;
    pkgs.writeText "fast-caller.xml" (
      builtins.replaceStrings [ answered ] [ ''<recv response="200" rrs="true" timeout="3000"/>'' ]
        callerScenario
    );
  # A voicemail deposit that streams 100 s of audio: about 8 s of prompts, then the message. It
  # outlasts the full and draining FreeSWITCH checks that run while it is up.
  depositPause = ''<pause milliseconds="12000"/>'';
  depositScenario = builtins.readFile ./deposit-caller.xml;
  longDeposit =
    assert lib.hasInfix depositPause depositScenario;
    pkgs.writeText "long-deposit.xml" (
      builtins.replaceStrings [ depositPause ] [ ''<pause milliseconds="100000"/>'' ] depositScenario
    );
  # A FreeSWITCH host shares FreeSWITCH's spool and user with its uploader, as in the pod.
  freeswitchHost = telephonyAddress: {
    imports = [ ../podman.nix ];
    users.users.freeswitch = {
      isSystemUser = true;
      uid = 1000;
      group = "freeswitch";
    };
    users.groups.freeswitch.gid = 1000;
    systemd.services.spool-uploader = {
      environment = services // {
        CALLS_MEDIA_URL = "http://${telephonyAddress}:3001";
        TELEPHONY_URL = "http://${telephonyAddress}:3000";
      };
      serviceConfig = {
        User = "freeswitch";
        Group = "freeswitch";
        ExecStart = "${lib.getExe telephony} --upload-spool";
      };
    };
    systemd.tmpfiles.rules = [
      "d /var/lib/freeswitch-test/run 0700 1000 1000 -"
      "d /var/lib/freeswitch-test/state 0700 1000 1000 -"
      "d /var/lib/freeswitch-test/log 0700 1000 1000 -"
      "d /var/spool/pbx 0700 1000 1000 -"
    ];
    environment.systemPackages = [ pkgs.python3 ];
    # Public, disposable fixture; exercises XML escaping through the preprocessor.
    environment.etc."freeswitch-test-password".text = ''
      vm-test<&"password
    '';
  };
in
# Real calls through Kamailio, FreeSWITCH, RTPEngine, Telephony's dialplan callbacks, and
# Calls/media's voicemail and recording storage.
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
    server2IP = config.nodes.server2.networking.primaryIPAddress;
    # Plays a FreeSWITCH that refuses calls.
    clientIP = config.nodes.client.networking.primaryIPAddress;
    # The client plays the DID provider from a second address, so its phones still authenticate.
    providerIP = "192.168.1.250";
    # The provider's second address, which refreshes sessions of calls placed from the first.
    providerRefreshIP = "192.168.1.251";
  in
  {
    name = "feature-calls";

    nodes.server = {
      imports = [ (freeswitchHost "127.0.0.1") ];
      virtualisation = {
        cores = 2;
        memorySize = 4096;
        diskSize = 8192;
      };
      networking.firewall = {
        # 5070 is Kamailio's FreeSWITCH listener; server2's FreeSWITCH and uploader reach Telephony
        # and Calls/media over TCP.
        allowedUDPPorts = [
          5060
          5070
        ];
        allowedTCPPorts = [
          3000
          3001
        ];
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
        pkgs.curl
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
      # Three VMs share the builder's disk; fsync stalls under its I/O pressure held RabbitMQ's
      # quorum-queue confirms past Telephony's 5 s timeout, and Telephony exited. The test's data
      # is disposable, so RabbitMQ keeps it in memory and PostgreSQL skips fsync.
      services.postgresql.settings = {
        fsync = false;
        synchronous_commit = false;
        full_page_writes = false;
      };
      services.rabbitmq.enable = true;
      virtualisation.fileSystems."/var/lib/rabbitmq" = {
        fsType = "tmpfs";
        options = [ "size=512m" ];
      };
      systemd.services.garage = {
        environment = {
          GARAGE_DEFAULT_ACCESS_KEY = storage.S3_ACCESS_KEY_ID;
          GARAGE_DEFAULT_SECRET_KEY = storage.S3_SECRET_ACCESS_KEY;
          GARAGE_DEFAULT_BUCKET = storage.S3_BUCKET;
        };
        serviceConfig = {
          DynamicUser = true;
          StateDirectory = "garage";
          ExecStart = "${pkgs.garage_2}/bin/garage -c ${garageConfig} server --single-node --default-bucket";
        };
      };
      systemd.services.calls-media = {
        requires = [
          "postgresql.service"
          "rabbitmq.service"
        ];
        after = [
          "postgresql.service"
          "rabbitmq.service"
        ];
        environment = storage // {
          inherit (services) INTERNAL_TOKEN;
          DATABASE_URL = "postgres://pbx_calls_media:vm-database-password@127.0.0.1/pbx";
          AMQP_URL = "amqp://guest:guest@127.0.0.1";
          PUBLIC_ORIGIN = "https://pbx.test";
          IDENTITY_URL = "http://127.0.0.1:9";
          BILLING_URL = "http://127.0.0.1:9";
          PORT = "3001";
        };
        preStart = "${lib.getExe callsMedia} --migrate";
        serviceConfig = {
          DynamicUser = true;
          ExecStart = "${lib.getExe callsMedia}";
        };
      };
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
          inherit (services) INTERNAL_TOKEN CALLS_MEDIA_URL;
          SIP_REALM = "pbx.test";
          PUBLIC_ORIGIN = "https://pbx.test";
        };
        preStart = "${lib.getExe telephony} --migrate";
        serviceConfig = {
          DynamicUser = true;
          ExecStart = "${lib.getExe telephony}";
        };
      };
      systemd.tmpfiles.rules = [
        "d /run/test-kamailio 0700 1000 1000 -"
        # The mount point of RabbitMQ's tmpfs belongs to root until this runs.
        "d /var/lib/rabbitmq 0700 rabbitmq rabbitmq -"
      ];
    };
    # A second FreeSWITCH behind the same Kamailio, Telephony, and Calls/media.
    nodes.server2 = {
      imports = [ (freeswitchHost serverIP) ];
      virtualisation = {
        cores = 2;
        memorySize = 2048;
        diskSize = 4096;
      };
      networking.firewall = {
        allowedUDPPorts = [ 5080 ];
        allowedUDPPortRanges = [
          {
            from = 16384;
            to = 19999;
          }
        ];
      };
    };
    nodes.client.environment.systemPackages = [
      pkgs.sipp
      pkgs.python3
      pkgs.tcpdump
    ];
    # Answering phones' RTP echo ports, and the PSTN vendor's signaling port.
    # Answering phones' RTP echo ports, the PSTN vendor's signaling port, and the refusing
    # FreeSWITCH.
    nodes.client.networking.firewall.allowedUDPPorts = [
      5080
      6000
      8000
      8100
      8200
    ];

    testScript = ''
      import re
      import shlex
      import time
      from datetime import timedelta

      start_all()
      server.wait_for_unit("postgresql.service")
      server.wait_for_unit("rabbitmq.service")
      client.wait_for_unit("multi-user.target")
      client.succeed("ip addr add ${providerIP}/24 dev eth1")
      client.succeed("ip addr add ${providerRefreshIP}/24 dev eth1")
      server.succeed(
          "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
          "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-database-password'; "
          "CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-kamailio-password'; "
          "CREATE ROLE pbx_calls_media LOGIN NOINHERIT PASSWORD 'vm-database-password'; "
          "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony; "
          "CREATE SCHEMA calls_media AUTHORIZATION pbx_calls_media; "
          "CREATE EXTENSION pg_trgm; "
          "CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio\""
      )
      server.succeed("systemctl start garage telephony calls-media")
      server.succeed(
          "DATABASE_URL=postgres://pbx_telephony:vm-database-password@127.0.0.1/pbx "
          "${lib.getExe telephony} --configure-kamailio"
      )
      server.wait_for_open_port(3000)
      server.wait_for_open_port(3001)
      server.wait_for_open_port(3900)
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${./fixtures.sql}")
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${./mailboxes.sql}")
      server.succeed("systemctl start spool-uploader")
      server2.wait_for_unit("multi-user.target")
      server2.succeed("systemctl start spool-uploader")

      def psql(query):
          return f"sudo -u postgres psql -d pbx -tAc {shlex.quote(query)}"

      def sql(query):
          return server.succeed(psql(query)).strip()

      for image in ["${kamailio}", "${media}", "${freeswitch}"]:
          server.succeed(f"podman load -i {image}")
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
          "--interface=pub/${serverIP} --interface=priv/${serverIP} --port-min=20000 --port-max=20199"
      )
      server.succeed(
          container + "--name kamailio -v /run/test-kamailio:/run/kamailio -v /run/test-tls:/secrets/tls:ro "
          "-v /var/spool/pbx:/var/spool/pbx "
          + database + "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
          "-e KAM_SIP_IP=${serverIP} -e KAM_PUBLIC_IP=${serverIP} -e KAM_DID_IPS=${providerIP},${providerRefreshIP} "
          # The first FreeSWITCH never answers, and the client answers only while it plays a
          # refusing one, so every feature call must reach a live one. Idle instances tie, and the
          # last-listed one takes the call.
          "-e KAM_FREESWITCH_IPS=192.0.2.9,${serverIP},${server2IP},${clientIP} -e KAM_TRUNK_TOKEN=vm-trunk-token "
          "-e TELEPHONY_URL=${services.TELEPHONY_URL} -e INTERNAL_TOKEN=${services.INTERNAL_TOKEN} "
          "-e PSTN_US_HOST=${providerIP}:6000 -e PSTN_US_USERNAME=vendor-user -e PSTN_US_PASSWORD=vendor-pass "
          "-e PSTN_INTL_HOST=${providerIP}:6001 ${kamailio.imageRef}"
      )
      server2.succeed("podman load -i ${freeswitch}")
      # Each FreeSWITCH host, its address, and where it reaches Telephony.
      freeswitches = {server: "${serverIP}", server2: "${server2IP}"}
      for machine, address in freeswitches.items():
          telephony = "127.0.0.1" if machine is server else "${serverIP}"
          machine.succeed(
              container + "--name freeswitch --tmpfs /tmp:mode=1777 "
              # The console log is block-buffered; a log file shows the latest steps on failure.
              "-v ${logfileConfig}:/etc/pbx-freeswitch/autoload_configs/logfile.conf.xml:ro "
              "-v ${httapiDebug}:/etc/pbx-freeswitch/autoload_configs/httapi.conf.xml:ro "
              "-v /var/lib/freeswitch-test/run:/run/freeswitch "
              "-v /var/lib/freeswitch-test/state:/var/lib/freeswitch "
              "-v /var/lib/freeswitch-test/log:/var/log/freeswitch "
              "-v /var/spool/pbx:/var/spool/pbx "
              "-v /etc/freeswitch-test-password:/secrets/esl-password:ro "
              "-e FS_EVENT_SOCKET_PASSWORD_FILE=/secrets/esl-password -e FS_XML_CURL_PASSWORD=vm-xml-password "
              f"-e SIP_REALM=pbx.test -e FS_SIP_IP={address} -e FS_SIP_PORT=5080 "
              "-e FS_KAMAILIO_IP=${serverIP} -e FS_TRUNK_TOKEN=vm-trunk-token "
              f"-e FS_XML_CURL_URL=http://{telephony}:3000/internal/freeswitch/xml ${freeswitch.imageRef}"
          )
      server.wait_for_open_port(9900, addr="127.0.0.1")
      server.wait_for_open_port(5060, addr="${serverIP}", timeout=timedelta(seconds=60))
      cli = "podman exec freeswitch fs_cli -p " + shlex.quote('vm-test<&"password') + " -x "
      kamcmd = "podman exec kamailio kamcmd -s unix:/run/kamailio/kamailio_ctl "

      def dispatcher():
          """Each FreeSWITCH address's dispatcher flags and the calls Kamailio counts on it."""
          state: dict[str, dict[str, str]] = {}
          uri = ""
          for line in server.succeed(kamcmd + "dispatcher.list").splitlines():
              key, _, value = line.strip().partition(": ")
              if key == "URI":
                  uri = re.sub(r"^sip:|:5080$", "", value)
                  state[uri] = {}
              elif key in ("FLAGS", "DLGLOAD") and uri:
                  state[uri][key] = value
          return state

      def in_rotation(address, flags):
          """Waits until Kamailio's probes set this FreeSWITCH's dispatcher flags."""
          server.wait_until_succeeds(
              kamcmd + f"dispatcher.list | grep -A1 'URI: sip:{address}:5080' | grep -q 'FLAGS: {flags}'",
              timeout=30,
          )

      for machine, address in freeswitches.items():
          machine.wait_for_open_port(8021, timeout=timedelta(seconds=60))
          machine.wait_until_succeeds(cli + "'sofia status' | grep -q 'internal.*RUNNING'", timeout=60)
          # Kamailio routes feature calls once its probes find FreeSWITCH answering.
          in_rotation(address, "AP")
      with subtest("FreeSWITCH runs unprivileged"):
          assert server.succeed("podman inspect --format '{{.Config.User}}' freeswitch").strip() == "1000:1000"
          server.succeed(cli + "'module_exists mod_xml_curl' | grep -qx true")
      # Dialplan steps appear in the container log if a call fails.
      for machine in freeswitches:
          machine.succeed(cli + "'fsctl loglevel info'")
          machine.succeed(cli + "'load mod_logfile'")

      def calls_in(machine):
          """Calls Kamailio has handed to this FreeSWITCH."""
          status = machine.succeed(cli + "'sofia status profile internal'")
          count = re.search(r"^CALLS-IN\s+(\d+)", status, re.MULTILINE)
          assert count, status
          return int(count[1])

      def channels(machine):
          count = re.search(r"(\d+) total", machine.succeed(cli + "'show channels count'"))
          assert count
          return int(count[1])

      call = (
          "python3 ${./run.py} ${serverIP} ${../sip/register.py} ${../sip/register.xml} "
          "{caller} ${../kamailio/calls/callee.xml} ${../sipp/busy.xml} "
      )
      direct = call.format(caller="${../kamailio/calls/caller.xml}")
      # The caller (caller_a, extension 102) never registers, so calling 102 reaches its voicemail.
      mailbox = "00000000-0000-4000-8000-000000000002"
      messages = f"SELECT folder FROM calls_media.voicemail_messages WHERE mailbox_id = '{mailbox}'"

      def idle():
          server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
          for machine in freeswitches:
              machine.wait_until_succeeds(cli + "'show calls count' | grep -qx '0 total.'")

      def held(expected):
          """Waits until each FreeSWITCH holds the given number of channels."""
          for machine, count in expected.items():
              machine.wait_until_succeeds(cli + f"'show channels count' | grep -qx '{count} total.'", timeout=30)

      fast = call.format(caller="${fastCaller}") + "104"
      client.succeed(
          "mkdir -p /tmp/long && cd /tmp/long && cp ${longDeposit} long.xml && "
          "python3 -c 'import sys; sys.stdout.buffer.write(bytes([0] * 8 + [128] * 8) * 1500)' > tone.ulaw"
      )

      def long_call(name, port, media_port):
          """Deposits a 100 s voicemail; the driver waits for a shell's background jobs, so the
          call runs as its own unit."""
          client.succeed(
              f"systemd-run --unit={name} -p WorkingDirectory=/tmp/long ${pkgs.runtimeShell} -c '"
              "${pkgs.sipp}/bin/sipp ${serverIP}:5060 -sf long.xml -s 102 -au caller_a -ap vm-phone-password "
              f"-key from_user caller_a -p {port} -mp {media_port} -m 1 -l 1 -timeout 150s -nostdin -trace_err "
              f">{name}.log 2>&1; echo $? >{name}.exit'"
          )

      try:
          for name, arguments in [
              ("an extension forwarding to a ring group rings its member", direct + "105"),
              ("an extension call rings every registered phone and the first answer wins", direct + "101 --ringing ${../kamailio/calls/cancel.xml}"),
              ("a DID routed to a menu routes a digit to an extension", call.format(caller="${./did-caller.xml}") + "+16315550100 --source ${providerIP} --did-refresh ${./did-refresh.py} ${providerRefreshIP}"),
              ("a busy extension forwards to its busy target", direct + "103 --busy phone_c"),
              ("an offline extension forwards to its no-answer target", direct + "104"),
          ]:
              with subtest(name):
                  client.succeed(arguments)
                  idle()
          with subtest("a menu's hangup reaches a DID caller behind the provider's proxy"):
              client.succeed("python3 ${./did-proxied-hangup.py} ${serverIP} ${providerIP} +16315550100")
              idle()
          with subtest("an offline extension without a forward takes a voicemail"):
              client.succeed(call.format(caller="${./deposit-caller.xml}") + "102 --no-callee")
              idle()
              # The uploader waits for the file to settle before delivering it.
              server.wait_until_succeeds(f"[ \"$({psql(messages)})\" = new ]", timeout=120)
          with subtest("*98 plays the caller's new message and 3 deletes it"):
              # Capture two seconds of PCMU before the silent caller sends its first digit.
              client.succeed("tcpdump -ni eth1 'udp dst port 8000 and (udp[9] & 127) = 0' >/tmp/voicemail-rtp.log 2>&1 & echo $! >/tmp/voicemail-rtp.pid")
              try:
                  client.wait_until_succeeds("grep -q 'listening on eth1' /tmp/voicemail-rtp.log", timeout=10)
                  client.succeed(call.format(caller="${./check-caller.xml}") + "'*98' --no-callee")
              finally:
                  client.execute("grep -q 'packets captured' /tmp/voicemail-rtp.log || kill -INT $(cat /tmp/voicemail-rtp.pid) 2>/dev/null")
                  capture = client.succeed("cat /tmp/voicemail-rtp.log")
                  print(capture)
              packets = re.search(r"(\d+) packets captured", capture)
              assert packets and int(packets[1]) >= 100, capture
              idle()
              accounting = "SELECT caller || '|' || direction || '|' || extension_id::text FROM calls_media.call_legs WHERE callee = '*98' ORDER BY started_at DESC LIMIT 1"
              server.wait_until_succeeds(f"[ \"$({psql(accounting)})\" = '102|internal|{mailbox}' ]")
              deleted = sql(f"SELECT deleted_at IS NOT NULL AND asset_id IS NULL FROM calls_media.voicemail_messages WHERE mailbox_id = '{mailbox}'")
              assert deleted == "t", deleted
          with subtest("FreeSWITCH legs reach Telephony's call accounting"):
              server.wait_until_succeeds(f"[ $({psql('SELECT count(*) FROM telephony.outbox')}) -gt 0 ]", timeout=60)
          with subtest("a direct call the database misses reaches call accounting through the spool"):
              sql("REVOKE INSERT ON telephony.kamailio_cdrs FROM pbx_kamailio")
              try:
                  client.succeed(direct + "101")
                  idle()
              finally:
                  sql("GRANT INSERT ON telephony.kamailio_cdrs TO pbx_kamailio")
              # Kamailio rotates its spool file within about 70 s; the uploader then waits 30 s.
              kamailio_legs = "SELECT count(*) FROM telephony.outbox WHERE payload->>'source' = 'kamailio'"
              server.wait_until_succeeds(f"[ $({psql(kamailio_legs)}) -eq 1 ]", timeout=180)
          with subtest("a recording business records an answered extension call"):
              sql(
                  "INSERT INTO telephony.billing_accounts (business_id, status, recording, revision) "
                  "VALUES ('10000000-0000-4000-8000-000000000001', 'active', true, 1)"
              )
              client.succeed(direct + "101")
              idle()
              server.wait_until_succeeds(f"[ $({psql('SELECT count(*) FROM calls_media.call_recordings')}) -eq 1 ]", timeout=120)
          with subtest("a forward to an external number reaches the PSTN vendor as a billable leg"):
              # Needs the active billing account from the previous subtest.
              client.succeed(direct + "106 --vendor-source ${providerIP} --vendor ${./vendor.xml}")
              idle()
              pstn = "SELECT payload->>'vendor', payload->>'did', payload->>'callee' FROM telephony.outbox WHERE payload->>'external' = 'true'"
              server.wait_until_succeeds(f"[ \"$({psql(pstn)})\" = 'us|+16315550100|+12125551234' ]", timeout=60)
              # FreeSWITCH's own leg to the forward target names whom it rang.
              forward_leg = "SELECT payload->>'outcome' FROM telephony.outbox WHERE payload->>'source' = 'freeswitch' AND payload->>'callee' = '+12125551234'"
              server.wait_until_succeeds(f"{psql(forward_leg)} | grep -qx answered", timeout=60)
              # The vendor leg has no destination URI; a failed media policy would reuse the
              # transport of whatever message the worker handled before.
              server.fail("podman logs kamailio 2>&1 | grep -E 'invalid uri|expression evaluation failed'")
          with subtest("an extension's external call goes through FreeSWITCH, so it can be transferred"):
              client.succeed(direct + "2125551234 --vendor-source ${providerIP} --vendor ${./vendor.xml}")
              idle()
              # Kamailio presents the extension number as the caller, so the forwarded call's vendor
              # leg above and this one both name 102.
              dialed = "SELECT count(*) FROM telephony.outbox WHERE payload->>'external' = 'true' AND payload->>'caller' = '102' AND payload->>'direction' = 'outgoing'"
              server.wait_until_succeeds(f"[ \"$({psql(dialed)})\" = 2 ]", timeout=60)
          with subtest("FreeSWITCH answers holds and resumes promptly and stops hold music on resume"):
              client.succeed(call.format(caller="${./hold-caller.xml}") + "2125551234 --vendor-source ${providerIP} --vendor ${./vendor.xml}")
              idle()
          with subtest("an external call survives FreeSWITCH retransmitting while Kamailio awaits routing"):
              # Every packet to Telephony waits 600 ms, so Kamailio's routing request outlasts
              # FreeSWITCH's 500 ms INVITE retransmission; the vendor's challenge must still be answered.
              server.succeed(
                  "tc qdisc add dev lo root handle 1: prio && "
                  "tc qdisc add dev lo parent 1:3 handle 30: netem delay 600ms && "
                  "tc filter add dev lo parent 1:0 protocol ip prio 3 u32 match ip dport 3000 0xffff flowid 1:3"
              )
              try:
                  client.succeed(direct + "2125551234 --vendor-source ${providerIP} --vendor ${./vendor.xml}")
                  idle()
              finally:
                  server.succeed("tc qdisc del dev lo root")
          with subtest("the vendor hangs up from another port than it answered from"):
              client.succeed(direct + "2125551234 --vendor-source ${providerIP} --vendor ${./vendor-hangup.xml} --vendor-bye ${./vendor-bye.py}")
              idle()
          with subtest("an external call the business may not make is recorded as blocked"):
              # Canada is on the international vendor's deck; the business has no add-on.
              client.execute(direct + "12045550100 --no-callee")
              idle()
              blocked = "SELECT payload->>'callee', payload->>'external' FROM telephony.outbox WHERE payload->>'outcome' = 'blocked' AND payload->>'source' = 'kamailio'"
              server.wait_until_succeeds(f"[ \"$({psql(blocked)})\" = '+12045550100|false' ]", timeout=60)
              # FreeSWITCH's leg for the same call is blocked too.
              caller_leg = "SELECT payload->>'outcome' FROM telephony.outbox WHERE payload->>'source' = 'freeswitch' AND payload->>'callee' = '12045550100'"
              server.wait_until_succeeds(f"{psql(caller_leg)} | grep -qx blocked", timeout=60)
          with subtest("an answered call through FreeSWITCH blind-transfers to another extension"):
              client.succeed(call.format(caller="${./transfer-caller.xml}") + "105 --transfer ${./transferor.xml}")
              idle()
          with subtest("a FreeSWITCH that refuses a call passes it to the next instance"):
              client.succeed("touch /tmp/refused && systemd-run --unit refusing-freeswitch python3 ${./refusing-freeswitch.py} ${clientIP} /tmp/refused")
              # A DID call goes to FreeSWITCH from Kamailio's request route; a busy extension's call
              # moves there from a failure route.
              for refused, arguments in enumerate([
                  call.format(caller="${./did-caller.xml}") + "+16315550100 --source ${providerIP} --did-refresh ${./did-refresh.py} ${providerRefreshIP}",
                  direct + "103 --busy phone_c",
              ], 1):
                  # A refusal keeps the instance out of new calls until its next probe.
                  in_rotation("${clientIP}", "AP")
                  client.succeed(arguments)
                  idle()
                  assert int(client.succeed("wc -l </tmp/refused")) == refused
              client.succeed("systemctl stop refusing-freeswitch")
              in_rotation("${clientIP}", "IP")
          with subtest("Kamailio records how long it takes to relay or answer INVITEs and REGISTERs"):
              metrics = server.succeed("curl -sf http://${serverIP}:9494/metrics")
              for method in ["INVITE", "REGISTER"]:
                  count = re.search(rf'^kamailio_sip_handling_seconds_count{{method="{method}"}} (\d+)', metrics, re.MULTILINE)
                  assert count and int(count[1]) > 0, metrics
                  within = re.search(rf'^kamailio_sip_handling_seconds_bucket{{method="{method}", le="2.000000"}} (\d+)', metrics, re.MULTILINE)
                  assert within and int(within[1]) > 0, metrics
          idle()
          assert all(destination["DLGLOAD"] == "0" for destination in dispatcher().values()), dispatcher()
          voicemails = "SELECT count(*) FROM calls_media.audio_assets WHERE kind = 'voicemail'"
          voicemails_before = int(sql(voicemails))
          with subtest("feature calls go to the FreeSWITCH with the fewest calls"):
              long_call("long-1", 7100, 8400)
              first = None
              for _ in range(30):
                  busy = [machine for machine in freeswitches if channels(machine) == 1]
                  if busy:
                      first = busy[0]
                      break
                  time.sleep(1)
              assert first, "The first long call reached no FreeSWITCH"
              second = server2 if first is server else server
              long_call("long-2", 7200, 8500)
              held({first: 1, second: 1})
              loads = dispatcher()
              print(loads)
              assert loads[freeswitches[first]]["DLGLOAD"] == "1" and loads[freeswitches[second]]["DLGLOAD"] == "1", loads
          with subtest("a full FreeSWITCH leaves rotation until it has room"):
              request = "python3 ${./fs-request.py} "
              second.succeed(cli + "'fsctl max_sessions 1'")
              try:
                  in_rotation(freeswitches[second], "IP")
                  options = server.succeed(request + freeswitches[second] + " OPTIONS").strip()
                  assert options == "SIP/2.0 503 Maximum Calls In Progress | Retry-After: 300", options
                  before = {machine: calls_in(machine) for machine in freeswitches}
                  client.succeed(fast)
                  held({first: 1, second: 1})
                  assert calls_in(first) - before[first] == 1 and calls_in(second) == before[second]
              finally:
                  second.succeed(cli + "'fsctl max_sessions 1500'")
              in_rotation(freeswitches[second], "AP")
          with subtest("a draining FreeSWITCH keeps its call while new calls go to another instance"):
              first.succeed(
                  "systemd-run --unit=drain --setenv=PATH=/run/current-system/sw/bin ${pkgs.runtimeShell} -c '"
                  "podman exec freeswitch freeswitch-drain >/tmp/drain.log 2>&1; echo $? >/tmp/drain.exit'"
              )
              request = "python3 ${./fs-request.py} " + freeswitches[first] + " "
              # Probes see the pause first; then the same probe, sent by hand, shows the reply.
              in_rotation(freeswitches[first], "IP")
              print(first.execute("cat /tmp/drain.log")[1])
              options = ""
              for _ in range(10):
                  status, options = server.execute(request + "OPTIONS 2>&1")
                  print(status, repr(options))
                  if options.strip() == "SIP/2.0 503 Maximum Calls In Progress | Retry-After: 300":
                      break
                  time.sleep(1)
              assert options.strip() == "SIP/2.0 503 Maximum Calls In Progress | Retry-After: 300", options
              # A paused FreeSWITCH refuses an INVITE before it creates a channel, so the dialplan
              # never runs; Kamailio fails over on exactly this reply.
              invite = server.succeed(request + "INVITE").strip().splitlines()
              assert invite[-1] == "SIP/2.0 503 Maximum Calls In Progress | Retry-After: 300", invite
              held({first: 1})
              before = {machine: calls_in(machine) for machine in freeswitches}
              for _ in range(4):
                  client.succeed(fast)
                  held({first: 1, second: 1})
              in_rotation(freeswitches[first], "IP")
              assert calls_in(second) - before[second] == 4 and calls_in(first) == before[first]
              # The long call is still up, so the drain still waits.
              first.fail("test -e /tmp/drain.exit")
              client.wait_until_succeeds("test -e /tmp/long/long-1.exit", timeout=120)
              ended = time.monotonic()
              first.wait_until_succeeds("test -e /tmp/drain.exit", timeout=30)
              drained = time.monotonic() - ended
              print(first.succeed("cat /tmp/drain.log"))
              print(f"drain exited {drained:.1f} s after the call ended")
              client.wait_until_succeeds("test -e /tmp/long/long-2.exit", timeout=60)
              for name in ["long-1", "long-2"]:
                  assert client.succeed(f"cat /tmp/long/{name}.exit").strip() == "0", client.succeed(f"cat /tmp/long/{name}.log")
              assert first.succeed("cat /tmp/drain.exit").strip() == "0"
              assert drained <= 5, drained
              # Both whole messages reached voicemail: media kept flowing through the drain.
              server.wait_until_succeeds(f"[ $({psql(voicemails)}) -ge {voicemails_before + 2} ]", timeout=120)
              durations = sql("SELECT duration_ms FROM calls_media.audio_assets WHERE kind = 'voicemail' ORDER BY created_at DESC LIMIT 2").split()
              assert all(int(duration) >= 85000 for duration in durations), durations
              first.succeed(cli + "'fsctl resume inbound'")
              in_rotation(freeswitches[first], "AP")
              idle()
              # Every call that ended took its count with it.
              assert all(destination["DLGLOAD"] == "0" for destination in dispatcher().values()), dispatcher()
          with subtest("containers stop cleanly"):
              server2.succeed("podman stop --time 30 freeswitch")
              assert server2.succeed("podman inspect --format '{{.State.ExitCode}}' freeswitch").strip() == "0"
              for name in ["freeswitch", "kamailio"]:
                  server.succeed(f"podman stop --time 30 {name}")
                  assert server.succeed(f"podman inspect --format '{{{{.State.ExitCode}}}}' {name}").strip() == "0"
      except Exception:
          print(server.execute(kamcmd + "dispatcher.list")[1])
          for name, lines in [("kamailio", 80), ("freeswitch", 200), ("rtpengine", 40)]:
              print(server.execute(f"podman logs --tail {lines} {name}")[1])
          print(server2.execute("podman logs --tail 100 freeswitch")[1])
          print(server2.execute("tail -n 300 /var/lib/freeswitch-test/log/freeswitch.log")[1])
          print(client.execute("tail -n 40 /tmp/long/*.log")[1])
          for machine in freeswitches:
              print(machine.execute("cat /tmp/drain.log /tmp/drain.exit")[1])
          for unit in ["telephony", "calls-media", "spool-uploader"]:
              print(server.execute(f"journalctl -u {unit} --no-pager -n 40")[1])
          print(server.execute("find /var/spool/pbx")[1])
          print(server.execute("tail -n 600 /var/lib/freeswitch-test/log/freeswitch.log")[1])
          raise
    '';
  }
)
