import argparse
import pathlib
import subprocess
import tempfile
from xml.dom import minidom

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("scenarios")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("busy_scenario")
parser.add_argument("caller")
parser.add_argument("callee")
parser.add_argument("port")
parser.add_argument("expected")
parser.add_argument("--target", default="101")
parser.add_argument("--from-user")
parser.add_argument("--rtp-failure", action="store_true")
parser.add_argument("--transport", default="u1")
args = parser.parse_args()
scenarios = pathlib.Path(args.scenarios)

scenario = minidom.parse(str(scenarios / "caller.xml"))
root = scenario.documentElement
final = [node for node in root.getElementsByTagName("recv")
         if node.getAttribute("response") == "200"][0]
if args.expected != "200":
    # Retain the authentication exchange; replace the answered-call portion.
    while final.nextSibling:
        root.removeChild(final.nextSibling)
    challenge_ack = root.getElementsByTagName("send")[1].cloneNode(deep=True)
    text = challenge_ack.firstChild
    while text.nodeType != text.CDATA_SECTION_NODE:
        text = text.nextSibling
    text.data = text.data.replace("CSeq: 1 ACK", "CSeq: 2 ACK")
    final.setAttribute("response", args.expected)
    if args.expected == "487":
        for node in list(root.getElementsByTagName("recv")):
            if node.getAttribute("response") == "180":
                root.removeChild(node)
        final.setAttribute("response", "180")
        cancel = challenge_ack.cloneNode(deep=True)
        for node in cancel.childNodes:
            if node.nodeType == node.CDATA_SECTION_NODE:
                node.data = node.data.replace("ACK sip:", "CANCEL sip:").replace("CSeq: 2 ACK", "CSeq: 2 CANCEL")
                node.data = node.data.replace("[last_To:]", "To: <sip:[service]@pbx.test>")
        root.appendChild(cancel)
        for code in ["200", "487"]:
            recv = scenario.createElement("recv")
            recv.setAttribute("response", code)
            recv.setAttribute("timeout", "5000")
            root.appendChild(recv)
    root.appendChild(challenge_ack)

receiver = None
with tempfile.TemporaryDirectory() as directory:
    try:
        if args.expected in ["200", "486", "487"]:
            subprocess.run([
                "python3", args.register_script, args.address, args.register_scenario,
                args.callee, "vm-phone-password", "--local-port", args.port,
            ], check=True, timeout=20)
            endpoint = {"200": scenarios / "callee.xml", "486": args.busy_scenario,
                        "487": scenarios / "cancel.xml"}[args.expected]
            receiver = subprocess.Popen([
                "sipp", f"{args.address}:5060", "-sf", str(endpoint), "-s", args.callee,
                "-p", args.port, "-mp", "8100", "-rtp_echo", "-m", "1", "-l", "1",
                "-key", "attack_script", str(scenarios / "forged-bye.py"),
                "-timeout", "15s", "-nostdin",
            ], cwd=directory)
        path = pathlib.Path(directory) / "caller.xml"
        path.write_bytes(scenario.toxml(encoding="UTF-8"))
        # SIPp counts an echo arriving later than the next 20 ms send as an error, which CPU contention causes.
        result = subprocess.run([
            "sipp", f"{args.address}:5060", "-sf", str(path), "-s", args.target,
            "-au", args.caller, "-ap", "vm-phone-password",
            "-key", "from_user", args.from_user or args.caller,
            "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1",
            "-t", args.transport,
            "-timeout", "15s", "-nostdin", "-audiotolerance", "0.5",
            "-rtpcheck_debug",
        ], timeout=25, cwd=directory)
        if result.returncode != (253 if args.rtp_failure else 0):
            for log in pathlib.Path(directory).glob("debugafile"):
                lines = log.read_text().splitlines()
                print(f"RTP check: {sum('NODATA' in line for line in lines)} empty reads, "
                      f"{sum('COMPARISON FAILED' in line for line in lines)} mismatched payloads")
                print("\n".join(lines[-8:]))
        assert result.returncode == (253 if args.rtp_failure else 0), result.returncode
        if receiver:
            assert receiver.wait(timeout=10) == 0, "Callee scenario failed"
        if args.expected == "200":
            assert (pathlib.Path(directory) / "forged-bye-passed").exists(), "Forged BYE check failed"
    finally:
        if receiver and receiver.poll() is None:
            receiver.terminate()
            receiver.wait(timeout=5)
