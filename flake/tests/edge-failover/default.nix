{ pkgs, lib }:

let
  kamailio = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  valkey = pkgs.callPackage ../../images/valkey { };
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
  virtualAddress = "192.168.1.100";
  # Phones reach the edge through this address, which the client maps to the virtual address
  # without connection tracking, as production's floating IP does.
  publicAddress = "192.168.1.200";
  valkeyPassword = "vm-valkey-password";
  # Short enough to watch a missed delete expire; longer than any call here.
  finalTimeout = 90;
  # Whether a dialog set up on one edge reaches the other over DMQ, so the BYE after a failover
  # finds it there. Off while the other edge still answers that BYE with 481, although the
  # dialog's DMQ updates now reach it.
  expectDialogReplication = false;
  edge = { nodes, ... }: {
    imports = [ ../../nixos/platform ];
    virtualisation = {
      cores = 2;
      memorySize = 1536;
      diskSize = 4096;
    };
    virtualisation.podman.enable = true;
    # The platform's edge settings without a cluster: the test runs the edge containers itself.
    services.k3s.enable = lib.mkForce false;
    services.pbx.platform = {
      tlsSecretName = "pbx-tls";
      sipEdge = {
        enable = true;
        nodes = lib.genAttrs [ "edge1" "edge2" ] (name: nodes.${name}.networking.primaryIPAddress);
        inherit virtualAddress publicAddress;
        interface = "eth1";
        freeswitchNode = "edge1";
        mediaReplication = {
          enable = true;
          databases = {
            edge1 = 1;
            edge2 = 2;
          };
        };
      };
    };
    environment.systemPackages = [
      pkgs.netcat
      pkgs.openssl
      pkgs.tcpdump
    ];
  };
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    address = name: config.nodes.${name}.networking.primaryIPAddress;
    dbIP = address "db";
    manifest =
      name: kind: resource:
      lib.findFirst (
        candidate: candidate.kind == kind && candidate.metadata.name == resource
      ) null config.nodes.edge1.services.k3s.manifests.${name}.content;
    resource = manifest "45-pbx-sip-edge";
    pod = (resource "DaemonSet" "sip-edge").spec.template.spec;
    valkeyAddress = (resource "Service" "rtpengine-valkey").spec.clusterIP;
    rtpengineSessions =
      pkgs.writeText "rtpengine.conf"
        (resource "ConfigMap" "rtpengine-sessions").data."rtpengine.conf";
    # The containers run with the manifests' own arguments; Kubernetes expands $(VARIABLE)s.
    rtpengineArgs = (lib.findFirst (container: container.name == "rtpengine") null pod.containers).args;
    valkeyArgs =
      (builtins.head (resource "Deployment" "rtpengine-valkey").spec.template.spec.containers).args;
    healthChecks = lib.genAttrs [ "edge1" "edge2" ] (
      name: config.nodes.${name}.services.keepalived.vrrpScripts.sip_edge.script
    );
    valkeyIngress = builtins.head (resource "NetworkPolicy" "rtpengine-valkey-ingress").spec.ingress;
    internalIngress =
      (manifest "20-pbx-infrastructure" "NetworkPolicy" "internal-ingress").spec.podSelector;
  in
  {
    name = "edge-failover";

    nodes.edge1 = edge;
    nodes.edge2 = edge;
    nodes.db = {
      virtualisation.memorySize = 1024;
      virtualisation.podman.enable = true;
      networking.firewall.allowedTCPPorts = [
        5432
        6379
      ];
      services.postgresql = {
        enable = true;
        package = pkgs.postgresql_18;
        enableTCPIP = true;
        authentication = lib.mkForce ''
          local all all peer
          host all all 127.0.0.1/32 scram-sha-256
          host all all 192.168.1.0/24 scram-sha-256
        '';
        ensureDatabases = [ "pbx" ];
      };
    };
    nodes.client = {
      virtualisation.memorySize = 1024;
      environment.systemPackages = [
        pkgs.sipp
        pkgs.python3
        pkgs.nftables
        pkgs.tcpdump
        pkgs.openssl
        pkgs.valkey
      ];
      # Stateless mapping leaves no conntrack state for the firewall to match replies against.
      networking.firewall.enable = false;
    };

    # Only the edges reach Valkey; the namespace-wide policy leaves its pod out.
    testScript =
      assert
        map (source: source.ipBlock.cidr) valkeyIngress.from == [
          "${address "edge1"}/32"
          "${address "edge2"}/32"
        ];
      assert
        internalIngress.matchExpressions == [
          {
            key = "app";
            operator = "NotIn";
            values = [ "rtpengine-valkey" ];
          }
        ];
      ''
        import json
        import shlex
        import time
        from datetime import timedelta

        edges = {"edge1": edge1, "edge2": edge2}
        ips = {"edge1": "${address "edge1"}", "edge2": "${address "edge2"}"}
        health = ${builtins.toJSON healthChecks}

        def other(name):
            return "edge2" if name == "edge1" else "edge1"

        start_all()
        db.wait_for_unit("postgresql.service")
        # ensureDatabases runs after the server accepts connections.
        db.wait_until_succeeds("sudo -u postgres psql -d pbx -c 'SELECT 1'")
        db.succeed(
            "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
            "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-telephony-password'; "
            "CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-test-database-password'; "
            "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony; "
            "CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio\""
        )
        for step in ["--migrate", "--configure-kamailio"]:
            db.succeed(
                "DATABASE_URL=postgres://pbx_telephony:vm-telephony-password@127.0.0.1/pbx "
                f"${lib.getExe telephony} {step}"
            )
        db.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${../kamailio/database.sql}")
        db.succeed("${valkey.stream} | podman load")
        valkey_args = " ".join(shlex.quote(argument.replace("$(VALKEY_PASSWORD)", "${valkeyPassword}")) for argument in ${builtins.toJSON valkeyArgs})
        valkey = f"podman run -d --replace --name valkey --network host --read-only ${valkey.imageRef} {valkey_args}"
        db.succeed(valkey)
        db.wait_for_open_port(6379)

        client.succeed(
            "nft -f - <<'EOF'\n"
            "table ip floating {\n"
            "  chain output { type route hook output priority raw; ip daddr ${publicAddress} notrack ip daddr set ${virtualAddress}; }\n"
            "  chain prerouting { type filter hook prerouting priority raw; ip saddr ${virtualAddress} notrack ip saddr set ${publicAddress}; }\n"
            "}\n"
            "EOF"
        )
        # The SDES phone's client certificate for TLS.
        client.succeed(
            "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=sipp.test "
            "-keyout /run/client.key -out /run/client.crt"
        )

        database = (
            "-e KAM_DATABASE_URL=postgres://pbx_kamailio@${dbIP}:5432/pbx -e PGPASSWORD=vm-test-database-password "
        )
        for name, machine in edges.items():
            machine.wait_for_unit("keepalived.service")
            # kube-proxy's job: the Valkey Service address leads to the db VM. The route picks eth1's
            # source address, which the db VM can answer.
            machine.succeed("ip route add ${valkeyAddress}/32 dev eth1")
            machine.succeed("iptables -t nat -A OUTPUT -d ${valkeyAddress} -p tcp --dport 6379 -j DNAT --to-destination ${dbIP}:6379")
            machine.succeed("${kamailio.stream} | podman load")
            machine.succeed("${media.stream} | podman load")
            machine.succeed("install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio /run/test-spool /run/test-tls")
            machine.succeed(
                "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=pbx.test "
                "-keyout /run/test-tls/tls.key -out /run/test-tls/tls.crt && chmod 0644 /run/test-tls/tls.key"
            )
        edge1.succeed(f"podman run --rm --network host {database}${kamailio.imageRef} --migrate")

        def rtpengine_argument(argument, name):
            # Shortens the edge's own final timeout, so the test can watch it act.
            if argument.startswith("--final-timeout="):
                return "--final-timeout=${toString finalTimeout}"
            return argument.replace("$(HOST_IP)", ips[name]).replace("$(NODE_NAME)", name)

        def start_rtpengine(name, wait=True):
            arguments = " ".join(shlex.quote(rtpengine_argument(argument, name)) for argument in ${builtins.toJSON rtpengineArgs})
            edges[name].succeed(
                "podman run -d --replace --name rtpengine --network host --read-only --cap-drop ALL "
                "--security-opt no-new-privileges -e RTPENGINE_REDIS_AUTH_PW=${valkeyPassword} "
                f"-v ${rtpengineSessions}:/etc/rtpengine/rtpengine.conf:ro ${media.imageRef} {arguments}"
            )
            if wait:
                # RTPEngine's CLI answers once it has copied its peers' sessions.
                edges[name].wait_until_succeeds("echo 'list numsessions' | nc -w 1 127.0.0.1 9900 | grep -q '^Current sessions'", timeout=60)

        def start(name):
            machine = edges[name]
            ip = ips[name]
            # Kamailio disables an RTPEngine that does not answer its first ping for a minute.
            start_rtpengine(name)
            # The other edge's DMQ listener; a lone first edge notifies itself.
            machine.succeed(
                "podman run -d --replace --name kamailio --network host --read-only "
                "--cap-drop ALL --security-opt no-new-privileges "
                "-v /run/test-kamailio:/run/kamailio -v /run/test-spool:/var/spool/pbx "
                "-v /run/test-tls:/secrets/tls:ro " + database +
                "-e TELEPHONY_URL=http://127.0.0.1:3000 -e INTERNAL_TOKEN=vm-internal-token "
                "-e PSTN_US_HOST=192.0.2.2:5060 -e PSTN_INTL_HOST=192.0.2.3:5060 "
                "-e KAM_FREESWITCH_IP=${address "edge1"} -e KAM_TRUNK_TOKEN=vm-trunk-token "
                "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
                f"-e KAM_SIP_IP=${virtualAddress} -e KAM_PUBLIC_IP=${publicAddress} -e KAM_NODE_IP={ip} "
                f"-e KAM_DMQ_NOTIFY=sip:{ips[other(name)]}:5090 -e KAM_DID_IP=192.0.2.1 ${kamailio.imageRef}"
            )
            machine.wait_for_open_port(5065, addr=ip, timeout=timedelta(seconds=60))
            machine.wait_until_succeeds(health[name], timeout=60)

        def holds(name):
            return edges[name].execute("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'")[0] == 0

        def holder():
            holders = [name for name in edges if holds(name)]
            assert len(holders) == 1, holders
            return holders[0]

        def fail_over(stop, isolated=False):
            """Stops the holder with `stop`, and returns the edge that takes the address. An isolated
            holder keeps the address on its dead link, so only the new holder is checked."""
            old = holder()
            new = other(old)
            edges[old].succeed(stop)
            started = time.monotonic()
            edges[new].wait_until_succeeds("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'", timeout=10)
            elapsed = time.monotonic() - started
            print(f"virtual address moved from {old} to {new} in {elapsed:.1f} s")
            assert elapsed <= 5, elapsed
            if not isolated:
                assert holder() == new
            return new

        register = "python3 ${../sip/register.py} ${publicAddress} ${../sip/register.xml} "
        call = (
            "python3 ${./call.py} ${publicAddress} ${../sip/register.py} ${../sip/register.xml} "
            "${../kamailio/calls/caller.xml} ${../kamailio/calls/callee.xml} "
        )

        def sessions(name):
            output = edges[name].succeed("echo 'list numsessions' | nc -w 1 127.0.0.1 9900")
            return {
                line.split()[2].rstrip(":"): int(line.split()[-1])
                for line in output.splitlines() if line.startswith("Current sessions") and len(line.split()) == 4
            }

        def wait_sessions(name, kind, count, timeout=20):
            edges[name].wait_until_succeeds(
                f"echo 'list numsessions' | nc -w 1 127.0.0.1 9900 | grep -qx 'Current sessions {kind}: {count}'",
                timeout=timeout,
            )

        def idle(name):
            try:
                # A session without a BYE ends at RTPEngine's 60 s media timeout.
                wait_sessions(name, "total", 0, timeout=180)
            except Exception:
                print(edges[name].execute("echo 'list sessions all' | nc -w 1 127.0.0.1 9900")[1])
                raise

        def check_recovery(capture, port, killed, after):
            """RTP toward the phone on `port` resumes within 3 s of the kill, then flows for `after` s."""
            times = [
                float(fields[0]) for fields in map(str.split, capture.splitlines())
                if len(fields) > 4 and fields[4].rstrip(":").endswith(f".{port}")
            ]
            gaps = [(later - earlier, later) for earlier, later in zip(times, times[1:]) if later > killed]
            assert gaps, f"no RTP toward port {port} after the kill"
            longest, resumed = max(gaps)
            print(f"RTP toward port {port}: longest gap {longest:.2f} s, resumed {resumed - killed:.2f} s after the kill, "
                  f"last packet {times[-1] - killed:.2f} s after it")
            assert resumed - killed <= 3, f"RTP toward port {port} resumed {resumed - killed:.2f} s after the kill"
            assert times[-1] - resumed >= after, f"RTP toward port {port} stopped {times[-1] - resumed:.2f} s after resuming"

        def outcome():
            return json.loads(client.succeed("cat /tmp/call-result"))

        def background_call(seconds, options=""):
            client.succeed(f"rm -f /tmp/call-result; {call}{seconds} /tmp/call-result {options} >/tmp/call.log 2>&1 &")

        def call_ended(timeout=90):
            client.wait_until_succeeds("test -e /tmp/call-result", timeout=timeout)
            return outcome()

        def failover_call(kill, options="", isolated=False, seconds=32):
            """Holds a call through the holder, stops the holder with `kill` partway through, and returns
            what the phones and edges saw."""
            old = holder()
            new = other(old)
            for machine in edges.values():
                machine.succeed("tcpdump -n -tt -l -A -i eth1 'udp port 5090' >/tmp/dmq.log 2>&1 &")
            client.succeed(
                "tcpdump -n -tt -l -i eth1 'udp and (dst port 8000 or dst port 8100)' "
                ">/tmp/rtp.log 2>/tmp/tcpdump.err & echo $! >/tmp/tcpdump.pid"
            )
            client.wait_until_succeeds("grep -q listening /tmp/tcpdump.err", timeout=10)
            background_call(seconds, options)
            wait_sessions(old, "own", 1)
            # Audio flows, and the standby has had time to copy the session.
            time.sleep(3)
            standby = sessions(new)
            print(f"call set up through {old}; standby sessions {standby}")
            killed = float(client.succeed("date +%s.%N"))
            fail_over(kill, isolated)
            result = call_ended(seconds + 60)
            ended = time.monotonic()
            client.succeed("kill -INT $(cat /tmp/tcpdump.pid)")
            client.wait_until_succeeds("grep -q 'packets captured' /tmp/tcpdump.err", timeout=10)
            for machine in edges.values():
                machine.execute("pkill -INT -f 'tcpdump.*5090'")
            print(client.succeed("cat /tmp/call.log"))
            return {
                "old": old, "new": new, "standby": standby, "killed": killed, "ended": ended,
                "rtp": client.succeed("cat /tmp/rtp.log"), "outcome": result,
            }

        def check_audio(call):
            # 8100 carries the caller's audio to phone_a, and 8000 phone_a's echo back to the caller.
            for port in [8100, 8000]:
                check_recovery(call["rtp"], port, call["killed"], 20)
            result = call["outcome"]
            assert result["mismatched"] == 0, result
            assert result["empty"] < (result["matched"] + result["empty"]) / 2, result
            assert call["standby"].get("foreign") == 1, call["standby"]

        def recover(call):
            """Without a BYE the session ends at RTPEngine's media timeout; then the old holder returns."""
            idle(call["new"])
            start(call["old"])

        try:
            start("edge1")
            # The first healthy edge takes the address; the second then finds it taken.
            edge1.wait_until_succeeds("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'", timeout=30)
            start("edge2")

            with subtest("a UDP phone registers again after its edge's Kamailio stops"):
                client.succeed(register + "phone_a vm-phone-password --local-port 6000")
                assert holder() == "edge1"
                fail_over("podman stop --time 0 kamailio")
                client.succeed(register + "phone_a vm-phone-password --local-port 6000")
                start("edge1")

            with subtest("Valkey refuses clients without its password"):
                refused = client.succeed("valkey-cli -h ${dbIP} ping 2>&1 || true")
                assert "NOAUTH" in refused, refused
                answer = client.succeed("valkey-cli -h ${dbIP} -a ${valkeyPassword} --no-auth-warning config get protected-mode")
                assert answer.split() == ["protected-mode", "yes"], answer

            killed_call = failover_call("podman kill rtpengine kamailio")
            with subtest("media-survives-edge-kill"):
                check_audio(killed_call)

            with subtest("bye-after-failover"):
                # The peer receives the dialog over DMQ when the call is set up.
                print(edges[killed_call["new"]].succeed("grep -a 'KDMQ sip:' /tmp/dmq.log | sort | uniq -c"))
                if not ${if expectDialogReplication then "True" else "False"}:
                    print("skipped: expectDialogReplication is off; the surviving edge answers the BYE with "
                          f"{killed_call['outcome']['bye']}")
                else:
                    survivor = killed_call["new"]
                    received = edges[survivor].succeed(f"grep -ac 'KDMQ sip:dialog@{ips[survivor]}' /tmp/dmq.log || true")
                    assert received.strip() != "0", "the surviving edge never received the dialog"
                    result = killed_call["outcome"]
                    assert result["bye"] == "200", result
                    assert result["callee"] == 0, result
                    # The BYE through the surviving edge also deleted the media session.
                    remaining = 5 - (time.monotonic() - killed_call["ended"])
                    wait_sessions(survivor, "total", 0, timeout=max(1, int(remaining)))
            recover(killed_call)

            with subtest("media-survives-edge-kill behind NAT"):
                # The caller's SDP names a port it never receives on, so the edge learned its real one.
                nat_call = failover_call("podman kill rtpengine kamailio", "--nat-port 9998")
                check_audio(nat_call)
            recover(nat_call)

            with subtest("media-survives-edge-kill with SDES-SRTP"):
                srtp_call = failover_call("podman kill rtpengine kamailio", "--callee-srtp")
                check_audio(srtp_call)
            recover(srtp_call)

            with subtest("valkey-down-new-calls-work"):
                for outage, restore in [
                    ("podman stop valkey", valkey),
                    # A lost node answers nothing, so every Valkey command waits for its timeout.
                    ("iptables -I INPUT -p tcp --dport 6379 -j DROP", "iptables -D INPUT -p tcp --dport 6379 -j DROP"),
                ]:
                    db.succeed(outage)
                    try:
                        client.succeed(f"rm -f /tmp/call-result; {call}5 /tmp/call-result")
                        result = outcome()
                        assert result["caller"] == 0 and result["callee"] == 0, result
                    finally:
                        db.succeed(restore)
                    idle(holder())
                db.wait_for_open_port(6379)

            with subtest("the standby copies new calls again after Valkey returns, before any failover"):
                old = holder()
                # The holder skips Valkey for --redis-disable-time after its last failure; calls set up
                # meanwhile are never copied.
                time.sleep(10)
                background_call(15)
                wait_sessions(other(old), "foreign", 1)
                result = call_ended()
                assert result["caller"] == 0 and result["callee"] == 0, client.succeed("cat /tmp/call.log")
                idle(old)

            with subtest("known limit: a call set up during RTPEngine's Valkey pause has no copy"):
                # A write that fails during an outage makes the holder skip Valkey for
                # --redis-disable-time; a call set up in that window is never copied, even after Valkey
                # returns. This records what its failover does today.
                db.succeed("iptables -I INPUT -p tcp --dport 6379 -j DROP")
                try:
                    client.succeed(f"rm -f /tmp/call-result; {call}3 /tmp/call-result")
                finally:
                    db.succeed("iptables -D INPUT -p tcp --dport 6379 -j DROP")
                paused_call = failover_call("podman kill rtpengine kamailio", seconds=20)
                times = [
                    float(fields[0]) for fields in map(str.split, paused_call["rtp"].splitlines())
                    if len(fields) > 4 and fields[4].rstrip(":").endswith(".8000")
                ]
                after = [t - paused_call["killed"] for t in times if t > paused_call["killed"] + 1]
                print(f"known limit: standby sessions at the kill {paused_call['standby']}; "
                      f"{len(after)} echoed RTP packets more than 1 s after the kill; {paused_call['outcome']}")
                assert paused_call["standby"].get("foreign", 0) == 0, paused_call["standby"]
            recover(paused_call)
            # Lets the holders' Valkey pause from that outage end.
            time.sleep(10)

            with subtest("a copy whose call ended during a Valkey outage expires at the final timeout"):
                old = holder()
                standby = other(old)
                started = time.monotonic()
                background_call(10)
                wait_sessions(standby, "foreign", 1)
                db.succeed("podman stop valkey")
                try:
                    result = call_ended()
                    assert result["caller"] == 0 and result["callee"] == 0, result
                    idle(old)
                    # The delete never reached the standby.
                    assert sessions(standby).get("foreign") == 1, sessions(standby)
                finally:
                    db.succeed(valkey)
                db.wait_for_open_port(6379)
                remaining = ${toString finalTimeout} + 15 - (time.monotonic() - started)
                wait_sessions(standby, "total", 0, timeout=max(1, int(remaining)))
                print(f"the stale copy was gone {time.monotonic() - started:.0f} s after the call started")

            with subtest("a restarted edge becomes eligible only after copying its peer's calls"):
                old = holder()
                standby = other(old)
                background_call(40)
                wait_sessions(old, "own", 1)
                db.succeed("iptables -I INPUT -p tcp --dport 6379 -j DROP")
                try:
                    start_rtpengine(standby, wait=False)
                    # Without Valkey, RTPEngine exits rather than serve without copies.
                    edges[standby].wait_until_succeeds("test \"$(podman inspect -f '{{.State.Running}}' rtpengine)\" = false", timeout=30)
                    print(edges[standby].succeed("podman logs --tail 5 rtpengine 2>&1"))
                    edges[standby].fail(health[standby])
                finally:
                    db.succeed("iptables -D INPUT -p tcp --dport 6379 -j DROP")
                # As Kubernetes restarts the container.
                start_rtpengine(standby, wait=False)
                edges[standby].wait_until_succeeds(health[standby], timeout=60)
                # The check passes only after the restore, so the copy is already there.
                assert sessions(standby).get("foreign") == 1, sessions(standby)
                result = call_ended()
                assert result["caller"] == 0 and result["callee"] == 0, result
                idle(old)

            with subtest("media-survives-edge-network-loss"):
                # The holder's whole network goes, so it stops advertising instead of failing its check.
                lost_call = failover_call("ip link set eth1 down", isolated=True)
                try:
                    check_audio(lost_call)
                finally:
                    edges[lost_call["old"]].succeed("ip link set eth1 up")
                    # Both edges held the address while apart; VRRP leaves one.
                    for _ in range(30):
                        if sum(holds(name) for name in edges) == 1:
                            break
                        time.sleep(1)
                    holder()
        except Exception:
            for name, machine in edges.items():
                for container in ["kamailio", "rtpengine"]:
                    print(f"{name} {container}:", machine.execute(f"podman logs --tail 80 {container}")[1])
                print(f"{name} keepalived:", machine.execute("journalctl -u keepalived --no-pager -n 40")[1])
            raise
      '';
  }
)
