"""Runs one load scenario from staging-load and prints a JSON summary of the run on stdout.

register-tls (or answer): one TLS phone per --users line (phone.py) that stays registered for
--hold seconds, re-registers every --expires - 10 seconds, and answers calls.
reconnect-tls: like register-tls, but each phone closes its connection and registers from a new
one instead of re-registering.
For these three, attempted and succeeded count REGISTER transactions.
call-direct: SIPp calls over UDP, one per --users line in turn, each authenticated as the line's user
and password and placed to the number in its third field (pair callers with callees in the
file), held for --hold seconds.
call-did: SIPp calls from the DID provider to the fixture DID, held for --hold seconds.

SIPp's statistics (<name>_<pid>_.csv, every second), response times and error codes stay in the
working directory; phone.py writes the same files. Exits 2 when the target is not staging.
"""

import argparse
import collections
import csv
import json
import math
import os
import pathlib
import resource
import subprocess
import sys
import time

import guard

# Substituted by flake/staging/tools.nix.
SCENARIOS = "@scenarios@"
PHONE = "@phone@"
SIPP = "@sipp@"
REALM = "@realm@"
DEFAULT_TARGET = "@target@"

PHONES = {"register-tls": "register", "answer": "register", "reconnect-tls": "reconnect"}
CALLS = ["call-direct", "call-did"]

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("scenario", choices=[*PHONES, *CALLS])
parser.add_argument("--target", default=DEFAULT_TARGET, help="the SIP edge (default: %(default)s)")
parser.add_argument("--users", help="SIPp injection file from pbx-staging-users (not for call-did)")
parser.add_argument("--rate", type=float, default=10, help="phones or calls started per second (default: %(default)s)")
parser.add_argument("--limit", type=int, help="phones or calls at once (default: --count)")
parser.add_argument("--count", type=int, help="phones or calls in total (default: one per user, or 1)")
parser.add_argument("--hold", type=float, default=60, help="seconds (default: %(default)s)")
parser.add_argument("--expires", type=int, default=300, help="phones' registration lifetime (default: %(default)s)")
args = parser.parse_args()
edge = guard.require_staging(args.target)

if (args.users is None) != (args.scenario == "call-did"):
    parser.error("--users is required, except for call-did, which takes none")
count = args.count or (len(pathlib.Path(args.users).read_text().splitlines()) - 1 if args.users else 1)
limit = args.limit or count
local = guard.HOSTS["staging-load"]
common = ["--rate", str(args.rate), "--limit", str(limit), "--count", str(count), "--hold", str(args.hold)]
if args.scenario in PHONES:
    command = [sys.executable, PHONE, PHONES[args.scenario], "--name", args.scenario, "--target", edge,
               "--local", local, "--realm", REALM, "--users", args.users, "--expires", str(args.expires), *common]
else:
    command = [
        SIPP, f"{edge}:5060", "-sf", f"{SCENARIOS}/{args.scenario}.xml", "-i", local,
        "-r", str(args.rate), "-l", str(limit), "-m", str(count), "-d", str(round(args.hold * 1000)),
        "-nostdin", "-trace_stat", "-fd", "1", "-trace_rtt", "-rtt_freq", "1", "-trace_err",
        "-trace_error_codes",
    ] + (["-inf", args.users] if args.users else [])

# A socket per phone or call; SIPp refuses to start when its socket limit exceeds the soft limit.
_, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))


def process_ticks(pid):
    # utime and stime, after the parenthesized command name.
    fields = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(fields[11]) + int(fields[12])


def host_ticks():
    values = [int(value) for value in pathlib.Path("/proc/stat").read_text().split("\n", 1)[0].split()[1:]]
    return sum(values) - values[3] - values[4], sum(values)


started = time.time()
# SIPp redraws its screen on stdout; stdout carries only the summary.
generator = subprocess.Popen(command, stdout=subprocess.DEVNULL if args.scenario in CALLS else sys.stderr)
hertz = os.sysconf("SC_CLK_TCK")
generator_cpu_max = load_cpu_max = 0.0
last = (time.monotonic(), 0, *host_ticks())
while generator.poll() is None:
    time.sleep(1)
    try:
        now = (time.monotonic(), process_ticks(generator.pid), *host_ticks())
    except FileNotFoundError:
        break
    generator_cpu_max = max(generator_cpu_max, 100 * (now[1] - last[1]) / hertz / (now[0] - last[0]))
    load_cpu_max = max(load_cpu_max, 100 * (now[2] - last[2]) / max(1, now[3] - last[3]))
    last = now
generator.wait()
ended = time.time()

prefix = f"{args.scenario}_{generator.pid}_"
try:
    stats = list(csv.DictReader(open(prefix + ".csv"), delimiter=";"))[-1]
except (FileNotFoundError, IndexError):
    print(f"pbx-load: {command[0]} exited {generator.returncode} without statistics in {prefix}.csv", file=sys.stderr)
    sys.exit(1)

codes = collections.Counter()
if os.path.exists(prefix + "error_codes.csv"):
    for line in open(prefix + "error_codes.csv").read().splitlines():
        codes.update(code for code in line.split(";")[-1].split(",") if code)
setup = sorted(
    float(row["response_time_ms"])
    for row in csv.DictReader(open(prefix + "rtt.csv"), delimiter=";")
    if row["rtd_no"] == "setup"
) if os.path.exists(prefix + "rtt.csv") else []


def percentile(values, p):
    return values[math.ceil(p / 100 * len(values)) - 1] if values else None


summary = {
    "scenario": args.scenario,
    "target": args.target,
    "started": started,
    "ended": ended,
    "attempted": int(stats["OutgoingCall(C)"]),
    "succeeded": int(stats["SuccessfulCall(C)"]),
    "failed_by_code": dict(codes),
    "failed_by_reason": {
        name.removesuffix("(C)"): int(value)
        for name, value in stats.items()
        if name.startswith("Failed") and name.endswith("(C)") and name != "FailedCall(C)" and value not in ("0", "")
    },
    "retransmissions": int(stats["Retransmissions(C)"]),
    "dead_calls": int(stats["DeadCallMsgs(C)"]),
    "setup_ms_p50": percentile(setup, 50),
    "setup_ms_p95": percentile(setup, 95),
    # The load generator process (SIPp or phone.py), in percent of one core.
    "sipp_cpu_max": round(generator_cpu_max, 1),
    "load_cpu_max": round(load_cpu_max, 1),
    "command": command,
    "directory": os.getcwd(),
}
if args.scenario in PHONES:
    summary["calls_answered"] = int(stats["IncomingCall(C)"])
    summary["connections_dropped"] = int(stats["Dropped(C)"])
    summary["loop_lag_ms_max"] = int(stats["LoopLagMax(ms)"])
pathlib.Path(prefix + "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
print(json.dumps(summary))
