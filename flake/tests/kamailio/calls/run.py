import argparse
import pathlib
import subprocess
import tempfile
import time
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
parser.add_argument("--register-address", help="the callee registers through this edge node instead")
parser.add_argument("--registered", action="store_true",
                    help="the callee already registered from its port, so only answers")
parser.add_argument("--from-user")
parser.add_argument("--rtp-failure", action="store_true")
parser.add_argument("--transport", default="u1")
parser.add_argument("--replaces", help="this user takes over the answered call with Replaces")
parser.add_argument("--replaces-expected", default="200")
parser.add_argument("--g723", action="store_true",
                    help="the caller offers only G.723.1 and sends no audio; SIPp cannot encode it")
parser.add_argument("--callee-g723", action="store_true",
                    help="the callee answers only G.723.1 with annexa=no, as some desk phones do")
parser.add_argument("--callee-srtp", action="store_true",
                    help="the callee registers over TLS and answers SRTP with crypto tag 1, as some desk phones do")
args = parser.parse_args()
scenarios = pathlib.Path(args.scenarios)

def caller_scenario(expected, replaces=None, g723=False, answer_pcmu=False):
    """caller.xml expecting `expected`, optionally taking over a call with a Replaces header.

    With `answer_pcmu`, the caller also offers DTMF events, as FreeSWITCH does, and the answer must
    still offer its PCMU. Audio through G.723.1 returns altered, so that call sends none.
    """
    scenario = minidom.parse(str(scenarios / "caller.xml"))
    root = scenario.documentElement
    if g723 or answer_pcmu:
        for node in root.getElementsByTagName("nop"):
            root.removeChild(node)
    if answer_pcmu:
        for node in root.getElementsByTagName("send"):
            for text in node.childNodes:
                if text.nodeType == text.CDATA_SECTION_NODE:
                    text.data = text.data.replace("RTP/AVP 0\n", "RTP/AVP 0 101\n").replace(
                        "a=rtpmap:0 PCMU/8000", "a=rtpmap:0 PCMU/8000\n    a=rtpmap:101 telephone-event/8000")
        answer = [node for node in root.getElementsByTagName("recv")
                  if node.getAttribute("response") == "200"][0]
        action = scenario.createElement("action")
        check = scenario.createElement("ereg")
        for name, value in [("regexp", "m=audio [0-9]+ RTP/AVP 0"), ("search_in", "body"),
                            ("check_it", "true"), ("assign_to", "1")]:
            check.setAttribute(name, value)
        action.appendChild(check)
        answer.appendChild(action)
        reference = scenario.createElement("Reference")
        reference.setAttribute("variables", "1")
        root.insertBefore(reference, answer.nextSibling)
    if g723:
        for node in root.getElementsByTagName("send"):
            for text in node.childNodes:
                if text.nodeType == text.CDATA_SECTION_NODE:
                    text.data = text.data.replace("RTP/AVP 0", "RTP/AVP 4").replace("rtpmap:0 PCMU", "rtpmap:4 G723")
    final = [node for node in root.getElementsByTagName("recv")
             if node.getAttribute("response") == "200"][0]
    if expected != "200":
        # Retain the authentication exchange; replace the answered-call portion.
        while final.nextSibling:
            root.removeChild(final.nextSibling)
        challenge_ack = root.getElementsByTagName("send")[1].cloneNode(deep=True)
        text = challenge_ack.firstChild
        while text.nodeType != text.CDATA_SECTION_NODE:
            text = text.nextSibling
        text.data = text.data.replace("CSeq: 1 ACK", "CSeq: 2 ACK")
        final.setAttribute("response", expected)
        if expected == "487":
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
    if replaces:
        for node in root.getElementsByTagName("send"):
            for text in node.childNodes:
                if text.nodeType == text.CDATA_SECTION_NODE and text.data.lstrip().startswith("INVITE"):
                    text.data = text.data.replace("Call-ID: [call_id]", f"Call-ID: [call_id]\n    Replaces: {replaces}")
    return scenario.toxml(encoding="UTF-8")


def srtp_callee_scenario(register_scenario):
    """Registers over TLS and answers on the same connection with SDES tag 1, whatever tag the
    offer gave AES_CM_128_HMAC_SHA1_80. Its key is the offered one, so echoed audio decrypts.

    SIPp matches requests to a call by Call-ID, so the callee and caller share a fixed one.
    """
    scenario = minidom.parse(register_scenario)
    root = scenario.documentElement
    registered = root.getElementsByTagName("recv")[-1]
    action = scenario.createElement("action")
    touch = scenario.createElement("exec")
    touch.setAttribute("command", "touch registered")
    action.appendChild(touch)
    registered.appendChild(action)
    callee = (scenarios / "callee.xml").read_text()
    callee = callee.replace(
        '<Reference variables="1,2"/>',
        '<Reference variables="1,2,3"/>')
    callee = callee.replace(
        '      <ereg regexp="a=rtpmap:[0-9]+ PCMU/8000"',
        '      <ereg regexp="a=crypto:[0-9]+ AES_CM_128_HMAC_SHA1_80 inline:([A-Za-z0-9+/=]+)" '
        'search_in="msg" check_it="true" assign_to="3,4"/>\n'
        '      <ereg regexp="a=rtpmap:[0-9]+ PCMU/8000"')
    callee = callee.replace(
        "Contact: <sip:[service]@[local_ip]:[local_port]>",
        "Contact: <sip:[service]@[local_ip]:[local_port];transport=[transport]>")
    callee = callee.replace(
        "RTP/AVP 0\n    a=rtpmap:0 PCMU/8000",
        "RTP/SAVP 0\n    a=rtpmap:0 PCMU/8000\n    a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:[$4]")
    assert "inline:[$4]" in callee and "assign_to=\"3,4\"" in callee and "transport=[transport]>" in callee
    for node in minidom.parseString(callee).documentElement.childNodes:
        root.appendChild(scenario.importNode(node, True))
    return scenario.toxml(encoding="UTF-8")


# The SRTP callee's REGISTER and the caller's INVITE share this Call-ID.
srtp_call = "srtp-callee@pbx.test"

# The consultation dialog: SIPp's fixed Call-ID, the caller's tag (its call number), and the
# callee scenario's tag.
consultation = "attended-transfer@pbx.test"

receiver = None
with tempfile.TemporaryDirectory() as directory:
    try:
        if args.callee_srtp:
            endpoint = pathlib.Path(directory) / "callee-srtp.xml"
            endpoint.write_bytes(srtp_callee_scenario(args.register_scenario))
            receiver = subprocess.Popen([
                "sipp", f"{args.address}:5061", "-sf", str(endpoint), "-s", args.callee,
                "-au", args.callee, "-ap", "vm-phone-password",
                "-key", "from_user", args.callee, "-key", "aor_user", args.callee,
                "-t", "l1", "-tls_cert", "/run/client.crt", "-tls_key", "/run/client.key",
                "-mp", "8100", "-rtp_echo", "-m", "1", "-l", "1",
                "-key", "attack_script", str(scenarios / "forged-bye.py"),
                "-timeout", "20s", "-nostdin", "-cid_str", srtp_call,
            ], cwd=directory)
            registered = pathlib.Path(directory) / "registered"
            for _ in range(100):
                if registered.exists() or receiver.poll() is not None:
                    break
                time.sleep(0.1)
            assert registered.exists(), "SRTP callee did not register"
        elif args.expected in ["200", "486", "487"]:
            if not args.registered:
                subprocess.run([
                    "python3", args.register_script, args.register_address or args.address,
                    args.register_scenario, args.callee, "vm-phone-password", "--local-port", args.port,
                ], check=True, timeout=20)
            endpoint = {"200": scenarios / "callee.xml", "486": args.busy_scenario,
                        "487": scenarios / "cancel.xml"}[args.expected]
            if args.callee_g723:
                callee = (scenarios / "callee.xml").read_text()
                callee = callee.replace("a=rtpmap:[0-9]+ PCMU/8000", "a=rtpmap:4 G723/8000")
                callee = callee.replace(
                    "RTP/AVP 0\n    a=rtpmap:0 PCMU/8000",
                    "RTP/AVP 4 101\n    a=rtpmap:4 G723/8000\n    a=fmtp:4 annexa=no\n"
                    "    a=rtpmap:101 telephone-event/8000\n    a=ptime:30")
                assert "annexa=no" in callee
                endpoint = pathlib.Path(directory) / "callee-g723.xml"
                endpoint.write_text(callee)
            # With --replaces, the callee also answers the transferee's call.
            calls = "2" if args.replaces and args.replaces_expected == "200" else "1"
            receiver = subprocess.Popen([
                "sipp", f"{args.address}:5060", "-sf", str(endpoint), "-s", args.callee,
                "-p", args.port, "-mp", "8100", "-rtp_echo", "-m", calls, "-l", calls,
                # Other calls cover forged BYEs; a takeover call's tags are not the scenario's own.
                "-key", "attack_script", "/dev/null" if args.replaces else str(scenarios / "forged-bye.py"),
                "-timeout", "15s", "-nostdin",
            ], cwd=directory)
        path = pathlib.Path(directory) / "caller.xml"
        path.write_bytes(caller_scenario(args.expected, g723=args.g723, answer_pcmu=args.callee_g723))
        # SIPp counts an echo arriving later than the next 20 ms send as an error, which CPU contention causes.
        command = [
            "sipp", f"{args.address}:5060", "-sf", str(path), "-s", args.target,
            "-au", args.caller, "-ap", "vm-phone-password",
            "-key", "from_user", args.from_user or args.caller,
            "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1",
            "-t", args.transport,
            "-timeout", "15s", "-nostdin", "-audiotolerance", "0.5",
            "-rtpcheck_debug",
        ]
        if args.callee_srtp:
            command += ["-cid_str", srtp_call]
        if args.replaces:
            caller = subprocess.Popen(command + ["-cid_str", consultation], cwd=directory)
            # The transferee takes over once the consultation call is answered.
            time.sleep(1)
            takeover = pathlib.Path(directory, "transferee")
            takeover.mkdir()
            takeover_path = takeover / "caller.xml"
            takeover_path.write_bytes(caller_scenario(
                args.replaces_expected, f"{consultation};to-tag=callee-1;from-tag=1"))
            transferee = subprocess.run([
                "sipp", f"{args.address}:5060", "-sf", str(takeover_path), "-s", args.callee,
                "-au", args.replaces, "-ap", "vm-phone-password", "-key", "from_user", args.replaces,
                "-p", "7004", "-mp", "8004", "-m", "1", "-l", "1", "-timeout", "15s", "-nostdin",
                *(["-audiotolerance", "0.5"] if args.replaces_expected == "200" else []),
            ], timeout=25, cwd=takeover)
            assert transferee.returncode == 0, f"Transferee scenario failed: {transferee.returncode}"
            result = subprocess.CompletedProcess(command, caller.wait(timeout=25))
        else:
            result = subprocess.run(command, timeout=25, cwd=directory)
        if result.returncode != (253 if args.rtp_failure else 0):
            for log in pathlib.Path(directory).glob("debugafile"):
                lines = log.read_text().splitlines()
                print(f"RTP check: {sum('NODATA' in line for line in lines)} empty reads, "
                      f"{sum('COMPARISON FAILED' in line for line in lines)} mismatched payloads")
                print("\n".join(lines[-8:]))
        assert result.returncode == (253 if args.rtp_failure else 0), result.returncode
        if receiver:
            assert receiver.wait(timeout=10) == 0, "Callee scenario failed"
        if args.expected == "200" and not args.replaces:
            assert (pathlib.Path(directory) / "forged-bye-passed").exists(), "Forged BYE check failed"
    finally:
        if receiver and receiver.poll() is None:
            receiver.terminate()
            receiver.wait(timeout=5)
