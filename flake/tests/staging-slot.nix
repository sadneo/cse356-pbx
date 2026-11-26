{ pkgs }:
let
  sshConfig = ''
    Host staging-1 staging-load
      HostName target
    Host staging-1 staging-load localhost
      User root
      IdentityFile /root/.ssh/pbx-staging
      StrictHostKeyChecking no
      UserKnownHostsFile /dev/null
      BatchMode yes
      ConnectTimeout 5
  '';
  # Stands in for the cluster: logs calls; one ready sip-edge pod whose usrloc dump and the
  # location row count come from files.
  k3s = pkgs.writeShellScriptBin "k3s" ''
    echo "$*" >>/tmp/k3s.log
    case "$*" in
    # jsonpath output has no trailing newline.
    *"get daemonset"*) printf "1 1" ;;
    *"get pod -l app=sip-edge"*) echo pod/sip-edge-1 ;;
    *"get pod"*) echo pod/postgres-1 ;;
    *ul.dump*) cat /tmp/ul-dump ;;
    *"SELECT count"*) cat /tmp/location-count ;;
    esac
  '';
  # Runs `nix develop --command <command...>` as plain <command...> for the wrapper's remote half.
  nixStub = pkgs.writeShellScript "nix" ''
    shift 2
    exec "$@"
  '';
  # Accepts TCP connections and never answers, like a hung node.
  hang = pkgs.writeText "hang.py" ''
    import socket
    import time
    s = socket.socket()
    s.bind(("", 2222))
    s.listen(8)
    time.sleep(3600)
  '';
in
pkgs.testers.runNixOSTest {
  name = "pbx-staging-slot";
  nodes.builder = {
    environment.etc."pbx-staging-slot-host".text = "";
    environment.systemPackages = [
      pkgs.git
      pkgs.python3
    ];
    programs.ssh.extraConfig = sshConfig;
    services.openssh.enable = true;
  };
  nodes.target = {
    environment.systemPackages = [
      k3s
      pkgs.python3
    ];
    networking.firewall.allowedTCPPorts = [ 2222 ];
    services.openssh.enable = true;
  };

  testScript = ''
    import time

    start_all()
    for machine in [builder, target]:
        machine.wait_for_unit("sshd.service")
    builder.succeed("ssh-keygen -q -t ed25519 -N ''' -f /root/.ssh/pbx-staging")
    key = builder.succeed("cat /root/.ssh/pbx-staging.pub").strip()
    for machine in [builder, target]:
        machine.succeed(f"mkdir -p /root/.ssh && echo '{key}' >> /root/.ssh/authorized_keys")

    builder.succeed(
        "mkdir -p /tmp/repo/flake && cp -r ${../staging} /tmp/repo/flake/staging && chmod -R u+w /tmp/repo",
        "cd /tmp/repo && git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm fixture",
    )
    sha = builder.succeed("git -C /tmp/repo rev-parse HEAD").strip()
    builder.succeed(f"mkdir -p /srv/wt && cp -a /tmp/repo /srv/wt/{sha}")
    wt = f"/srv/wt/{sha}"


    def slot(command, job="t", limit="90m"):
        return f"cd {wt} && bash flake/staging/slot.sh {limit} {job} {command}"


    def no_units():
        target.succeed("! systemctl list-units --all --no-legend 'pbx-slot-*' | grep -q .")
        target.succeed("! pgrep -f 'sleep 100[0-9]'")


    with subtest("helpers refuse callers outside a slot, even with a forged environment"):
        forged = "PBX_SLOT=x PBX_SLOT_COMMIT=y"
        builder.fail(f"cd {wt} && {forged} flake/staging/bin/pbx-run-on staging-1 true")
        builder.succeed(f"({slot('sleep 600', job='holder')}) >/tmp/holder.log 2>&1 &")
        builder.wait_until_succeeds("grep -q '^holder ' /run/pbx-staging.owner")
        status, out = builder.execute(
            f"cd {wt} && {forged} bash -c 'exec 7>/run/pbx-staging.lock; flake/staging/bin/pbx-run-on staging-1 true' 2>&1"
        )
        assert status == 2 and "does not hold the staging lock" in out, (status, out)
        builder.succeed("pkill -TERM -f 'slot[.]sh 90m holder'")
        builder.wait_until_succeeds("flock -n /run/pbx-staging.lock true", timeout=30)
        # A signal during the start cleanup must not start the command.
        builder.succeed("! pgrep -f 'sleep 60[0]'")

    with subtest("a Python subprocess inside a slot can use the helpers"):
        builder.succeed(slot(
            "python3 -c 'import subprocess, sys; sys.exit(subprocess.run([\"pbx-run-on\", \"staging-1\", \"true\"]).returncode)'"
        ))

    with subtest("remote commands pass status and stdin through"):
        status, _ = builder.execute(slot("pbx-run-on staging-1 exit 3"))
        assert status == 3, status
        assert builder.succeed(slot("sh -c 'echo hello | pbx-run-on staging-1 cat'")).strip() == "hello"

    with subtest("refusals"):
        for command in ["pbx-run-on staging-build true", "pbx-run-on cluster-1 true", "pbx-run-on staging-1 ping 10.0.2.160"]:
            status, _ = builder.execute(slot(command))
            assert status == 2, (command, status)

    with subtest("remote commands stop when the slot ends, and leftovers stop when a slot starts"):
        builder.succeed(slot("sh -c 'pbx-run-on staging-1 sleep 1001 & sleep 3'"))
        no_units()
        target.succeed("systemd-run --unit pbx-slot-leftover sleep 1002")
        builder.succeed(slot("sh -c '! pbx-run-on staging-1 systemctl is-active --quiet pbx-slot-leftover'"))
        no_units()

    with subtest("the time limit stops local and remote work"):
        status, out = builder.execute(slot("pbx-run-on staging-1 sleep 1003", limit="5s") + " 2>&1")
        assert status == 124 and "exceeded 5s" in out, (status, out)
        no_units()

    with subtest("a lost connection stops a slot waiting for the lock"):
        builder.succeed("flock -o /run/pbx-staging.lock sleep 120 >/dev/null 2>&1 &")
        builder.succeed(f"ssh localhost '{slot('true', job='wait')}' >/tmp/wait.log 2>&1 &")
        builder.wait_until_succeeds("grep -q 'Waiting for the staging lock' /tmp/wait.log")
        builder.succeed("pkill -KILL -f '^ssh localhost'")
        builder.wait_until_succeeds("! pgrep -f 'slot[.]sh 90m wait'", timeout=30)
        builder.succeed("! flock -n /run/pbx-staging.lock true")
        builder.succeed("pkill -f 'flock -o /run/pbx-staging.lock'")
        builder.wait_until_succeeds("flock -n /run/pbx-staging.lock true")

    with subtest("a lost connection stops a running slot and its remote commands"):
        builder.succeed(f"ssh localhost '{slot('pbx-run-on staging-1 sleep 1004', job='run')}' >/tmp/run.log 2>&1 &")
        target.wait_until_succeeds("pgrep -f 'sleep 1004'")
        builder.succeed("pkill -KILL -f '^ssh localhost'")
        builder.wait_until_succeeds("! pgrep -f 'slot[.]sh 90m run'", timeout=30)
        builder.succeed("flock -n /run/pbx-staging.lock true")
        no_units()

    with subtest("reset flushes Kamailio, then requires empty memory and a still-empty table after a usrloc timer period"):
        target.succeed("echo 0 > /tmp/location-count && printf 'Stats: {\\n  Records: 0\\n}\\n' > /tmp/ul-dump && rm -f /tmp/k3s.log")
        builder.succeed(slot("pbx-staging-reset"))
        calls = target.succeed("cat /tmp/k3s.log").splitlines()
        marks = ["delete pod", "DELETE FROM kamailio.location", "ul.dump", "SELECT count"]
        steps = [next(mark for mark in marks if mark in line) for line in calls if any(mark in line for mark in marks)]
        assert steps == ["delete pod", "DELETE FROM kamailio.location", "delete pod", "ul.dump", "SELECT count", "ul.dump"], calls
        # Readiness is checked after each restart.
        assert calls.index(next(line for line in calls if "get daemonset" in line)) > calls.index(next(line for line in calls if "delete pod" in line)), calls

        target.succeed("printf 'Stats: {\\n  Records: 2\\n}\\n' > /tmp/ul-dump")
        status, out = builder.execute(slot("pbx-staging-reset") + " 2>&1")
        assert status != 0 and "still holds registrations in memory" in out, (status, out)

        target.succeed("printf 'Stats: {\\n  Records: 0\\n}\\n' > /tmp/ul-dump && echo 1 > /tmp/location-count")
        status, out = builder.execute(slot("pbx-staging-reset") + " 2>&1")
        assert status != 0 and "kamailio.location has 1 rows" in out, (status, out)

    with subtest("unit cleanup reports unreachable and hung nodes without holding the slot"):
        out = builder.succeed(slot("true") + " 2>&1")
        assert "could not stop pbx-slot-* units on staging-2" in out, out
        builder.succeed("journalctl -t pbx-slot | grep -q 'could not stop pbx-slot-\\* units on staging-2'")
        target.succeed("systemd-run --unit hang python3 ${hang}")
        target.wait_for_open_port(2222)
        builder.succeed(
            "printf 'Host staging-2\\n  HostName target\\n  Port 2222\\n  StrictHostKeyChecking no\\n  UserKnownHostsFile /dev/null\\n  BatchMode yes\\n' > /root/.ssh/config"
        )
        started = time.monotonic()
        out = builder.succeed(slot("true") + " 2>&1")
        elapsed = time.monotonic() - started
        assert elapsed < 75 and "could not stop pbx-slot-* units on staging-2" in out, (elapsed, out)
        builder.succeed("rm /root/.ssh/config", "flock -n /run/pbx-staging.lock true")

    with subtest("deploy uses the slot's recorded commit, not the environment"):
        status, out = builder.execute(slot(
            "sh -c 'echo x >> flake/staging/build.nix; PBX_SLOT_COMMIT=deadbeef pbx-staging-deploy; s=$?; git checkout -q flake/staging/build.nix; exit $s' 2>&1"
        ))
        assert status == 2 and f"clean checkout of {sha}" in out and "deadbeef" not in out, (status, out)

    with subtest("a slot does not wait for a build slot"):
        builder.succeed(
            "sed -n \"/<<'REMOTE'$/,/^REMOTE$/p\" ${../../scripts/remote-build.sh} | sed '1d;$d' > /tmp/remote.sh",
            "mkdir -p /srv/pbx-git/bin && cp ${nixStub} /srv/pbx-git/bin/nix",
            f"cd {wt} && touch \"$(git rev-parse --git-path pbx-pnpm-ready)\"",
        )
        for n in [1, 2, 3]:
            builder.succeed(f"flock -o /run/pbx-build.slot{n} sleep 6000 >/dev/null 2>&1 &")
        builder.succeed(f"timeout 60 bash /tmp/remote.sh {sha} 3 0 bash flake/staging/slot.sh 90m busy true")
        status, _ = builder.execute(f"timeout 5 bash /tmp/remote.sh {sha} 3 0 true")
        assert status == 124, status
        builder.succeed("pkill -f 'sleep 600[0]'")
  '';
}
