{ pkgs, lib }:

let
  image = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  python = pkgs.python3.withPackages (ps: [ ps.websockets ]);
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
  mediaArgs = lib.remove "--table=-1" media.defaultArgs ++ media.kernelArgs;
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "kamailio-listeners";
    nodes.server = { config, ... }: {
      imports = [ ../podman.nix ];
      boot.extraModulePackages = [
        (config.boot.kernelPackages.callPackage ../../packages/rtpengine/kernel-module.nix {
          rtpengine = media.daemon;
        })
      ];
      boot.kernelModules = [ "nft_rtpengine" ];
      virtualisation = {
        cores = 2;
        memorySize = 2048;
        diskSize = 4096;
      };
      networking.firewall = {
        allowedUDPPorts = [ 5060 ];
        allowedUDPPortRanges = [
          {
            from = 20000;
            to = 20199;
          }
        ];
        allowedTCPPorts = [
          5060
          5061
          8443
        ];
      };
      environment.systemPackages = [
        pkgs.openssl
        pkgs.netcat
        pkgs.curl
        pkgs.socat
      ];
      services.postgresql = {
        enable = true;
        package = pkgs.postgresql_18;
        authentication = lib.mkForce ''
          local all all peer
          host all all 127.0.0.1/32 scram-sha-256
        '';
        ensureDatabases = [ "pbx" ];
      };
    };
    nodes.client.environment.systemPackages = [
      pkgs.openssl
      pkgs.sipp
      python
    ];
    # phone_t's port also admits the edge node it did not register with. In production both edge
    # nodes send from one virtual address, so a phone's NAT mapping covers either.
    nodes.client.networking.firewall.allowedUDPPorts = [
      8100
      6006
      6008
    ];

    testScript = ''
      from datetime import timedelta

      start_all()
      server.wait_for_unit("multi-user.target")
      client.wait_for_unit("multi-user.target")
      server.wait_for_unit("postgresql.service")
      server.succeed(
          "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
          "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-telephony-password'; "
          "CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-test-database-password'; "
          "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony; "
          "CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio\""
      )
      for step in ["--migrate", "--configure-kamailio"]:
          server.succeed(
              "DATABASE_URL=postgres://pbx_telephony:vm-telephony-password@127.0.0.1/pbx "
              f"${lib.getExe telephony} {step}"
          )
      server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${./database.sql}")
      server.succeed("podman load -i ${image}")
      server.succeed("podman load -i ${media}")
      server.succeed("podman run -d --name rtpengine --network host --read-only --user 0 --cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges ${media.imageRef} ${lib.escapeShellArgs mediaArgs} --interface=pub/${serverIP} --interface=priv/${serverIP} --port-min=20000 --port-max=20199")
      server.wait_for_open_port(9900, addr="127.0.0.1")
      # No FreeSWITCH answers at KAM_FREESWITCH_IPS, so diverted calls end with their own status.
      database = (
          "-e KAM_DATABASE_URL=postgres://pbx_kamailio@127.0.0.1:5432/pbx -e PGPASSWORD=vm-test-database-password "
          "-e TELEPHONY_URL=http://127.0.0.1:3000 -e INTERNAL_TOKEN=vm-internal-token "
          "-e PSTN_US_HOST=192.0.2.2:5060 -e PSTN_INTL_HOST=192.0.2.3:5060 "
          "-e KAM_FREESWITCH_IPS=${serverIP} -e KAM_TRUNK_TOKEN=vm-trunk-token "
      )
      for _ in range(2):
          server.succeed(f"podman run --rm --network host {database}${image.imageRef} --migrate")
      server.succeed("mkdir -p /run/test-tls")
      server.succeed(
          "openssl req -x509 -newkey rsa:2048 -nodes -days 1 "
          "-subj /CN=pbx.test -addext subjectAltName=DNS:pbx.test "
          "-keyout /run/test-tls/tls.key -out /run/test-tls/tls.crt"
      )
      # Disposable test key, readable by the unprivileged container.
      server.succeed("chmod 0644 /run/test-tls/tls.key")
      server.succeed("install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio /run/test-spool")
      client.succeed("cat > /run/test-ca.crt <<'CERT'\n" + server.succeed("cat /run/test-tls/tls.crt") + "CERT")
      client.succeed(
          "openssl req -x509 -newkey rsa:2048 -nodes -days 1 "
          "-subj /CN=sipp.test -keyout /run/client.key -out /run/client.crt"
      )

      with subtest("missing runtime configuration fails closed"):
          output = server.fail("podman run --rm --network none ${image.imageRef} 2>&1")
          assert "KAM_DATABASE_URL" in output, output
          output = server.fail(
              "podman run --rm --network none " + database +
              "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=http://untrusted.test "
              "-e KAM_SIP_IP=127.0.0.1 -e KAM_PUBLIC_IP=127.0.0.1 -e KAM_DID_IPS=192.0.2.1 ${image.imageRef} 2>&1"
          )
          assert "HTTPS origin" in output, output

      # Stands in for Homer's HEP listener.
      server.succeed("systemd-run --unit hep-capture socat -u UDP-RECV:9060,bind=127.0.0.1 OPEN:/tmp/hep,creat,append")
      try:
          with subtest("unprivileged read-only edge starts on its fixed address"):
              server.succeed(
                  "podman run -d --name kamailio --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  "-v /run/test-kamailio:/run/kamailio "
                  "-v /run/test-spool:/var/spool/pbx "
                  "-v /run/test-tls:/secrets/tls:ro "
                  + database +
                  "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
                  "-e KAM_SIP_IP=${serverIP} -e KAM_PUBLIC_IP=${serverIP} -e KAM_DID_IPS=192.0.2.1 "
                  "-e KAM_HEP_ADDRESS=127.0.0.1:9060 ${image.imageRef}"
              )
              for port in [5060, 5061, 8443]:
                  server.wait_for_open_port(port, addr="${serverIP}", timeout=timedelta(seconds=60))

          with subtest("remote SIPp clients reach UDP, TCP, and TLS listeners"):
              for transport, port in [("u1", 5060), ("t1", 5060), ("l1", 5061)]:
                  tls = " -tls_cert /run/client.crt -tls_key /run/client.key" if transport == "l1" else ""
                  client.succeed(
                      f"sipp ${serverIP}:{port} -sf ${../sip/listeners.xml} "
                      f"-t {transport} -m 1 -l 1 -timeout 10s -nostdin{tls}"
                  )

          with subtest("browser WSS verifies TLS, origins, and authentication challenges"):
              client.succeed("python3 ${../sip/websocket.py} ${serverIP} /run/test-ca.crt")

          register = "python3 ${../sip/register.py} ${serverIP} ${../sip/register.xml} "
          with subtest("digest authentication binds both identities and stores multiple contacts"):
              for transport in ["u1", "t1", "l1"]:
                  client.succeed(register + f"phone_a vm-phone-password --transport {transport} --certificate /run/client.crt --key /run/client.key")
              client.succeed(register + "phone_b vm-phone-password")
              client.succeed(register + "phone_a wrong-password --expected 401")
              client.succeed(register + "unknown vm-phone-password --expected 401")
              client.succeed(register + "phone_a vm-phone-password --aor phone_b --expected 403")
              client.succeed(register + "phone_a vm-phone-password --from-user phone_b --expected 403")
              # Contacts reach the database on usrloc's timer.
              server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc \"SELECT count(*) FROM kamailio.location WHERE username='phone_a'\")\" = 3", timeout=90)
              contacts = "3"
              server.fail("PGPASSWORD=vm-test-database-password psql -h 127.0.0.1 -U pbx_kamailio -d pbx -c 'SELECT * FROM telephony.sip_directory'")
              server.fail("PGPASSWORD=vm-test-database-password psql -h 127.0.0.1 -U pbx_kamailio -d pbx -c 'DELETE FROM telephony.kamailio_subscriber'")

          with subtest("SIP traffic except registrations is mirrored to the HEP capture server"):
              server.wait_until_succeeds("grep -a -q HEP3 /tmp/hep", timeout=10)
              server.succeed("grep -a -q 'OPTIONS sip:' /tmp/hep")
              server.succeed("grep -a -q 'SIP/2.0 407' /tmp/hep")
              server.fail("grep -a -q 'REGISTER sip:' /tmp/hep")
              server.fail("grep -a -q 'CSeq: [0-9]* REGISTER' /tmp/hep")

          with subtest("disable changes apply before another registration can be accepted"):
              server.succeed("sudo -u postgres psql -d pbx -c \"UPDATE telephony.sip_directory SET enabled=false WHERE sip_username='phone_a'\"")
              client.succeed(register + "phone_a vm-phone-password --expected 401")

          with subtest("process replacement retains committed contact storage"):
              server.succeed("podman restart kamailio")
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=timedelta(seconds=60))
              assert server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT count(*) FROM kamailio.location WHERE username='phone_a'\"").strip() == contacts
              client.succeed(register + "phone_b vm-phone-password")

          with subtest("slow database writes do not delay registrations"):
              # Longer than db_postgres's timeout, so a synchronous write would fail the REGISTER.
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -v delay=4 -f ${./delayed-registration.sql}")
              client.succeed(register + "phone_b vm-phone-password --local-port 5099")
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'DROP TRIGGER delay_registration ON kamailio.location'")
              client.succeed(register + "phone_b vm-phone-password")

          with subtest("tenant-local calls answer, reject, cancel, transcode, and release media"):
              # Stopping writes Kamailio's in-memory contacts out, so the delete leaves none to reload.
              server.succeed("podman stop kamailio")
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'UPDATE telephony.sip_directory SET enabled=true; DELETE FROM kamailio.location'")
              server.succeed("podman start kamailio")
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=timedelta(seconds=60))
              calls = "python3 ${./calls/run.py} ${serverIP} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} "
              for arguments in [
                  "caller_a phone_a 6000 200",
                  "caller_b phone_b 6002 200",
                  "caller_a phone_a 6000 486",
                  "caller_a phone_a 6000 487",
                  # Unanswered phones on either transport stop ringing at the no-answer timeout.
                  "caller_a phone_a 6000 408 --no-answer",
                  "caller_a phone_a 6000 408 --no-answer --callee-tls",
                  "caller_a phone_a 6000 404 --target 103",
                  "caller_a phone_a 6000 404 --target phone_b",
                  "caller_a phone_a 6000 480 --target 102",
                  "caller_a phone_a 6000 403 --from-user phone_b",
                  "caller_a phone_a 6000 200 --transport t1",
                  "caller_a phone_a 6000 200 --g723",
                  "caller_a phone_a 6000 200 --callee-g723",
                  "caller_a phone_a 6000 200 --callee-srtp",
                  "caller_a phone_a 6000 200 --opus",
                  "caller_a phone_a 6000 200 --reinvite",
                  "caller_a phone_a 6000 200 --reinvite --callee-srtp",
                  "caller_a phone_a 6000 200 --opus --reinvite",
                  "caller_a phone_a 6000 200 --opus --reinvite --callee-srtp",
              ]:
                  client.succeed(calls + arguments)
                  server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              # The PCMU calls need no transcoding, so the kernel module relays their media.
              logs = server.succeed("podman logs rtpengine 2>&1")
              assert "Kernelizing media stream" in logs, logs
              assert "KERNEL FORWARDING" not in logs and "NFTABLES" not in logs, logs

          with subtest("direct calls leave one call record per dialog"):
              # Answered and cancelled dialogs. Busy and offline calls divert to FreeSWITCH, which
              # reports them; rejected requests never create a dialog.
              records = server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT sip_code, answered_at IS NOT NULL, caller, callee FROM telephony.kamailio_cdrs ORDER BY sip_code, caller\"").split()
              assert records.count("200|t|102|101") == 11, records
              assert "487|f|102|101" in records, records
              assert len(records) == 12, records

          with subtest("a quote in the phone's Call-ID is stored as text in the call record"):
              import shlex
              # Escaped with a backslash, the quote would end the SQL string and run the rest.
              call_id = "cdr-quote-'||current_user||'\\@pbx.test"
              others = "sudo -u postgres psql -d pbx -Atc \"SELECT count(*), md5(string_agg(c::text, ',' ORDER BY id)) FROM telephony.kamailio_cdrs c WHERE call_id NOT LIKE 'cdr-quote-%'\""
              before = server.succeed(others)
              client.succeed(calls + "caller_a phone_a 6000 200 --call-id " + shlex.quote(call_id))
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              quoted = server.wait_until_succeeds("sudo -u postgres psql -d pbx -Atc \"SELECT call_id, caller, callee, sip_code FROM telephony.kamailio_cdrs WHERE call_id LIKE 'cdr-quote-%'\" | grep .", timeout=10).strip()
              assert quoted == f"{call_id}|102|101|200", quoted
              assert server.succeed(others) == before, before

          with subtest("RTP from a source other than the call's peer stays out of the call"):
              import re
              client.succeed(calls + "caller_a phone_a 6000 200 --stray-rtp")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              # The caller sends from port 8000 and the callee echoes everything back, so the relay
              # sends the caller what it received from it. Forwarded stray packets, and their
              # echoes, add at least 100 to the packets it sends.
              stats = re.findall(r"<> +\S+:8000 *, SSRC \w+, in (\d+) p, .* out (\d+) p", server.succeed("podman logs rtpengine 2>&1"))
              received, sent = map(int, stats[-1])
              assert received > 300 and sent - received < 50, stats[-1]

          with subtest("metrics report registration, call, and capacity counters"):
              metrics = server.succeed("curl -sf http://${serverIP}:9494/metrics")
              values = dict(line.split()[:2] for line in metrics.splitlines() if line and not line.startswith("#"))
              assert int(values["kamailio_registrar_accepted_regs"]) >= 4, metrics
              assert int(values["kamailio_dialog_processed_dialogs"]) >= 12, metrics
              assert values["kamailio_dialog_active_dialogs"] == "0", metrics
              for name in ["kamailio_dialog_failed_dialogs", "kamailio_tmx_active_transactions", "kamailio_shmem_real_used_size", "kamailio_shmem_total_size", "kamailio_tcp_current_opened_connections", "kamailio_uptime"]:
                  assert name in values, metrics
              server.fail("curl -sf http://${serverIP}:9494/")
              server.fail("curl -sf http://${serverIP}:9494/other")

          with subtest("an attended transfer's Replaces INVITE reaches the consulted phone in the same business only"):
              client.succeed(calls + "caller_a phone_a 6000 200 --replaces phone_t")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              transferred = server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT caller, callee, sip_code FROM telephony.kamailio_cdrs WHERE caller = '105'\"").strip()
              assert transferred == "105|101|200", transferred
              client.succeed(calls + "caller_a phone_a 6000 200 --replaces caller_b --replaces-expected 403")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")

          with subtest("edge nodes share registrations over DMQ"):
              # A second edge node on its own address, sharing the database and relay.
              peer = "192.168.1.20"
              server.succeed(f"ip addr add {peer}/24 dev eth1")
              server.succeed("install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio-peer /run/test-spool-peer")
              # phone_t has no contacts left by other subtests. Registered on the first node before the
              # peer starts, so the peer copies it at startup.
              client.succeed(register + "phone_t vm-phone-password --local-port 6006")
              server.succeed(
                  "podman run -d --name kamailio-peer --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  "-v /run/test-kamailio-peer:/run/kamailio -v /run/test-spool-peer:/var/spool/pbx "
                  "-v /run/test-tls:/secrets/tls:ro " + database +
                  "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
                  f"-e KAM_SIP_IP={peer} -e KAM_PUBLIC_IP={peer} -e KAM_DID_IPS=192.0.2.1 "
                  "-e KAM_DMQ_NOTIFY=sip:${serverIP}:5090 ${image.imageRef}"
              )
              server.wait_for_open_port(5060, addr=peer, timeout=timedelta(seconds=60))
              client.wait_until_succeeds(f"python3 ${./calls/run.py} {peer} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} caller_a phone_t 6006 200 --target 105 --registered", timeout=60)
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              # Registered on the peer while both run, then called through the first node.
              client.succeed(calls + f"caller_a phone_t 6006 200 --target 105 --register-address {peer}")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              server.succeed("podman stop --time 30 kamailio-peer")

          # Edge nodes in production share one address that keepalived moves; each has its own node
          # address for DMQ and its dialog ids.
          shared = "192.168.1.30"

          def edge(name, node, mode="2"):
              server.succeed(f"install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio-{name} /run/test-spool-{name}")
              server.succeed(
                  f"podman run -d --name kamailio-{name} --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  f"-v /run/test-kamailio-{name}:/run/kamailio -v /run/test-spool-{name}:/var/spool/pbx "
                  "-v /run/test-tls:/secrets/tls:ro " + database +
                  "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test -e KAM_DID_IPS=192.0.2.1 "
                  f"-e KAM_SIP_IP={shared} -e KAM_PUBLIC_IP={shared} -e KAM_NODE_IP={node} "
                  f"-e KAM_DIALOG_DB_MODE={mode} ${image.imageRef}"
              )
              server.wait_for_open_port(5060, addr=shared, timeout=timedelta(seconds=60))

          with subtest("a peer edge node takes over a call in progress after the first node fails"):
              for address in [shared, "192.168.1.21", "192.168.1.22"]:
                  server.succeed(f"ip addr add {address}/24 dev eth1")
              edge("a", "192.168.1.21")
              # The callee holds the answered call once the second node has taken the address.
              client.succeed(
                  "(python3 ${./calls/run.py} 192.168.1.30 ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} "
                  "caller_b phone_f 6008 200 --target 106 --reinvite --takeover-pause 25; echo $? > /tmp/takeover.rc) "
                  "> /tmp/takeover.log 2>&1 &"
              )
              # Delayed mode stores the answered dialog within db_update_period.
              server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc 'SELECT count(*) FROM kamailio.dialog WHERE state = 4')\" = 1", timeout=30)
              server.succeed("podman kill --signal KILL kamailio-a")
              edge("b", "192.168.1.22")
              client.wait_until_succeeds("test -e /tmp/takeover.rc", timeout=60)
              assert client.succeed("cat /tmp/takeover.rc").strip() == "0", client.succeed("cat /tmp/takeover.log")
              record = server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT caller, callee, sip_code, answered_at IS NOT NULL FROM telephony.kamailio_cdrs WHERE callee = '106'\"").strip()
              assert record == "102|106|200|t", record
              server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc 'SELECT count(*) FROM kamailio.dialog')\" = 0", timeout=10)
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              server.succeed("podman stop --time 30 kamailio-b")

          with subtest("RTP traverses the relay and recovers after media packet loss"):
              server.succeed("iptables -I INPUT -p udp --dport 20000:20199 -j DROP")
              try:
                  client.succeed(calls + "caller_a phone_a 6000 200 --rtp-failure")
              finally:
                  server.succeed("iptables -D INPUT -p udp --dport 20000:20199 -j DROP")
              client.succeed(calls + "caller_a phone_a 6000 200")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")

          with subtest("disabled destinations and failed media service reject new calls"):
              server.succeed("sudo -u postgres psql -d pbx -c \"UPDATE telephony.sip_directory SET enabled=false WHERE sip_username='phone_a'\"")
              client.succeed(calls + "caller_a phone_a 6000 404")
              server.succeed("podman stop rtpengine")
              client.succeed(calls + "caller_b phone_b 6002 503")

          with subtest("untracked requests cannot turn the edge into an open relay"):
              client.succeed("sipp ${serverIP}:5060 -sf ${./calls/untracked.xml} -m 1 -l 1 -timeout 10s -nostdin")

          with subtest("edge stops cleanly"):
              server.succeed("podman stop --time 30 kamailio")
              assert server.succeed("podman inspect --format '{{.State.ExitCode}}' kamailio").strip() == "0"
      except Exception:
          print(server.execute("podman logs kamailio"))
          print(server.execute("podman logs kamailio-peer"))
          for name in ["a", "b"]:
              print(server.execute(f"podman logs kamailio-{name}"))
          print(client.execute("cat /tmp/takeover.log"))
          print(server.execute("podman logs rtpengine"))
          print(server.execute("ss -lntup"))
          raise
    '';
  }
)
