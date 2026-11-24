{
  pkgs,
  lib,
  stagingTools,
}:

let
  telephony = pkgs.callPackage ../../services/telephony/package.nix { };
  # Logs the fields SIPp reads from an injection file, one call per line. SIPp runs as a client
  # only when the scenario starts with a send, so each call sends a MESSAGE to itself.
  fields = pkgs.writeText "fields.xml" ''
    <?xml version="1.0" encoding="UTF-8"?>
    <scenario name="Print injected fields">
      <send><![CDATA[
        MESSAGE sip:[field2]@[remote_ip]:[remote_port] SIP/2.0
        Via: SIP/2.0/[transport] [local_ip]:[local_port];branch=[branch]
        From: <sip:[field0]@[local_ip]>;tag=[call_number]
        To: <sip:[field2]@[remote_ip]:[remote_port]>
        Call-ID: [call_id]
        CSeq: 1 MESSAGE
        Max-Forwards: 70
        Content-Length: 0

      ]]></send>
      <recv request="MESSAGE" timeout="5000"/>
      <nop><action><log message="[field0];[field1];[field2]"/></action></nop>
    </scenario>
  '';
  business = "10000000-0000-4000-8000-0000000000aa";
  # Plays the SIP edge for the smoke test's registrations: challenges, then accepts, a REGISTER
  # addressed to the staging realm.
  registrar = pkgs.writeText "registrar.xml" ''
    <?xml version="1.0" encoding="UTF-8"?>
    <scenario name="Stub registrar">
      <recv request="REGISTER">
        <action>
          <ereg regexp="^REGISTER sip:pbx-staging[.]test SIP/2.0" search_in="msg" check_it="true" assign_to="1"/>
        </action>
      </recv>
      <Reference variables="1"/>
      <send><![CDATA[
        SIP/2.0 401 Unauthorized
        [last_Via:]
        [last_From:]
        [last_To:];tag=registrar-[call_number]
        [last_Call-ID:]
        [last_CSeq:]
        WWW-Authenticate: Digest realm="pbx-staging.test", nonce="smoke"
        Content-Length: 0

      ]]></send>
      <recv request="REGISTER">
        <action>
          <ereg regexp="username=.load_0001." search_in="msg" check_it="true" assign_to="2"/>
        </action>
      </recv>
      <Reference variables="2"/>
      <send><![CDATA[
        SIP/2.0 200 OK
        [last_Via:]
        [last_From:]
        [last_To:];tag=registrar-[call_number]
        [last_Call-ID:]
        [last_CSeq:]
        Content-Length: 0

      ]]></send>
    </scenario>
  '';
  # Plays the SIP edge and the callee for call-direct: challenges the first INVITE, then answers.
  uas = pkgs.writeText "uas.xml" ''
    <?xml version="1.0" encoding="UTF-8"?>
    <scenario name="Challenge and answer">
      <recv request="INVITE"/>
      <send><![CDATA[
        SIP/2.0 407 Proxy Authentication Required
        [last_Via:]
        [last_From:]
        [last_To:];tag=uas-[call_number]
        [last_Call-ID:]
        [last_CSeq:]
        Proxy-Authenticate: Digest realm="${stagingTools.realm}", nonce="load"
        Content-Length: 0

      ]]></send>
      <recv request="ACK"/>
      <recv request="INVITE">
        <action>
          <ereg regexp="^INVITE sip:10[0-9][0-9]@${stagingTools.realm} " search_in="msg" check_it="true" assign_to="1"/>
          <ereg regexp="Proxy-Authorization: Digest username=.load_00[0-9][0-9]." search_in="msg" check_it="true" assign_to="2"/>
        </action>
      </recv>
      <Reference variables="1,2"/>
      <send><![CDATA[
        SIP/2.0 200 OK
        [last_Via:]
        [last_From:]
        [last_To:];tag=uas-[call_number]
        [last_Call-ID:]
        [last_CSeq:]
        Contact: <sip:uas@[local_ip]:[local_port]>
        Content-Type: application/sdp
        Content-Length: [len]

        v=0
        o=uas 1 1 IN IP4 [media_ip]
        s=-
        c=IN IP4 [media_ip]
        t=0 0
        m=audio [media_port] RTP/AVP 0
        a=rtpmap:0 PCMU/8000
      ]]></send>
      <recv request="ACK"/>
      <recv request="BYE"/>
      <send><![CDATA[
        SIP/2.0 200 OK
        [last_Via:]
        [last_From:]
        [last_To:]
        [last_Call-ID:]
        [last_CSeq:]
        Content-Length: 0

      ]]></send>
    </scenario>
  '';
  # Plays kubectl on the metrics node for pbx-report: names the VictoriaMetrics Service and answers
  # range queries through its proxy from the fixture in /tmp/metrics.json, keyed by query.
  kubectl = pkgs.writers.writePython3Bin "k3s" { flakeIgnore = [ "E501" ]; } ''
    import json
    import sys
    import urllib.parse

    arguments = sys.argv[1:]
    if "--raw" not in arguments:
        print("vmsingle-test")
        sys.exit()
    path, query = arguments[arguments.index("--raw") + 1].split("?", 1)
    assert path == "/api/v1/namespaces/pbx/services/vmsingle-test:8428/proxy/api/v1/query_range", path
    with open("/tmp/metrics.json") as fixture:
        result = json.load(fixture).get(urllib.parse.parse_qs(query)["query"][0], [])
    print(json.dumps({"status": "success", "data": {"resultType": "matrix", "result": result}}))
  '';
in
# staging-load's fake PSTN vendor, firewall and user generator, and the load fixtures against
# Telephony's schema.
pkgs.testers.runNixOSTest {
  name = "staging-load";

  nodes.load = {
    imports = [ ../staging/load.nix ];
    _module.args = { inherit stagingTools; };
    virtualisation.memorySize = 2048;
    virtualisation.cores = 2;
    environment.systemPackages = [
      pkgs.tcpdump
      # Runs remote commands here, whatever host they name, through a shell as ssh does.
      (pkgs.writeShellScriptBin "pbx-run-on" ''
        shift
        exec sh -c "$*"
      '')
      kubectl
    ];
    # The base image enables host FreeSWITCH; load.nix must keep it off.
    services.freeswitch.enable = true;
    networking.interfaces.eth1.ipv4.addresses = [
      {
        address = "10.0.3.79";
        prefixLength = 16;
      }
    ];
  };
  # Plays the staging edge (10.0.3.204) and the staging database.
  nodes.client = {
    virtualisation.memorySize = 1536;
    virtualisation.cores = 2;
    networking.firewall.enable = false;
    networking.interfaces.eth1.ipv4.addresses = [
      {
        address = "10.0.3.204";
        prefixLength = 16;
      }
    ];
    environment.systemPackages = [
      pkgs.sipp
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
  };

  testScript = ''
    import csv
    import hashlib
    import io
    import re
    import shlex

    start_all()
    load.wait_for_unit("pbx-fake-vendor.service")
    client.wait_for_unit("postgresql.service")

    def stats():
        # SIPp rewrites the file every second; the last row holds the cumulative counters.
        rows = list(csv.DictReader(io.StringIO(load.succeed("cat /var/lib/pbx-fake-vendor/stats.csv")), delimiter=";"))
        return {key: int(rows[-1][key]) for key in ["IncomingCall(C)", "SuccessfulCall(C)", "FailedCall(C)"]}

    def wait_stats(expected):
        load.wait_until_succeeds(
            "python3 -c " + shlex.quote(
                "import csv, sys; r = list(csv.DictReader(open('/var/lib/pbx-fake-vendor/stats.csv'), delimiter=';'))[-1]; "
                f"sys.exit(any(int(r[k]) != v for k, v in {expected!r}.items()))"
            ),
            timeout=30,
        )

    probe = "sipp 10.0.3.79:5070 -sf ${../staging/vendor-probe.xml} -p 5060 -m 1 -timeout 20s -nostdin "

    with subtest("no host FreeSWITCH runs on the load node"):
        load.fail("systemctl cat freeswitch.service")

    with subtest("the fake vendor answers an authenticated probe and completes the call"):
        load.wait_until_succeeds("test -s /var/lib/pbx-fake-vendor/stats.csv")
        client.succeed(probe + "-i 10.0.3.204")
        wait_stats({"IncomingCall(C)": 1, "SuccessfulCall(C)": 1, "FailedCall(C)": 0})

    with subtest("the fake vendor rejects a wrong password"):
        client.succeed("sed 's/password=vendor-pass/password=wrong-pass/' ${../staging/vendor-probe.xml} > /tmp/bad-probe.xml")
        client.fail("sipp 10.0.3.79:5070 -sf /tmp/bad-probe.xml -p 5060 -m 1 -timeout 20s -nostdin -i 10.0.3.204")
        wait_stats({"IncomingCall(C)": 2, "SuccessfulCall(C)": 1, "FailedCall(C)": 1})

    with subtest("SIP from outside 10.0.0.0/16 is dropped"):
        client.fail(probe.replace("-timeout 20s", "-timeout 5s") + "-i 192.168.1.1")
        assert stats()["IncomingCall(C)"] == 2, stats()

    with subtest("port 9 refuses connections"):
        # curl exits 7 when the connection is refused and 28 when it times out.
        status, output = client.execute("curl -sS --connect-timeout 5 http://10.0.3.79:9")
        assert status == 7, (status, output)

    with subtest("SIPp has a raised open-file limit"):
        assert load.succeed("systemctl show -P LimitNOFILE pbx-fake-vendor").strip() == "65536"
        assert load.succeed("su -l root -c 'ulimit -n'").strip() == "65536"

    with subtest("pbx-staging-users prints a SIPp injection file"):
        users = load.succeed("pbx-staging-users 3")
        assert users == (
            "SEQUENTIAL\n"
            "load_0001;staging-load-password;1001\n"
            "load_0002;staging-load-password;1002\n"
            "load_0003;staging-load-password;1003\n"
        ), users
        load.succeed("pbx-staging-users 3 > /tmp/users.csv")
        load.succeed(
            "sipp 127.0.0.1:5080 -i 127.0.0.1 -p 5080 -sf ${fields} -inf /tmp/users.csv -m 3 -nostdin -timeout 10s "
            "-trace_logs -log_file /tmp/fields.log"
        )
        logged = load.succeed("cat /tmp/fields.log")
        assert logged == users.removeprefix("SEQUENTIAL\n"), logged

    def psql(query):
        return f"sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -tA -c {shlex.quote(query)}"

    def sql(query):
        return client.succeed(psql(query)).strip()

    def fixtures(n):
        client.succeed(f"sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -v n={n} -f ${../staging/fixtures.sql}")

    load_users = "SELECT count(*) FROM telephony.kamailio_subscriber WHERE username LIKE 'load_%'"

    with subtest("fixtures are idempotent and only add users"):
        client.succeed(
            "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
            "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-telephony-password'; "
            "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony\""
        )
        client.succeed(
            "DATABASE_URL=postgres://pbx_telephony:vm-telephony-password@127.0.0.1/pbx "
            "${lib.getExe telephony} --migrate"
        )
        tables = ["sip_directory", "call_features", "numbers", "number_routes", "billing_accounts"]
        def dump():
            return {table: sql(f"SELECT string_agg(t::text, E'\\n' ORDER BY t::text) FROM telephony.{table} t") for table in tables}

        fixtures(50)
        assert sql(load_users) == "50"
        first = dump()
        fixtures(50)
        assert sql(load_users) == "50"
        assert dump() == first
        fixtures(60)
        assert sql(load_users) == "60"
        grown = dump()
        for table in tables:
            assert set(first[table].splitlines()) <= set(grown[table].splitlines()), table
        fixtures(50)
        assert sql(load_users) == "60"
        assert dump() == grown

    with subtest("fixtures match the user generator and the staging realm"):
        expected = load.succeed("pbx-staging-users 60").removeprefix("SEQUENTIAL\n")
        rows = sql(
            "SELECT username || ';' || ha1 || ';' || number || ';' || business_id FROM telephony.kamailio_subscriber "
            "WHERE username LIKE 'load_%' ORDER BY username"
        ).splitlines()
        assert len(rows) == 60, rows
        for line, row in zip(expected.splitlines(), rows):
            user, password, number = line.split(";")
            ha1 = hashlib.md5(f"{user}:pbx-staging.test:{password}".encode()).hexdigest()
            assert row == f"{user};{ha1};{number};${business}", (line, row)
        assert sql("SELECT count(*) FROM telephony.sip_directory WHERE business_id = '${business}' AND (NOT enabled OR deleted)") == "0"

    with subtest("the business has a ring group, an IVR, its number and an active billing account"):
        assert sql(
            "SELECT config->>'kind' FROM telephony.call_features WHERE business_id = '${business}' AND NOT deleted ORDER BY 1"
        ).splitlines() == ["ivr_menu", "ring_group"]
        route = sql(
            "SELECT n.status || '|' || (f.config->>'kind') FROM telephony.numbers n "
            "JOIN telephony.number_routes r ON r.id = n.id AND r.business_id = n.business_id "
            "JOIN telephony.call_features f ON f.id::text = r.destination AND f.business_id = n.business_id "
            "WHERE n.e164 = '+16315550100' AND n.business_id = '${business}'"
        )
        assert route == "active|ivr_menu", route
        assert sql("SELECT count(*) FROM telephony.numbers WHERE e164 = '+16315550100'") == "1"
        billing = sql(
            "SELECT status || '|' || recording || '|' || international FROM telephony.billing_accounts "
            "WHERE business_id = '${business}'"
        )
        assert billing == "active|false|false", billing

    with subtest("the guard refuses everything outside staging"):
        load.succeed("python3 ${../staging/guard_test.py}")

    def capture(command):
        """Runs command while tcpdump watches 10.0.0.100 for 5 s; returns tcpdump's packet count."""
        load.succeed("rm -f /tmp/capture.out /tmp/capture.err")
        load.execute("timeout 5 tcpdump -i any -n -l -c1 host 10.0.0.100 >/tmp/capture.out 2>/tmp/capture.err &")
        load.wait_until_succeeds("grep -q listening /tmp/capture.err", timeout=10)
        result = load.execute(command)
        load.wait_until_fails("pgrep -x tcpdump", timeout=10)
        # tcpdump reports "<n> packets captured" on stderr when it exits.
        report = load.succeed("cat /tmp/capture.err /tmp/capture.out")
        count = re.search(r"([0-9]+) packets? captured", report)
        assert count, repr(report)
        return result, int(count.group(1)), report

    with subtest("a refused smoke run sends no packets"):
        (status, output), count, report = capture("pbx-staging-smoke 10.0.0.100 2>&1")
        assert (status, output) == (2, "refusing: 10.0.0.100 is not a staging address\n"), (status, output)
        assert count == 0, repr(report)
        # The capture does see traffic to that address.
        _, count, report = capture("ping -c1 -W1 10.0.0.100")
        assert count == 1, repr(report)

    with subtest("the smoke test reports each check"):
        client.succeed("systemd-run --unit stub-registrar ${pkgs.sipp}/bin/sipp -sf ${registrar} -i 10.0.3.204 -p 5060 -nostdin")
        client.wait_until_succeeds("ss -Hlun 'sport = 5060' | grep -q 10.0.3.204")
        status, output = load.execute("pbx-staging-smoke 2>&1")
        lines = output.splitlines()
        assert status == 1, (status, output)
        assert [line.split(":")[0] for line in lines] == [
            "PASS register-udp",
            "FAIL register-tls",
            "FAIL direct-call",
            "FAIL did-ivr",
            "FAIL outbound-fake-vendor",
            "FAIL cdr",
        ], output
        assert lines[-1] == "FAIL cdr: no direct call to look up", output
        client.execute("pkill -x sipp")

    import json

    client.succeed(
        "${lib.getExe pkgs.openssl} req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=registrar "
        "-keyout /tmp/registrar.key -out /tmp/registrar.crt"
    )

    def stop_edge():
        # The brackets keep pkill from matching this command's own shell.
        client.execute("pkill -f '[t]ls-registrar.py'; pkill -x sipp")
        client.wait_for_closed_port(5061, addr="10.0.3.204")

    def start_registrar(*options):
        """Plays the TLS edge on 10.0.3.204:5061 with a fresh event log."""
        stop_edge()
        client.execute(
            # One socket per phone.
            "ulimit -n $(ulimit -Hn); ${pkgs.python3.interpreter} ${./sip/tls-registrar.py} --listen 10.0.3.204 "
            "--cert /tmp/registrar.crt --key /tmp/registrar.key --realm ${stagingTools.realm} "
            f"--password staging-load-password {' '.join(options)} >/tmp/registrar.log 2>&1 &"
        )
        client.wait_for_open_port(5061, addr="10.0.3.204")

    def registrar_events():
        return [json.loads(line) for line in client.succeed("cat /tmp/registrar.log").splitlines()]

    def registered(events, user):
        return [e["port"] for e in events if e["event"] == "register" and e["user"] == user]

    def pbx_load(scenario, options):
        status, output = load.execute(f"cd /tmp/{scenario} && pbx-load {scenario} --target 10.0.3.204 {options} 2>pbx-load.log")
        assert status == 0, (output, load.succeed(f"cat /tmp/{scenario}/pbx-load.log"))
        # stdout carries only the summary.
        return json.loads(output)

    load.succeed("pbx-staging-users 2 > /tmp/users.csv")
    load.succeed("mkdir -p /tmp/register-tls /tmp/reconnect-tls /tmp/answer /tmp/call-direct")

    with subtest("reconnect-tls: each phone closes its connection and registers from a new one"):
        start_registrar()
        summary = pbx_load("reconnect-tls", "--users /tmp/users.csv --hold 7 --expires 13")
        assert (summary["attempted"], summary["succeeded"], summary["connections_dropped"]) == (6, 6, 0), summary
        events = registrar_events()
        for user in ["load_0001", "load_0002"]:
            ports = registered(events, user)
            assert len(set(ports)) == 3, events
            for old, new in zip(ports, ports[1:]):
                closed = events.index({"event": "closed", "port": old})
                assert closed < events.index({"event": "register", "user": user, "port": new}), events
        # SIPp's statistics format, for tools that read it.
        assert load.succeed("head -c 10 /tmp/reconnect-tls/reconnect-tls_*_.csv") == "StartTime;"

    with subtest("register-tls: phones answer calls on their registered connections"):
        start_registrar("--call")
        summary = pbx_load("register-tls", "--users /tmp/users.csv --hold 5")
        assert (summary["attempted"], summary["succeeded"], summary["calls_answered"]) == (2, 2, 2), summary
        assert 0 < summary["setup_ms_p50"] <= summary["setup_ms_p95"], summary
        answered = [e for e in registrar_events() if e["event"] == "answered"]
        assert sorted(e["user"] for e in answered) == ["load_0001", "load_0002"], answered
        assert all(e["bye"] == "SIP/2.0 200 OK" for e in answered), answered

    with subtest("answer: phones register again at once when the edge closes or drops their connections"):
        start_registrar()
        # Redirecting the whole list keeps its subshell off the driver's output pipe.
        load.execute("(cd /tmp/answer && pbx-load answer --target 10.0.3.204 --users /tmp/users.csv --hold 20) >/tmp/answer/summary.json 2>/tmp/answer/pbx-load.log &")
        users = ["load_0001", "load_0002"]
        client.wait_until_succeeds("test $(grep -c '\"register\"' /tmp/registrar.log) -ge 2", timeout=30)
        for signal, expected in [("USR1", 2), ("USR2", 3)]:
            client.succeed(f"pkill -{signal} -f '[t]ls-registrar.py'")
            try:
                with client.nested(f"waiting for every phone on a new connection after SIG{signal}"):
                    retry(lambda _: all(len(set(registered(registrar_events(), u))) == expected for u in users), timeout_seconds=30)
            except Exception:
                print(client.succeed("cat /tmp/registrar.log"), load.succeed("cat /tmp/answer/pbx-load.log"))
                raise
        load.wait_until_succeeds("test -s /tmp/answer/summary.json", timeout=60)
        summary = json.loads(load.succeed("cat /tmp/answer/summary.json"))
        assert (summary["attempted"], summary["succeeded"], summary["connections_dropped"]) == (6, 6, 4), summary

    with subtest("register-tls: one process holds 3000 TLS phones"):
        start_registrar()
        load.succeed("pbx-staging-users 3000 > /tmp/users3000.csv")
        load.execute("(cd /tmp/register-tls && pbx-load register-tls --target 10.0.3.204 --users /tmp/users3000.csv --rate 200 --hold 60) >/tmp/register-tls/scale.json 2>/tmp/register-tls/scale.log &")
        try:
            client.wait_until_succeeds("test $(grep -c '\"register\"' /tmp/registrar.log) -ge 3000", timeout=120)
        finally:
            print(load.succeed("tail -n 5 /tmp/register-tls/scale.log; tail -n 1 /tmp/register-tls/register-tls_*_.csv"))
        pid = load.succeed("pgrep -f '[p]hone.py register'").strip()
        print(load.succeed(f"echo fds $(ls /proc/{pid}/fd | wc -l); grep -E 'VmRSS|VmHWM' /proc/{pid}/status; nproc"))
        print(client.succeed("ps -o %cpu=,time=,rss= -p $(pgrep -f '[t]ls-registrar.py')"))
        load.wait_until_succeeds("test -s /tmp/register-tls/scale.json", timeout=180)
        summary = json.loads(load.succeed("cat /tmp/register-tls/scale.json"))
        print(summary)
        assert (summary["attempted"], summary["succeeded"]) == (3000, 3000), summary

    with subtest("call-direct counts completed calls"):
        stop_edge()
        client.succeed("systemd-run --unit stub-uas ${pkgs.sipp}/bin/sipp -sf ${uas} -i 10.0.3.204 -p 5060 -rtp_echo -nostdin")
        client.wait_until_succeeds("ss -Hlun 'sport = 5060' | grep -q 10.0.3.204")
        load.succeed("pbx-staging-users 20 > /tmp/users20.csv")
        summary = pbx_load("call-direct", "--users /tmp/users20.csv --count 20 --rate 5 --hold 2")
        assert (summary["attempted"], summary["succeeded"]) == (20, 20), (summary, load.succeed("cat /tmp/call-direct/pbx-load.log"))
        assert 0 < summary["setup_ms_p50"] <= summary["setup_ms_p95"], summary
        # Tools that read the per-second statistics glob for exactly this one file.
        files = load.succeed("cd /tmp/call-direct && ls *_.csv").split()
        assert len(files) == 1 and files[0].startswith("call-direct_"), files
        stop_edge()

    with subtest("a refused load run sends no packets"):
        (status, output), count, report = capture("pbx-load register-tls --target 10.0.0.100 --users /tmp/users.csv 2>&1")
        assert (status, output) == (2, "refusing: 10.0.0.100 is not a staging address\n"), (status, output)
        assert count == 0, repr(report)

    with subtest("pbx-report adds metric peaks per node and says whether the run is valid"):
        def series(values, **labels):
            return [{"metric": labels, "values": [[t, str(v)] for t, v in values]}]

        containers = 'namespace="pbx", container=~"kamailio|rtpengine|freeswitch"'
        kamailio, idle = {"instance": "10.0.3.204:9494"}, [(1000, 0), (1300, 0)]
        # VictoriaMetrics range query results for the run window 1000-1330, keyed by query.
        metrics = {
            "kamailio_shmem_used_size": series([(1000, 10000000), (1150, 30000000), (1300, 20000000)], **kamailio),
            "kamailio_shmem_total_size": series([(1000, 67108864), (1300, 67108864)], **kamailio),
            "kamailio_tcp_current_opened_connections": series([(1000, 3), (1150, 1200), (1300, 900)], **kamailio),
            "kamailio_usrloc_location_contacts": series([(1000, 0), (1150, 1100), (1300, 1150)], **kamailio),
            'rtpengine_sessions{type="own"}': series(idle, type="own", instance="10.0.3.204:9901"),
            "freeswitch_current_sessions": series(idle, instance="10.0.3.204:9902"),
            f"rate(container_cpu_usage_seconds_total{{{containers}}}[1m])": series(
                [(1000, 0.5), (1150, 1.9), (1300, 1.2)], container="kamailio", pod="sip-edge-x1", instance="10.0.3.204:10250"
            ),
            f"kube_pod_container_status_restarts_total{{{containers}}}": series(
                [(1000, 2), (1300, 2)], container="kamailio", pod="sip-edge-x1"
            ),
        }
        load.succeed(f"echo {shlex.quote(json.dumps(metrics))} > /tmp/metrics.json")
        load.succeed("echo 'abc123 job0 1970-01-01T00:15:00Z' > /run/pbx-staging.deployed")
        load.succeed("touch -d @900 /run/pbx-staging.deployed")

        def report(sipp_cpu=50, commit="abc123", options=""):
            run = {"scenario": "register-tls", "target": "staging-4", "started": 1000, "ended": 1300, "sipp_cpu_max": sipp_cpu}
            load.succeed(f"echo {shlex.quote(json.dumps(run))} > /tmp/run.json")
            status, output = load.execute(f"PBX_SLOT_COMMIT={commit} pbx-report --run /tmp/run.json --job test {options} 2>&1")
            lines = output.splitlines()
            assert lines[0] == "/srv/pbx-results/test/19700101T001640Z.json", output
            return status, lines[-1]

        assert report() == (0, "VALID")
        result = json.loads(load.succeed("cat /srv/pbx-results/test/19700101T001640Z.json"))
        assert result["peaks"] == {
            "kamailio_shm_used_bytes": {"staging-4": 30000000},
            "kamailio_shm_total_bytes": {"staging-4": 67108864},
            "kamailio_tcp_connections": {"staging-4": 1200},
            "kamailio_contacts": {"staging-4": 1150},
            "rtpengine_sessions": {"staging-4": 0},
            "freeswitch_sessions": {"staging-4": 0},
            "container_cpu_cores": {"staging-4/kamailio": 1.9},
        }, result["peaks"]
        assert result["edge_nodes"] == ["staging-4"], result
        assert result["staging_differences"] == [
            "local-path storage instead of Cinder",
            "one SIP edge (staging-4)",
            "FreeSWITCH runs on the SIP edge node",
            "no virtual address: the run targeted staging-4",
        ], result
        assert (result["commit"], result["restarts"]) == ("abc123", {}), result

        assert report(sipp_cpu=85) == (1, "INVALID: SIPp CPU 85% is above 80%")
        assert report(commit="def456") == (1, "INVALID: deployed 'abc123 job0 1970-01-01T00:15:00Z' is not the slot commit def456")

        restarts = next(key for key in metrics if key.startswith("kube_pod_container_status_restarts_total"))
        metrics[restarts][0]["values"][-1][1] = "3"
        load.succeed(f"echo {shlex.quote(json.dumps(metrics))} > /tmp/metrics.json")
        assert report() == (1, "INVALID: containers restarted: sip-edge-x1/kamailio")
        assert report(options="--declared-restart") == (0, "VALID")

        load.succeed("echo '{}' > /tmp/metrics.json")
        assert report() == (1, "INVALID: no Kamailio metrics in the run window")
        load.succeed("touch /run/pbx-staging.deployed")
        assert report() == (1, "INVALID: staging was redeployed during the run; no Kamailio metrics in the run window")
  '';
}
