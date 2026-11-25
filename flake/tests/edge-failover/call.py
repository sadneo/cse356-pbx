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
import time
from xml.dom import minidom

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("caller_scenario")
parser.add_argument("callee_scenario")
parser.add_argument("seconds", type=int)
parser.add_argument("result")
parser.add_argument("--target", default="101")
parser.add_argument("--nat-port", help="the caller's SDP names this port, as behind NAT; its audio comes from another")
parser.add_argument("--callee-srtp", action="store_true",
                    help="phone_a registers over TLS and answers SDES-SRTP with the offered key")
args = parser.parse_args()
timeout = f"{args.seconds + 30}s"
# SIPp matches the SRTP callee's REGISTER and the INVITE it answers by Call-ID, so the caller
# shares it.
call_id = f"edge-failover-{time.time_ns()}@pbx.test"


def srtp_callee(text):
    """The callee scenario after a TLS registration. It answers with crypto tag 1 and the offered
    key, so its echo decrypts with the key the edge expects."""
    scenario = minidom.parse(args.register_scenario)
    root = scenario.documentElement
    action = scenario.createElement("action")
    touch = scenario.createElement("exec")
    touch.setAttribute("command", "touch registered")
    action.appendChild(touch)
    root.getElementsByTagName("recv")[-1].appendChild(action)
    for old, new in [
        ('<Reference variables="1,2"/>', '<Reference variables="1,2,3"/>'),
        ('      <ereg regexp="a=rtpmap:[0-9]+ PCMU/8000"',
         '      <ereg regexp="a=crypto:[0-9]+ AES_CM_128_HMAC_SHA1_80 inline:([A-Za-z0-9+/=]+)" '
         'search_in="msg" check_it="true" assign_to="3,4"/>\n      <ereg regexp="a=rtpmap:[0-9]+ PCMU/8000"'),
        ("Contact: <sip:[service]@[local_ip]:[local_port]>",
         "Contact: <sip:[service]@[local_ip]:[local_port];transport=[transport]>"),
        ("RTP/AVP 0\n    a=rtpmap:0 PCMU/8000",
         "RTP/SAVP 0\n    a=rtpmap:0 PCMU/8000\n    a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:[$4]"),
    ]:
        assert old in text, old
        text = text.replace(old, new)
    for node in minidom.parseString(text).documentElement.childNodes:
        root.appendChild(scenario.importNode(node, True))
    return scenario.toxml(encoding="UTF-8").decode()


with tempfile.TemporaryDirectory() as directory:
    caller = pathlib.Path(directory, "caller.xml")
    text = pathlib.Path(args.caller_scenario).read_text()
    assert '<pause milliseconds="3000"/>' in text
    text = text.replace('<pause milliseconds="3000"/>', f'<pause milliseconds="{args.seconds * 1000}"/>')
    if args.nat_port:
        assert text.count("m=audio [media_port]") == 2
        text = text.replace("m=audio [media_port]", f"m=audio {args.nat_port}")
    caller.write_text(text)
    callee = pathlib.Path(directory, "callee.xml")
    text = pathlib.Path(args.callee_scenario).read_text()
    assert '<recv request="BYE" timeout="10000"/>' in text
    text = text.replace('<recv request="BYE" timeout="10000"/>',
                        f'<recv request="BYE" timeout="{(args.seconds + 5) * 1000}"/>')
    tls = ["-tls_cert", "/run/client.crt", "-tls_key", "/run/client.key"]
    if args.callee_srtp:
        callee.write_text(srtp_callee(text))
        callee_command = [
            "sipp", f"{args.address}:5061", "-sf", str(callee), "-s", "phone_a", "-t", "l1", *tls,
            "-au", "phone_a", "-ap", "vm-phone-password", "-key", "from_user", "phone_a",
            "-key", "aor_user", "phone_a", "-cid_str", call_id,
            # A phone whose TLS connection breaks reconnects and keeps its call, so SIPp does too.
            "-max_reconnect", "10", "-reconnect_close", "false", "-reconnect_sleep", "500",
        ]
    else:
        callee.write_text(text)
        subprocess.run(["python3", args.register_script, args.address, args.register_scenario, "phone_a",
                        "vm-phone-password", "--local-port", "6000"], check=True, timeout=20)
        callee_command = ["sipp", f"{args.address}:5060", "-sf", str(callee), "-s", "phone_a", "-p", "6000"]
    receiver = subprocess.Popen(callee_command + [
        "-mp", "8100", "-rtp_echo", "-m", "1", "-l", "1", "-key", "attack_script", "/dev/null",
        "-timeout", timeout, "-nostdin", "-trace_err",
    ], cwd=directory)
    try:
        if args.callee_srtp:
            registered = pathlib.Path(directory, "registered")
            for _ in range(100):
                if registered.exists() or receiver.poll() is not None:
                    break
                time.sleep(0.1)
            assert registered.exists(), "the SRTP callee did not register"
        result = subprocess.run([
            "sipp", f"{args.address}:5060", "-sf", str(caller), "-s", args.target,
            "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
            "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1", "-timeout", timeout, "-nostdin",
            "-audiotolerance", "0.5", "-rtpcheck_debug", "-trace_err",
            *(["-cid_str", call_id] if args.callee_srtp else []),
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
