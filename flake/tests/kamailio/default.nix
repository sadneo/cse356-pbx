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
      import re
      import time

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
      server.succeed("podman run -d --name rtpengine --network host --read-only --cap-drop ALL --security-opt no-new-privileges ${media.imageRef} ${lib.escapeShellArgs media.defaultArgs} --interface=pub/${serverIP} --interface=priv/${serverIP} --port-min=20000 --port-max=20199")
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
              client.succeed(register + "phone_a vm-phone-password --local-port 5098")
              client.succeed(register + "phone_b vm-phone-password")
              client.succeed(register + "phone_a wrong-password --expected 401")
              client.succeed(register + "unknown vm-phone-password --expected 401")
              client.succeed(register + "phone_a vm-phone-password --aor phone_b --expected 403")
              client.succeed(register + "phone_a vm-phone-password --from-user phone_b --expected 403")
              # SIPp closes its stream connections; both UDP contacts remain durable.
              server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc \"SELECT count(*) FROM kamailio.location WHERE username='phone_a'\")\" = 2", timeout=90)
              contacts = "2"
              server.fail("PGPASSWORD=vm-test-database-password psql -h 127.0.0.1 -U pbx_kamailio -d pbx -c 'SELECT * FROM telephony.sip_directory'")
              server.fail("PGPASSWORD=vm-test-database-password psql -h 127.0.0.1 -U pbx_kamailio -d pbx -c 'DELETE FROM telephony.kamailio_subscriber'")

          with subtest("SIP traffic is mirrored to the HEP capture server"):
              server.wait_until_succeeds("grep -a -q HEP3 /tmp/hep", timeout=10)
              server.succeed("grep -a -q 'REGISTER sip:pbx.test' /tmp/hep")
              server.succeed("grep -a -q 'SIP/2.0 401' /tmp/hep")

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
              def ruids(node):
                  return re.findall(r"Ruid: (\S+)", server.succeed(f"podman exec {node} kamcmd -s unix:/run/kamailio/kamailio_ctl ul.dump"))
              # phone_t has no contacts left by other subtests. Registered on the first node before the
              # peer starts, so the peer gets it both from the database and from the DMQ sync. Repeated
              # because the two loads race.
              failures = []
              for iteration in range(20):
                  if iteration:
                      # An ended call's dialog row outlives a stop that follows the call too closely
                      # (delayed dialog storage), and later takeovers would find it.
                      server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc 'SELECT count(*) FROM kamailio.dialog')\" = 0", timeout=15)
                      server.succeed("podman stop --time 30 kamailio-peer && podman rm kamailio-peer")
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
                  server.wait_until_succeeds("podman exec kamailio-peer kamcmd -s unix:/run/kamailio/kamailio_ctl ul.dump | grep -q 'AoR: phone_t@'", timeout=60)
                  # The callee fails on a second INVITE branch, so the call reaches the phone once.
                  status, output = client.execute(f"python3 ${./calls/run.py} {peer} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} caller_a phone_t 6006 200 --target 105 --registered 2>&1")
                  server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
                  for node in ["kamailio", "kamailio-peer"]:
                      found = ruids(node)
                      if len(found) != len(set(found)):
                          failures.append(f"iteration {iteration}: {node} holds a contact twice: {found}")
                  if status != 0:
                      failures.append(f"iteration {iteration}: call through the peer failed: {output[-2000:]}")
              print(f"DUPRATE {len({failure.split(':')[0] for failure in failures})}/20")
              assert not failures, "\n".join(failures)
              # Registered on the peer while both run, then called through the first node.
              client.succeed(calls + f"caller_a phone_t 6006 200 --target 105 --register-address {peer}")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")

          nodes = ["test-kamailio", "test-kamailio-peer"]

          def kamcmd(directory, command):
              return server.succeed(f"${image.kamailio}/sbin/kamcmd -s unix:/run/{directory}/kamailio_ctl {command}")

          def phone_contacts(command="ul.dump", routable=False):
              # One round trip observes both edges, keeping observation delay out of the deadlines.
              dumps = server.succeed(" && echo EDGE && ".join(
                  f"${image.kamailio}/sbin/kamcmd -s unix:/run/{directory}/kamailio_ctl {command}" for directory in nodes
              )).split("EDGE\n")
              # A removed contact stays listed as "deleted" until that edge's next cleanup tick.
              return [
                  [address for address, expires in re.findall(r"Address: (sip:phone_t@\S+)\s+Expires: (\S+)", dump) if not (routable and expires == "deleted")]
                  for dump in dumps
              ]

          def wait_for_contacts(expected, deadline, message="", command="ul.dump", routable=False):
              while phone_contacts(command, routable) != expected:
                  assert time.monotonic() < deadline, f"{message}{phone_contacts(command, routable)}"
                  time.sleep(0.05)
              remaining = deadline - time.monotonic()
              assert remaining > 0, f"{message}deadline passed"
              print(f"Contacts settled {remaining:.2f} s before the deadline: {expected}")
              return time.monotonic()

          def start_phone(name, address, transport, options=""):
              directory = f"/run/{name}"
              client.succeed(f"systemd-run --unit={name} python3 ${./connections.py} {address} {transport} {directory} {options}")
              client.wait_until_succeeds(f"test -f {directory}/a")
              return directory, client.succeed(f"cat {directory}/a").strip()

          def slow_timer(signal):
              """Signals the first edge's slow timer process, which runs usrloc's cleanup timer."""
              [pid] = re.findall(r"PID: (\d+)\s+DSC: slow timer", kamcmd("test-kamailio", "core.psx"))
              hosts = dict(line.split() for line in server.succeed("podman top kamailio pid hpid").splitlines()[1:])
              server.succeed(f"kill -{signal} {hosts[pid]}")

          # Counts DMQ contact removals between the edges, in either direction.
          removals = "OUTPUT -p udp --dport 5090 -m string --algo bm --string '{\"action\":2,' -m comment --comment dmq-removals"

          def removals_sent():
              return int(re.findall(r"^\s*(\d+)\s+\d+.*dmq-removals", server.succeed("iptables -nvxL OUTPUT"), re.M)[0])

          def wait_for_removal(closed_at, message):
              # The usrloc timer runs every second, so routing stops after about one tick and listing
              # after the peer's next tick. The 5 s bound absorbs a stalled ul.dump poll on a loaded
              # builder.
              unroutable = wait_for_contacts([[], []], closed_at + 5, f"{message} still routable: ", routable=True)
              gone = wait_for_contacts([[], []], closed_at + 5, f"{message} remains: ")
              print(f"{message}: unroutable after {unroutable - closed_at:.2f} s, gone after {gone - closed_at:.2f} s")

          def lifecycle(address, transport, lookup=False):
              unit = f"cleanup-{address}-{transport}" + ("-lookup" if lookup else "")
              directory, a = start_phone(unit, address, transport)
              wait_for_contacts([[a], [a]], time.monotonic() + 5)
              # Foreign contacts must outlive several local cleanup ticks while A is open.
              time.sleep(2)
              assert phone_contacts() == [[a], [a]], phone_contacts()
              if lookup:
                  server.succeed(f"iptables -I {removals}")
                  # A held timer lets the call's lookup find the lost connection before cleanup does.
                  slow_timer("STOP")
              closed_at = time.monotonic()
              client.succeed(f"touch {directory}/close")
              if lookup:
                  try:
                      client.wait_until_succeeds(f"test -f {directory}/closed")
                      client.succeed("sipp ${serverIP}:5060 -sf ${./calls/lookup.xml} -s 105 -au caller_a -ap vm-phone-password -p 7001 -m 1 -l 1 -timeout 10s -nostdin")
                      owner = re.findall(r"Address: (sip:phone_t@\S+)\s+Expires: (\S+)", kamcmd("test-kamailio", "ul.dump"))
                      assert owner == [(a, "deleted")], owner
                  finally:
                      slow_timer("CONT")
              wait_for_removal(closed_at, "Closed A before B registers")
              if lookup:
                  # Later cleanup ticks must not repeat the removal, and the peer must not echo it.
                  time.sleep(3)
                  sent = removals_sent()
                  server.succeed(f"iptables -D {removals}")
                  assert sent == 1, f"DMQ removals sent: {sent}"
              client.succeed(f"test -f {directory}/closed; test ! -f {directory}/b; touch {directory}/reconnect")
              # A phone that failed to reconnect never writes b; fail fast instead of the 900 s default.
              client.wait_until_succeeds(f"test -f {directory}/b", timeout=120)
              b = client.succeed(f"cat {directory}/b").strip()
              assert a != b, (a, b)
              wait_for_contacts([[b], [b]], time.monotonic() + 2)
              client.succeed(f"python3 ${./calls/run.py} {address} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} caller_a phone_t 6006 603 --target 105 --registered")
              client.wait_until_succeeds(f"test -f {directory}/passed")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              closed_at = time.monotonic()
              client.succeed(f"touch {directory}/finish")
              wait_for_removal(closed_at, "Closed B")
              client.wait_until_fails(f"systemctl is-active --quiet {unit}")
              client.succeed(f"systemctl show {unit} -p ExecMainStatus | grep -qx ExecMainStatus=0")

          with subtest("lost-connection-drops-contact"):
              for node in ["kamailio", "kamailio-peer"]:
                  server.succeed(f"podman exec {node} kamcmd -s unix:/run/kamailio/kamailio_ctl ul.rm location phone_t@pbx.test")
              for address in ["${serverIP}", peer]:
                  for transport in ["tcp", "tls", "wss"]:
                      lifecycle(address, transport)

          with subtest("lookup-before-cleanup-drops-peer-contact"):
              lifecycle("${serverIP}", "tcp", lookup=True)

          with subtest("failed-contact-deletes-retry"):
              location = "sudo -u postgres psql -d pbx -Atc \"SELECT contact FROM kamailio.location WHERE username='phone_t' ORDER BY contact\""
              lookups = "ul.lookup location phone_t@pbx.test"
              denied_writes = lambda: int(server.succeed("journalctl -u postgresql -o cat | grep -c 'permission denied for table location' || true"))
              client.succeed(register + "phone_t vm-phone-password --local-port 6006")
              deadline = time.monotonic() + 5
              while any(len(contacts) != 1 for contacts in phone_contacts()):
                  assert time.monotonic() < deadline, phone_contacts()
                  time.sleep(0.05)
              live = phone_contacts()[0][0]
              _, a = start_phone("database-retry", "${serverIP}", "tcp")
              both = sorted([live, a])
              deadline = time.monotonic() + 5
              while [sorted(contacts) for contacts in phone_contacts()] != [both, both] or server.succeed(location).split() != both:
                  assert time.monotonic() < deadline, (phone_contacts(), server.succeed(location))
                  time.sleep(0.05)
              # The peer also writes its copy, so both edges need the database delete.
              time.sleep(2)
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'REVOKE DELETE ON kamailio.location FROM pbx_kamailio'")
              try:
                  server.fail("PGPASSWORD=vm-test-database-password psql -h 127.0.0.1 -U pbx_kamailio -d pbx -v ON_ERROR_STOP=1 -c 'DELETE FROM kamailio.location WHERE false'")
                  server.succeed(f"iptables -I {removals}")
                  before = denied_writes()
                  closed_at = time.monotonic()
                  client.succeed("touch /run/database-retry/close")
                  # One timer tick; 5 s absorbs a stalled poll (see wait_for_removal).
                  unroutable = wait_for_contacts([[live], [live]], closed_at + 5, "Closed A remains in lookups: ", lookups)
                  print(f"Closed A unroutable after {unroutable - closed_at:.2f} s")
                  # Retries back off (1, 2, 4, 8 s, ...), so 20 s of outage costs each edge about five
                  # attempts instead of one per timer tick.
                  time.sleep(closed_at + 20 - time.monotonic())
                  attempts = denied_writes() - before
                  assert 2 <= attempts <= 12, f"Failed delete attempts by both edges: {attempts}"
                  # A is still an expired entry with its row in place.
                  assert [sorted(contacts) for contacts in phone_contacts()] == [both, both], phone_contacts()
                  assert phone_contacts(lookups) == [[live], [live]], phone_contacts(lookups)
                  assert server.succeed(location).split() == both, server.succeed(location)
              finally:
                  server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'GRANT DELETE ON kamailio.location TO pbx_kamailio'")
              # The next retry comes at most 30 s (the backoff cap) after the last failure.
              wait_for_contacts([[live], [live]], time.monotonic() + 35)
              assert server.succeed(location).split() == [live], server.succeed(location)
              # Retries neither repeat the removal nor make the peer echo it.
              sent = removals_sent()
              server.succeed(f"iptables -D {removals}")
              assert sent == 1, f"DMQ removals sent: {sent}"
              client.succeed("systemctl stop database-retry")
              server.succeed("podman restart kamailio-peer")
              server.wait_for_open_port(5060, addr=peer, timeout=timedelta(seconds=60))
              # Startup loads the database and synchronizes from the first edge; neither brings A back.
              wait_for_contacts([[live], [live]], time.monotonic() + 30)
              assert server.succeed(location).split() == [live], server.succeed(location)

          with subtest("failed-contact-writes-back-off"):
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'REVOKE INSERT, UPDATE ON kamailio.location FROM pbx_kamailio'")
              try:
                  before = denied_writes()
                  started_at = time.monotonic()
                  _, a = start_phone("write-retry", "${serverIP}", "tcp")
                  # Inserts back off like deletes: 20 s of failures cost each edge about five attempts.
                  while time.monotonic() < started_at + 20:
                      held = phone_contacts(lookups)
                      assert all(a in contacts for contacts in held), held
                      time.sleep(0.5)
                  attempts = denied_writes() - before
                  print(f"Failed contact writes by both edges in 20 s: {attempts}")
                  assert 2 <= attempts <= 12, f"Failed write attempts by both edges: {attempts}"
              finally:
                  server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c 'GRANT INSERT, UPDATE ON kamailio.location TO pbx_kamailio'")
              server.wait_until_succeeds(f"{location} | grep -qxF '{a}'", timeout=35)
              client.succeed("systemctl stop write-retry")
              wait_for_contacts([[live], [live]], time.monotonic() + 5)

              # Review Focus 1: an unreachable database (packets dropped) must not delay REGISTER.
              # Only the usrloc timers' connections are cut; authentication keeps its own.
              def timer_database_ports(container, directory):
                  [pid] = re.findall(r"PID: (\d+)\s+DSC: slow timer", kamcmd(directory, "core.psx"))
                  hosts = dict(line.split() for line in server.succeed(f"podman top {container} pid hpid").splitlines()[1:])
                  sockets = server.succeed("ss -tnpH state established dst 127.0.0.1:5432")
                  return re.findall(rf"127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:5432\s.*pid={hosts[pid]},", sockets)

              ports = timer_database_ports("kamailio", "test-kamailio") + timer_database_ports("kamailio-peer", "test-kamailio-peer")
              assert ports, server.succeed("ss -tnpH dst 127.0.0.1:5432")
              # New connections are dropped too, so a reconnecting timer stays cut off.
              cut = [f"OUTPUT -p tcp -d 127.0.0.1 --dport 5432 --sport {port} -j DROP" for port in ports]
              cut.append("OUTPUT -p tcp -d 127.0.0.1 --dport 5432 --syn -j DROP")
              latencies = []
              for rule in cut:
                  server.succeed(f"iptables -I {rule}")
              cut_at = time.monotonic()
              try:
                  for index in range(5):
                      time.sleep(max(0, cut_at + 4 * index - time.monotonic()))
                      sent_at = time.monotonic()
                      client.succeed(register + f"phone_t vm-phone-password --local-port {6011 + index} --timeout 20")
                      latencies.append(time.monotonic() - sent_at)
                  print(f"REGISTER latency while the database is unreachable: {[round(latency, 2) for latency in latencies]}")
                  # A failed write holds its hash slot's lock for its query timeouts and reconnects:
                  # about 6 s per failed write, about 12 s for a process's first upsert after it
                  # starts (db_postgres also looks up the table's constraint). These REGISTERs all go
                  # to the first edge, whose lookup is done, so a REGISTER waits for at most one
                  # failed write (about 6.2 s plus SIPp's 0.8 s); two in a row would exceed 10 s.
                  assert max(latencies) < 10, latencies
                  time.sleep(max(0, cut_at + 20 - time.monotonic()))
              finally:
                  for rule in cut:
                      server.succeed(f"iptables -D {rule}")
              server.wait_until_succeeds(f"test \"$({location} | grep -c ':601[1-5];')\" = 5", timeout=40)
              for node in ["kamailio", "kamailio-peer"]:
                  server.succeed(f"podman exec {node} kamcmd -s unix:/run/kamailio/kamailio_ctl ul.rm location phone_t@pbx.test")
              wait_for_contacts([[], []], time.monotonic() + 2, "Removed contacts still routable: ", routable=True)
              # A stored contact leaves memory with its database delete, which waits out the
              # backoff left by the outage (at most 30 s).
              wait_for_contacts([[], []], time.monotonic() + 35)
              # A contact whose write failed during the cut can leave memory as unstored while a row
              # for it exists. Such rows are listed for the record and cleared; later subtests need none.
              leftover = server.succeed("sudo -u postgres psql -d pbx -Atc \"SELECT ruid, contact, callid, expires, last_modified FROM kamailio.location WHERE username='phone_t'\"").strip().splitlines()
              print(f"LEFTOVER ROWS {len(leftover)}: {' ; '.join(leftover)}")
              # Only contacts registered during the cut can have such a row; any other row would be a
              # stored contact that left memory without its delete.
              assert all(re.search(r"\|sip:phone_t@[^|]*:601[1-5];", row) for row in leftover), leftover
              server.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \"DELETE FROM kamailio.location WHERE username='phone_t'\"")

          with subtest("failing-contact-write-holds-back-none"):
              users = ["phone_t", "caller_a", "caller_b", "phone_f", "phone_b"]
              rows = "sudo -u postgres psql -d pbx -Atc \"SELECT contact FROM kamailio.location WHERE username IN ('" + "','".join(users) + "') ORDER BY contact\""
              plain = "Contact: <sip:[service]@[local_ip]:[local_port];transport=[transport]>"
              # location.instance holds 255 characters, so every write of this contact fails.
              long = "<urn:x:" + "a" * 300 + ">"
              # Both edges write again once the part 2 outage's backoff has run out.
              client.succeed(register + "phone_t vm-phone-password --local-port 6029")
              server.wait_until_succeeds(f"{rows} | grep -q ':6029;'", timeout=40)
              client.succeed("cat > /tmp/long-instance.xml <<'XML'\n" + open("${../sip/register.xml}").read().replace(plain, f"{plain};+sip.instance=\"{long}\"") + "XML")
              client.succeed("python3 ${../sip/register.py} ${serverIP} /tmp/long-instance.xml phone_t vm-phone-password --local-port 6030")
              # phone_t contacts registered after the bad one follow it in the timer's walk; contacts
              # of other users land in other hash slots.
              good = [("phone_t", 6031 + index) for index in range(4)] + [(user, 6035 + index) for index, user in enumerate(users[1:])]
              for user, port in good:
                  client.succeed(register + f"{user} vm-phone-password --local-port {port}")
              written_at = time.monotonic()
              deadline = written_at + 15
              while True:
                  stored = server.succeed(rows)
                  if all(f":{port};" in stored for _, port in good):
                      break
                  assert time.monotonic() < deadline, f"Contacts held back by a failing write: {stored}"
                  time.sleep(0.5)
              print(f"Contacts behind a failing write stored after {time.monotonic() - written_at:.2f} s")
              assert ":6030;" not in stored, stored
              assert any(":6030;" in contact for contact in phone_contacts()[0]), phone_contacts()
              for user in users:
                  for node in ["kamailio", "kamailio-peer"]:
                      server.succeed(f"podman exec {node} kamcmd -s unix:/run/kamailio/kamailio_ctl ul.rm location {user}@pbx.test")
              server.wait_until_succeeds(f"test -z \"$({rows})\"", timeout=40)
              wait_for_contacts([[], []], time.monotonic() + 5)

          with subtest("udp-contacts-survive-edge-restart"):
              client.succeed(register + "phone_t vm-phone-password --local-port 6006")
              deadline = time.monotonic() + 5
              while any(len(contacts) != 1 for contacts in phone_contacts()):
                  assert time.monotonic() < deadline, phone_contacts()
                  time.sleep(0.05)
              server.succeed("podman restart kamailio")
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=timedelta(seconds=60))
              dump = server.succeed("podman exec kamailio-peer kamcmd -s unix:/run/kamailio/kamailio_ctl ul.dump")
              assert re.search(r"Address: sip:phone_t@[^\s]*:6006", dump), dump
              client.succeed(f"python3 ${./calls/run.py} {peer} ${./calls} ${../sip/register.py} ${../sip/register.xml} ${../sipp/busy.xml} caller_a phone_t 6006 200 --target 105 --registered")
              server.wait_until_succeeds("echo 'list numsessions' | nc -N 127.0.0.1 9900 | grep -qx 'Current sessions total: 0'")
              server.wait_until_succeeds("test \"$(sudo -u postgres psql -d pbx -Atc 'SELECT count(*) FROM kamailio.dialog')\" = 0", timeout=15)
              server.succeed("podman stop --time 30 kamailio-peer")

          def edge_holds(contact):
              """Whether the first edge has the contact and the TCP connection from its port."""
              port = re.findall(r":(\d+);", contact)[0]
              connections = re.findall(r"src_port: (\d+)", kamcmd("test-kamailio", "core.tcp_list"))
              return contact in kamcmd("test-kamailio", "ul.dump"), port in connections

          with subtest("crlf-keepalive-not-idle"):
              # Registers once, then only sends CRLF keepalives.
              _, crlf = start_phone("crlf-keepalive", "${serverIP}", "tls", "--crlf 30 --expires 600")
              time.sleep(120)
              assert edge_holds(crlf) == (True, True), edge_holds(crlf)
              # The phone received every pong.
              client.succeed("systemctl is-active --quiet crlf-keepalive")
              client.succeed("systemctl stop crlf-keepalive")

          # Keepalive timing under test.
          kamailio_cfg = open("${../../images/kamailio/kamailio.cfg}").read()
          idle, intvl = (int(re.findall(rf"^tcp_{name}=(\d+)$", kamailio_cfg, re.M)[0]) for name in ["keepidle", "keepintvl"])

          with subtest("lost-keepalive-probe-keeps-phone"):
              _, silent = start_phone("lost-probe", "${serverIP}", "tls")
              registered_at = time.monotonic()
              port = re.findall(r":(\d+);", silent)[0]
              assert edge_holds(silent) == (True, True), edge_holds(silent)
              rules = [f"INPUT -p tcp -s ${serverIP} --sport 5061 --dport {port} -j DROP", f"OUTPUT -p tcp -d ${serverIP} --dport 5061 --sport {port} -j DROP"]
              # The first keepalive probe and its answer are lost; the next one gets through.
              time.sleep(registered_at + idle - 5 - time.monotonic())
              for rule in rules:
                  client.succeed(f"iptables -I {rule}")
              try:
                  time.sleep(registered_at + idle + 5 - time.monotonic())
              finally:
                  for rule in rules:
                      client.succeed(f"iptables -D {rule}")
              time.sleep(registered_at + idle + 2 * intvl + 5 - time.monotonic())
              try:
                  assert edge_holds(silent) == (True, True), edge_holds(silent)
              finally:
                  client.succeed("systemctl stop lost-probe")

          with subtest("dead-peer-detected"):
              _, dead = start_phone("dead-peer", "${serverIP}", "tls")
              port = re.findall(r":(\d+);", dead)[0]
              assert edge_holds(dead) == (True, True), edge_holds(dead)
              # The phone's link disappears without a FIN or reset.
              rules = [f"INPUT -p tcp -s ${serverIP} --sport 5061 --dport {port} -j DROP", f"OUTPUT -p tcp -d ${serverIP} --dport 5061 --sport {port} -j DROP"]
              for rule in rules:
                  client.succeed(f"iptables -I {rule}")
              dropped_at = time.monotonic()
              try:
                  while edge_holds(dead) != (False, False):
                      # The kernel resets the connection at the first keepalive probe after
                      # tcp_send_timeout (TCP_USER_TIMEOUT) has passed without an answer.
                      assert time.monotonic() < dropped_at + idle + 3 * intvl + 15, f"Dead peer remains: {edge_holds(dead)}"
                      time.sleep(1)
                  print(f"Dead peer removed {time.monotonic() - dropped_at:.0f} s after its link dropped")
              finally:
                  client.succeed("systemctl stop dead-peer")
                  for rule in rules:
                      client.succeed(f"iptables -D {rule}")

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
              # phone_b last registered in the tenant-local calls, more than its 300 s registration
              # ago once the DMQ restart loop ran, so it registers again to stay reachable.
              client.succeed(register + "phone_b vm-phone-password --local-port 6002")
              server.succeed("podman stop rtpengine")
              client.succeed(calls + "caller_b phone_b 6002 503")

          with subtest("untracked requests cannot turn the edge into an open relay"):
              client.succeed("sipp ${serverIP}:5060 -sf ${./calls/untracked.xml} -m 1 -l 1 -timeout 10s -nostdin")

          with subtest("edge stops cleanly"):
              server.succeed("podman stop --time 30 kamailio")
              assert server.succeed("podman inspect --format '{{.State.ExitCode}}' kamailio").strip() == "0"
      except Exception:
          print(client.execute("journalctl -u 'cleanup-*' --no-pager"))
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
