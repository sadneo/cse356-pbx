{ pkgs, lib }:

let
  image = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  python = pkgs.python3.withPackages (ps: [ ps.websockets ]);
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
    clientIP = config.nodes.client.networking.primaryIPAddress;
    # The edge node's own address, distinct from the SIP address it serves.
    nodeIP = "192.168.1.30";
    metricsFirewall =
      port:
      import ../../nixos/platform/metrics-firewall.nix {
        inherit lib port;
        sources = [ clientIP ];
      };
  in
  {
    name = "kamailio-listeners";
    nodes.server = {
      virtualisation = {
        cores = 2;
        memorySize = 1024;
        diskSize = 4096;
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
        allowedTCPPorts = [
          5060
          5061
          8443
          # Open only to show RTPEngine's own HTTP listener is bound to loopback.
          9910
        ];
        extraCommands = metricsFirewall 9494 + metricsFirewall 9901;
      };
      environment.systemPackages = [
        pkgs.openssl
        pkgs.netcat
        pkgs.curl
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
      pkgs.curl
      pkgs.netcat
      pkgs.openssl
      pkgs.sipp
      python
    ];
    # phone_t's port also admits the edge node it did not register with. In production both edge
    # nodes send from one virtual address, so a phone's NAT mapping covers either.
    nodes.client.networking.firewall.allowedUDPPorts = [
      8100
      6006
    ];

    testScript = ''
      import re
      from datetime import timedelta

      def transport_status(machine, url, options=""):
          # curl exits 7 when the connection is refused and 28 when the firewall drops it.
          return machine.execute(f"curl -s -o /dev/null --max-time 3 {options} {url}")[0]

      def http_status(machine, url, options=""):
          return machine.succeed("curl -s -o /dev/null -w '%{http_code}' --max-time 5 " + options + " " + url)

      def metric(text, series):
          match = re.search(rf"^{re.escape(series)}(?:\{{\}})? (\S+)", text, re.M)
          assert match, f"{series} missing from:\n{text}"
          return float(match.group(1))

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
      server.succeed("${image.stream} | podman load")
      server.succeed("${media.stream} | podman load")
      server.succeed("ip addr add ${nodeIP}/24 dev eth1")
      server.succeed("podman run -d --name rtpengine --network host --read-only --cap-drop ALL --security-opt no-new-privileges ${media.imageRef} ${lib.escapeShellArgs media.defaultArgs} --interface=pub/${serverIP} --interface=priv/${serverIP} --port-min=20000 --port-max=20199")
      server.wait_for_open_port(9900, addr="127.0.0.1")
      server.succeed("podman run -d --name rtpengine-metrics --network host --read-only --cap-drop ALL --security-opt no-new-privileges -e HOST_IP=${nodeIP} --entrypoint ${media.metricsProxy}/bin/rtpengine-metrics ${media.imageRef}")
      server.wait_for_open_port(9901, addr="${nodeIP}")
      # No FreeSWITCH listens at KAM_FREESWITCH_IP, so diverted calls time out.
      database = (
          "-e KAM_DATABASE_URL=postgres://pbx_kamailio@127.0.0.1:5432/pbx -e PGPASSWORD=vm-test-database-password "
          "-e TELEPHONY_URL=http://127.0.0.1:3000 -e INTERNAL_TOKEN=vm-internal-token "
          "-e PSTN_US_HOST=192.0.2.2:5060 -e PSTN_INTL_HOST=192.0.2.3:5060 "
          "-e KAM_FREESWITCH_IP=${serverIP} -e KAM_TRUNK_TOKEN=vm-trunk-token "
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
              "-e KAM_SIP_IP=127.0.0.1 -e KAM_PUBLIC_IP=127.0.0.1 -e KAM_DID_IP=192.0.2.1 ${image.imageRef} 2>&1"
          )
          assert "HTTPS origin" in output, output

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
                  "-e KAM_SIP_IP=${serverIP} -e KAM_PUBLIC_IP=${serverIP} -e KAM_NODE_IP=${nodeIP} -e KAM_DID_IP=192.0.2.1 ${image.imageRef}"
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

          with subtest("Kamailio serves metrics on the node address only"):
              scrape = client.succeed("curl -sf --max-time 5 http://${nodeIP}:9494/metrics")
              print(scrape)
              total = metric(scrape, "kamailio_shmem_total_size")
              assert 0 < metric(scrape, "kamailio_shmem_used_size") < total <= 512 * 1024 * 1024, scrape
              # The scrape's own connection is open.
              assert metric(scrape, "kamailio_tcp_current_opened_connections") >= 1, scrape
              assert metric(scrape, "kamailio_usrloc_location_contacts") >= 1, scrape
              assert http_status(client, "http://${nodeIP}:9494/") == "404"
              assert http_status(client, "http://${nodeIP}:9494/metrics", "-X POST") == "404"
              assert transport_status(client, "http://${serverIP}:9494/metrics") == 7
              # The host firewall drops other sources.
              client.succeed("ip addr add 192.168.1.41/24 dev eth1")
              assert transport_status(client, "http://${nodeIP}:9494/metrics", "--interface 192.168.1.41") == 28
              client.succeed("ip addr del 192.168.1.41/24 dev eth1")
              assert http_status(client, "https://${serverIP}:8443/metrics", "-k") == "403"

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

          with subtest("direct calls leave one call record per dialog"):
              # Answered and cancelled dialogs. Busy and offline calls divert to FreeSWITCH, which
              # reports them; rejected requests never create a dialog.
              records = server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT sip_code, answered_at IS NOT NULL, caller, callee FROM telephony.kamailio_cdrs ORDER BY sip_code, caller\"").split()
              assert records.count("200|t|102|101") == 11, records
              assert "487|f|102|101" in records, records
              assert len(records) == 12, records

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
                  f"-e KAM_SIP_IP={peer} -e KAM_PUBLIC_IP={peer} -e KAM_DID_IP=192.0.2.1 "
                  "-e KAM_DMQ_NOTIFY=sip:${nodeIP}:5090 ${image.imageRef}"
              )
              server.wait_for_open_port(5060, addr=peer, timeout=timedelta(seconds=60))
              client.wait_until_succeeds(f"python3 ${./calls/run.py} {peer} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} caller_a phone_t 6006 200 --target 105 --registered", timeout=60)
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              # Registered on the peer while both run, then called through the first node.
              client.succeed(calls + f"caller_a phone_t 6006 200 --target 105 --register-address {peer}")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              server.succeed("podman stop --time 30 kamailio-peer")

          with subtest("RTP traverses the relay and recovers after media packet loss"):
              server.succeed("iptables -I INPUT -p udp --dport 20000:20199 -j DROP")
              try:
                  client.succeed(calls + "caller_a phone_a 6000 200 --rtp-failure")
              finally:
                  server.succeed("iptables -D INPUT -p udp --dport 20000:20199 -j DROP")
              client.succeed(calls + "caller_a phone_a 6000 200")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")

          with subtest("RTPEngine metrics leave the node only through the GET /metrics proxy"):
              scrape = client.succeed("curl -sf --max-time 5 http://${nodeIP}:9901/metrics")
              print(scrape)
              assert "# TYPE rtpengine_sessions gauge" in scrape, scrape
              assert "# TYPE rtpengine_packets_total counter" in scrape, scrape
              assert metric(scrape, 'rtpengine_sessions{type="own"}') == 0, scrape
              assert metric(scrape, 'rtpengine_packets_total{type="userspace"}') > 0, scrape
              # RTPEngine's listener also serves call control; the proxy refuses all of it.
              server.succeed("curl -sf http://127.0.0.1:9910/cli/list+totals")
              ng_plain = "-X POST -H 'Content-Type: application/json' --data '{\"command\":\"ping\"}'"
              assert "pong" in server.succeed(f"curl -sf {ng_plain} http://127.0.0.1:9910/ng-plain")
              websocket = (
                  "-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' "
                  "-H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "
              )
              refused = []
              for path, options in [
                  ("/metrics", "-I"),
                  ("/metrics", "-X POST --data x"),
                  ("/metrics", "-X GET --data x"),
                  ("/metrics", websocket + "-H 'Sec-WebSocket-Protocol: ng.rtpengine.com'"),
                  ("/", websocket + "-H 'Sec-WebSocket-Protocol: cli.rtpengine.com'"),
                  ("/ping", ""),
                  ("/cli/list+totals", ""),
                  ("/cli", "-X POST -H 'Content-Type: text/plain' --data 'list totals'"),
                  ("/ng", "-X POST -H 'Content-Type: application/x-rtpengine-ng' --data 'c1 d7:command4:pinge'"),
                  ("/ng-plain", ng_plain),
                  ("/metrics", "-H 'Transfer-Encoding: chunked' --data x"),
                  ("/", "--request-target http://${nodeIP}:9901/metrics"),
                  ("//metrics", "--path-as-is"),
                  ("/%6detrics", ""),
                  ("/metrics/../cli/list+totals", "--path-as-is"),
              ]:
                  status = http_status(client, f"http://${nodeIP}:9901{path}", options)
                  if status != "403":
                      refused.append(f"{path} {options}: {status}")
              assert http_status(client, "http://${nodeIP}:9901/metrics?x=1") == "200"
              # HTTP/2 bodies need no length header; the proxy speaks HTTP/1 only.
              for options in ["", "--data x"]:
                  output = client.execute(f"curl -s --max-time 5 --http2-prior-knowledge {options} http://${nodeIP}:9901/metrics")[1]
                  if "rtpengine_" in output:
                      refused.append(f"HTTP/2 {options}: served metrics")
              # Each pipelined request is checked on its own, and never reaches RTPEngine as part of another.
              pipelined = client.succeed(
                  "printf 'GET /metrics HTTP/1.1\\r\\nHost: m\\r\\n\\r\\n"
                  "GET /cli/list+totals HTTP/1.1\\r\\nHost: m\\r\\nConnection: close\\r\\n\\r\\n' "
                  "| nc -w 5 ${nodeIP} 9901"
              )
              statuses = re.findall(r"^HTTP/1\.1 (\d+)", pipelined, re.M)
              if statuses != ["200", "403"]:
                  refused.append(f"pipelined: {statuses}")
              assert not refused, refused
              listeners = server.succeed("ss -Hltn 'sport = :9910'").split()
              assert [field for field in listeners if field.endswith(":9910")] == ["127.0.0.1:9910"], listeners
              # Only the proxy listens off loopback, and only on the node address.
              assert transport_status(client, "http://${serverIP}:9901/metrics") == 7
              for address in ["${serverIP}", "${nodeIP}"]:
                  assert transport_status(client, f"http://{address}:9910/metrics") == 7
              client.succeed("ip addr add 192.168.1.41/24 dev eth1")
              assert transport_status(client, "http://${nodeIP}:9901/metrics", "--interface 192.168.1.41") == 28
              client.succeed("ip addr del 192.168.1.41/24 dev eth1")

          with subtest("disabled destinations and failed media service reject new calls"):
              server.succeed("sudo -u postgres psql -d pbx -c \"UPDATE telephony.sip_directory SET enabled=false WHERE sip_username='phone_a'\"")
              client.succeed(calls + "caller_a phone_a 6000 404")
              server.succeed("podman stop rtpengine")
              client.succeed(calls + "caller_b phone_b 6002 503")
              # A failed collection is an error, never an empty scrape.
              assert http_status(client, "http://${nodeIP}:9901/metrics") == "503"

          with subtest("untracked requests cannot turn the edge into an open relay"):
              client.succeed("sipp ${serverIP}:5060 -sf ${./calls/untracked.xml} -m 1 -l 1 -timeout 10s -nostdin")

          with subtest("edge stops cleanly"):
              server.succeed("podman stop --time 30 kamailio")
              assert server.succeed("podman inspect --format '{{.State.ExitCode}}' kamailio").strip() == "0"
      except Exception:
          print(server.execute("podman logs kamailio"))
          print(server.execute("podman logs kamailio-peer"))
          print(server.execute("podman logs rtpengine"))
          print(server.execute("podman logs rtpengine-metrics"))
          print(server.execute("ss -lntup"))
          raise
    '';
  }
)
