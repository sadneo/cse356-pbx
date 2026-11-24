{ pkgs, lib }:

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
in
# staging-load's fake PSTN vendor, firewall and user generator, and the load fixtures against
# Telephony's schema.
pkgs.testers.runNixOSTest {
  name = "staging-load";

  nodes.load = {
    imports = [ ../staging/load.nix ];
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
  '';
}
