"""Checks a staging deploy end to end and prints PASS or FAIL per check.

Runs on staging-build inside a slot. SIPp runs on staging-load and psql on the primary
database, both through pbx-run-on. Exits 0 when every check passes, 1 when any fails, and 2
when the target is not staging.
"""

import argparse
import csv
import subprocess
import sys
import time

import guard

# Substituted by flake/staging/tools.nix with store paths present on staging-load.
SCENARIOS = "@scenarios@"
DID_CALLER = "@didCaller@"
REGISTER = "@register@"
OPENSSL = "@openssl@"
DEFAULT_TARGET = "@target@"

LOAD = "staging-load"
DATABASE_HOST = "staging-1"
PASSWORD = "staging-load-password"
VENDOR_STATS = "/var/lib/pbx-fake-vendor/stats.csv"
# The fake vendor answers only this number.
VENDOR_NUMBER = "+12125551234"
DID = "+16315550100"
# SIP ports on staging-load; the fake vendor holds 5070 and media port 6000.
CALLEE_PORT = "7010"
CLIENT_KEY = "/tmp/pbx-smoke-client.key"
CLIENT_CERT = "/tmp/pbx-smoke-client.crt"

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("target", nargs="?", default=DEFAULT_TARGET,
                    help="the SIP edge (default: %(default)s)")
args = parser.parse_args()
edge = guard.require_staging(args.target)
load_address = guard.require_staging(LOAD)


class Failed(Exception):
    pass


def run(host, *argv, stdin=None, timeout=60):
    # Arguments carry no whitespace or shell syntax, so they survive however pbx-run-on joins them.
    result = subprocess.run(["pbx-run-on", host, *argv], input=stdin, capture_output=True,
                            stdin=None if stdin is not None else subprocess.DEVNULL,
                            text=True, timeout=timeout)
    if result.returncode != 0:
        detail = (result.stderr.strip() or result.stdout.strip()).splitlines()[-1:] or [""]
        raise Failed(f"{argv[0]} exited {result.returncode}: {detail[0]}")
    return result.stdout


def sipp(scenario, service, port, media_port, *extra, timeout=40):
    return run(LOAD, "sipp", f"{edge}:5060", "-sf", scenario, "-s", service,
               "-i", load_address, "-p", port, "-mp", media_port, "-m", "1", "-l", "1",
               "-nostdin", *extra, timeout=timeout)


def register(user, *extra):
    run(LOAD, "python3", REGISTER, edge, f"{SCENARIOS}/register.xml", user, PASSWORD, *extra)


def call(user, number, port, media_port, *extra):
    sipp(f"{SCENARIOS}/caller.xml", number, port, media_port, "-au", user, "-ap", PASSWORD,
         "-key", "from_user", user, "-timeout", "20s", *extra)


def check_register_udp():
    register("load_0001", "--local-port", CALLEE_PORT)


def check_register_tls():
    run(LOAD, OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=pbx-staging-smoke", "-keyout", CLIENT_KEY, "-out", CLIENT_CERT)
    register("load_0002", "--transport", "l1", "--certificate", CLIENT_CERT, "--key", CLIENT_KEY)


direct_call_id = f"pbx-smoke-{time.time_ns()}"


def check_direct_call():
    register("load_0001", "--local-port", CALLEE_PORT)
    callee = subprocess.Popen(
        ["pbx-run-on", LOAD, "sipp", f"{edge}:5060", "-sf", f"{SCENARIOS}/callee.xml",
         "-s", "load_0001", "-p", CALLEE_PORT, "-mp", "8100", "-rtp_echo", "-m", "1", "-l", "1",
         "-key", "attack_script", "/dev/null", "-timeout", "25s", "-nostdin"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        # shortcut: a fixed wait for the remote callee to bind; poll its port if this flakes.
        time.sleep(2)
        # The caller streams a pattern and SIPp compares the callee's echo (two-way PCMU).
        call("load_0003", "1001", "7000", "8000", "-audiotolerance", "0.5", "-rtpcheck_debug",
             "-cid_str", direct_call_id)
        status = callee.wait(timeout=30)
        if status != 0:
            raise Failed(f"callee exited {status}")
    finally:
        if callee.poll() is None:
            callee.kill()
            callee.wait()


def check_did_ivr():
    # Sent from staging-load, the DID provider's address; no authentication.
    sipp(DID_CALLER, DID, "7002", "8200", "-timeout", "25s")


def vendor_successes():
    header = run(LOAD, "head", "-n1", VENDOR_STATS)
    last = run(LOAD, "tail", "-n1", VENDOR_STATS)
    row = next(csv.DictReader([header, last], delimiter=";"))
    return int(row["SuccessfulCall(C)"])


def check_outbound_fake_vendor():
    # Counters restart with the vendor, so compare within this run.
    before = vendor_successes()
    call("load_0004", VENDOR_NUMBER, "7004", "8300")
    # SIPp rewrites its statistics once a second.
    deadline = time.monotonic() + 10
    while (after := vendor_successes()) == before and time.monotonic() < deadline:
        time.sleep(1)
    if after != before + 1:
        raise Failed(f"vendor successful calls went from {before} to {after}")


def psql(query):
    pod = run(DATABASE_HOST, "k3s", "kubectl", "get", "pod", "-n", "pbx", "-o", "name",
              "-l", "cnpg.io/cluster=postgres,cnpg.io/instanceRole=primary").split()
    if len(pod) != 1:
        raise Failed(f"expected one primary, found {pod}")
    return run(DATABASE_HOST, "k3s", "kubectl", "exec", "-i", "-n", "pbx", pod[0], "-c",
               "postgres", "--", "psql", "-d", "pbx", "-At", "-v", "ON_ERROR_STOP=1",
               stdin=query).strip()


def check_cdr():
    if results.get("direct-call") is not True:
        raise Failed("no direct call to look up")
    query = (
        "SELECT count(*) FROM calls_media.call_legs l JOIN telephony.kamailio_cdrs c "
        "ON l.source = 'kamailio' AND l.source_leg_id = c.id::text "
        f"WHERE c.call_id = '{direct_call_id}'"
    )
    deadline = time.monotonic() + 90
    while psql(query) == "0":
        if time.monotonic() > deadline:
            raise Failed(f"no call leg for {direct_call_id} after 90 s")
        time.sleep(3)


CHECKS = [
    ("register-udp", check_register_udp),
    ("register-tls", check_register_tls),
    ("direct-call", check_direct_call),
    ("did-ivr", check_did_ivr),
    ("outbound-fake-vendor", check_outbound_fake_vendor),
    ("cdr", check_cdr),
]

results = {}
for name, check in CHECKS:
    try:
        check()
    except Exception as error:
        reason = " ".join(str(error).split()) or type(error).__name__
        print(f"FAIL {name}: {reason}", flush=True)
        results[name] = False
    else:
        print(f"PASS {name}", flush=True)
        results[name] = True
sys.exit(0 if all(results.values()) else 1)
