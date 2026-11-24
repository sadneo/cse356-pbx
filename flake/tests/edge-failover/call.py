"""Holds one answered call between caller_a and a phone for a number of seconds, then hangs up.

The caller streams a known pattern and phone_a echoes it, so the caller's RTP check covers both
directions through the relay. Writes `result` as JSON: both scenarios' exit codes, the reply to
the caller's BYE, and the RTP check's counts, so audio and hangup can be judged separately."""

import argparse
import json
import pathlib
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("caller_scenario")
parser.add_argument("callee_scenario")
parser.add_argument("seconds", type=int)
parser.add_argument("result")
parser.add_argument("--target", default="101")
args = parser.parse_args()
timeout = f"{args.seconds + 30}s"

with tempfile.TemporaryDirectory() as directory:
    caller = pathlib.Path(directory, "caller.xml")
    text = pathlib.Path(args.caller_scenario).read_text()
    assert '<pause milliseconds="3000"/>' in text
    caller.write_text(text.replace('<pause milliseconds="3000"/>', f'<pause milliseconds="{args.seconds * 1000}"/>'))
    callee = pathlib.Path(directory, "callee.xml")
    text = pathlib.Path(args.callee_scenario).read_text()
    assert '<recv request="BYE" timeout="10000"/>' in text
    callee.write_text(text.replace('<recv request="BYE" timeout="10000"/>',
                                   f'<recv request="BYE" timeout="{(args.seconds + 5) * 1000}"/>'))
    subprocess.run(["python3", args.register_script, args.address, args.register_scenario, "phone_a",
                    "vm-phone-password", "--local-port", "6000"], check=True, timeout=20)
    receiver = subprocess.Popen([
        "sipp", f"{args.address}:5060", "-sf", str(callee), "-s", "phone_a", "-p", "6000", "-mp", "8100",
        "-rtp_echo", "-m", "1", "-l", "1", "-key", "attack_script", "/dev/null",
        "-timeout", timeout, "-nostdin", "-trace_err",
    ], cwd=directory)
    try:
        result = subprocess.run([
            "sipp", f"{args.address}:5060", "-sf", str(caller), "-s", args.target,
            "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
            "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1", "-timeout", timeout, "-nostdin",
            "-audiotolerance", "0.5", "-rtpcheck_debug", "-trace_err",
        ], timeout=args.seconds + 40, cwd=directory)
        callee_code = receiver.wait(timeout=20)
    finally:
        if receiver.poll() is None:
            receiver.terminate()
    errors = ""
    for log in pathlib.Path(directory).glob("*errors.log"):
        print(log.name, log.read_text()[-4000:])
        if log.name.startswith("caller"):
            errors = log.read_text()
    # The scenario's last step awaits the BYE's 200; any other reply aborts it there.
    rejected = re.search(r"while expecting '200' \(index \d+\), received 'SIP/2.0 (\d+)[^']*CSeq: \d+ BYE", errors)
    # SIPp exits 253 when only the RTP check failed.
    bye = rejected[1] if rejected else "200" if result.returncode in (0, 253) else "unknown"
    lines = []
    for log in pathlib.Path(directory).glob("debugafile"):
        lines = log.read_text().splitlines()
    outcome = {
        "caller": result.returncode,
        "callee": callee_code,
        "bye": bye,
        "matched": sum("COMPARISON OK" in line for line in lines),
        "empty": sum("NODATA" in line for line in lines),
        "mismatched": sum("COMPARISON FAILED" in line for line in lines),
    }
    print(outcome)
    pathlib.Path(args.result).write_text(json.dumps(outcome))
