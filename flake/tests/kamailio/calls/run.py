import argparse
import os
import pathlib
import socket
import struct
import subprocess
import tempfile
import threading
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
parser.add_argument("--call-id", help="the caller's Call-ID; the callee skips the forged BYE, "
                                      "whose shell command would need to quote it")
parser.add_argument("--rtp-failure", action="store_true")
parser.add_argument("--stray-rtp", action="store_true",
                    help="another socket sends RTP to every relay port mid-call; the echo check "
                         "fails if the relay forwards it")
parser.add_argument("--transport", default="u1")
parser.add_argument("--replaces", help="this user takes over the answered call with Replaces")
parser.add_argument("--replaces-expected", default="200")
parser.add_argument("--g723", action="store_true",
                    help="the caller offers only G.723.1 and sends no audio; SIPp cannot encode it")
parser.add_argument("--callee-g723", action="store_true",
                    help="the callee answers only G.723.1 with annexa=no, as some desk phones do")
parser.add_argument("--callee-srtp", action="store_true",
                    help="the callee registers over TLS and answers SRTP with crypto tag 1, as some desk phones do")
parser.add_argument("--reinvite", action="store_true",
                    help="the callee holds and resumes the call; both phones retain their negotiated codec")
parser.add_argument("--opus", action="store_true",
                    help="the caller offers only Opus; check SDP without SIPp's PCMU audio pattern")
parser.add_argument("--no-answer", action="store_true",
                    help="the callee rings without answering until Kamailio's no-answer timeout cancels it")
parser.add_argument("--callee-tls", action="store_true",
                    help="with --no-answer, the callee registers and rings over TLS")
parser.add_argument("--takeover-pause", type=int, default=0, metavar="SECONDS",
                    help="with --reinvite, the answered call stays up this long before the hold, "
                         "so another edge node can take it over")
args = parser.parse_args()
scenarios = pathlib.Path(args.scenarios)
pause_ms = args.takeover_pause * 1000
# Kamailio gives up on an unanswered extension after NO_ANSWER_MS (20 s). tm's default 30 s
# fr_timer must not be what ends it, as it did for TLS branches (kamailio#1966).
ring_ms = 25000
sipp_timeout = 40 if args.no_answer else 15 + args.takeover_pause

def append_actions(scenario, node, xml):
    actions = node.getElementsByTagName("action")
    action = actions[0] if actions else scenario.createElement("action")
    if not actions:
        node.appendChild(action)
    for child in minidom.parseString(f"<action>{xml}</action>").documentElement.childNodes:
        action.appendChild(scenario.importNode(child, True))


def caller_scenario(expected, replaces=None, g723=False, answer_pcmu=False, opus=False, reinvite=False,
                    talk_ms=3000, final_timeout_ms=None):
    """caller.xml expecting `expected`, optionally taking over a call with a Replaces header.

    With `answer_pcmu`, the caller also offers DTMF events, as FreeSWITCH does, and the answer must
    still offer its PCMU. Audio through G.723.1 returns altered, so that call sends none. The
    answered call carries audio for `talk_ms` before the BYE.
    """
    scenario = minidom.parse(str(scenarios / "caller.xml"))
    root = scenario.documentElement
    root.getElementsByTagName("pause")[0].setAttribute("milliseconds", str(talk_ms))
    if g723 or answer_pcmu or opus:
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
        if final_timeout_ms:
            final.setAttribute("timeout", str(final_timeout_ms))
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
    if opus:
        for node in root.getElementsByTagName("send"):
            for text in node.childNodes:
                if text.nodeType == text.CDATA_SECTION_NODE:
                    text.data = text.data.replace("RTP/AVP 0", "RTP/AVP 111").replace(
                        "rtpmap:0 PCMU/8000", "rtpmap:111 opus/48000/2")
        append_actions(scenario, final, """
            <ereg regexp="m=audio [0-9]+ RTP/AVP 111"
                  search_in="body" check_it="true" assign_to="9"/>
        """)
        reference = scenario.createElement("Reference")
        reference.setAttribute("variables", "9")
        root.insertBefore(reference, final.nextSibling)
    if reinvite:
        append_actions(scenario, final, """
            <ereg regexp=".*" search_in="hdr" header="From:" assign_to="local"/>
            <ereg regexp=".*" search_in="hdr" header="To:" assign_to="remote"/>
        """)
        bye = root.getElementsByTagName("send")[-1]
        for text in bye.childNodes:
            if text.nodeType == text.CDATA_SECTION_NODE:
                text.data = text.data.replace("[last_From:]", "From: [$local]").replace(
                    "[last_To:]", "To: [$remote]")
        codec = "111" if opus else "0"
        rtpmap = "opus/48000/2" if opus else "PCMU/8000"
        steps = ""
        for version, direction in [(2, "sendonly"), (3, "sendrecv")]:
            steps += f"""
  <recv request="INVITE" timeout="{5000 + (pause_ms if version == 2 else 0)}">
    <action>
      <ereg regexp="m=audio [0-9]+ RTP/AVP {codec}" search_in="body" check_it="true" assign_to="7"/>
    </action>
  </recv>
  <send><![CDATA[
    SIP/2.0 200 OK
    [last_Via:]
    [last_From:]
    [last_To:]
    [last_Call-ID:]
    [last_CSeq:]
    Contact: <sip:[from_user]@[local_ip]:[local_port]>
    Content-Type: application/sdp
    Content-Length: [len]

    v=0
    o=caller 1 {version} IN IP4 [local_ip]
    s=Internal call
    c=IN IP4 [local_ip]
    t=0 0
    m=audio [media_port] RTP/AVP {codec}
    a=rtpmap:{codec} {rtpmap}
    a={"recvonly" if direction == "sendonly" else direction}
  ]]></send>
  <recv request="ACK" timeout="5000"/>
"""
        steps += '<Reference variables="7"/>'
        before = root.getElementsByTagName("nop")[0] if not opus else root.getElementsByTagName("pause")[0]
        for node in minidom.parseString(f"<steps>{steps}</steps>").documentElement.childNodes:
            root.insertBefore(scenario.importNode(node, True), before)
    return scenario.toxml(encoding="UTF-8")


def callee_scenario():
    scenario = minidom.parse(str(scenarios / "callee.xml"))
    root = scenario.documentElement
    initial = root.getElementsByTagName("recv")[0]
    check = scenario.createElement("ereg")
    number = "(102|105)" if args.replaces == "phone_t" else "102"
    for name, value in [("regexp", f"From:.*sip:{number}@pbx.test"), ("search_in", "msg"),
                        ("check_it", "true"), ("assign_to", "8")]:
        check.setAttribute(name, value)
    initial.getElementsByTagName("action")[0].appendChild(check)
    # Phones sharing an address tell their calls apart by the request URI, so it must be the
    # callee's registered contact rather than the dialed number.
    append_actions(scenario, initial, f"""
        <ereg regexp="^INVITE sip:{args.callee}@" search_in="msg" check_it="true" assign_to="6"/>
    """)
    root.getElementsByTagName("Reference")[0].setAttribute("variables", "1,2,6,8")
    if args.reinvite:
        append_actions(scenario, initial, """
            <ereg regexp=".*" search_in="hdr" header="From:" assign_to="remote"/>
            <ereg regexp=".*" search_in="hdr" header="To:" assign_to="local"/>
        """)
        steps = ""
        if pause_ms:
            steps += f'<pause milliseconds="{pause_ms}"/>'
        for cseq, direction in [(10, "sendonly"), (11, "sendrecv")]:
            steps += f"""
  <send retrans="500"><![CDATA[
    INVITE [next_url] SIP/2.0
    Via: SIP/2.0/[transport] [local_ip]:[local_port];branch=[branch]
    [routes]
    From: [$local];tag=callee-[call_number]
    To: [$remote]
    Call-ID: [call_id]
    CSeq: {cseq} INVITE
    Contact: <sip:[service]@[local_ip]:[local_port];transport=[transport]>
    Max-Forwards: 10
    Content-Type: application/sdp
    Content-Length: [len]

    v=0
    o=callee 1 {cseq} IN IP4 [local_ip]
    s=Internal call
    c=IN IP4 [local_ip]
    t=0 0
    m=audio [media_port] RTP/AVP 0
    a=rtpmap:0 PCMU/8000
    a={direction}
  ]]></send>
  <recv response="100" optional="true"/>
  <recv response="200" timeout="5000">
    <action>
      <ereg regexp="m=audio [0-9]+ RTP/AVP 0" search_in="body" check_it="true" assign_to="7"/>
    </action>
  </recv>
  <send><![CDATA[
    ACK [next_url] SIP/2.0
    Via: SIP/2.0/[transport] [local_ip]:[local_port];branch=[branch]
    [routes]
    [last_From:]
    [last_To:]
    [last_Call-ID:]
    CSeq: {cseq} ACK
    Max-Forwards: 10
    Content-Length: 0

  ]]></send>
"""
            # Kamailio's workers may relay two UDP requests sent back to back in either order, and
            # the caller's strict scenario aborts if the resume INVITE overtakes the hold's ACK.
            if cseq == 10:
                steps += '<pause milliseconds="200"/>'
        steps += '<Reference variables="7"/>'
        before = [node for node in root.getElementsByTagName("recv")
                  if node.getAttribute("request") == "BYE"][0]
        for node in minidom.parseString(f"<steps>{steps}</steps>").documentElement.childNodes:
            root.insertBefore(scenario.importNode(node, True), before)
    return scenario.toxml(encoding="UTF-8").decode()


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
    callee = callee_scenario()
    callee = callee.replace(
        '<Reference variables="1,2,6,8"/>',
        '<Reference variables="1,2,3,6,8"/>')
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
    callee = callee.replace('RTP/AVP 0"', 'RTP/SAVP 0"')
    assert "inline:[$4]" in callee and "assign_to=\"3,4\"" in callee and "transport=[transport]>" in callee
    for node in minidom.parseString(callee).documentElement.childNodes:
        root.appendChild(scenario.importNode(node, True))
    return scenario.toxml(encoding="UTF-8")


def ringing_scenario(register_scenario=None):
    """cancel.xml, waiting past Kamailio's no-answer timeout for its CANCEL. With
    `register_scenario`, the callee registers first and rings on the same connection, as a TLS
    phone does; it then shares the caller's Call-ID, like the SRTP callee."""
    ring = minidom.parse(str(scenarios / "cancel.xml"))
    for node in ring.documentElement.getElementsByTagName("recv"):
        if node.getAttribute("request") == "CANCEL":
            node.setAttribute("timeout", str(ring_ms))
    if not register_scenario:
        return ring.toxml(encoding="UTF-8")
    scenario = minidom.parse(register_scenario)
    root = scenario.documentElement
    registered = root.getElementsByTagName("recv")[-1]
    action = scenario.createElement("action")
    touch = scenario.createElement("exec")
    touch.setAttribute("command", "touch registered")
    action.appendChild(touch)
    registered.appendChild(action)
    for node in ring.documentElement.childNodes:
        root.appendChild(scenario.importNode(node, True))
    xml = scenario.toxml(encoding="UTF-8").decode().replace(
        "Contact: <sip:[service]@[local_ip]:[local_port]>",
        "Contact: <sip:[service]@[local_ip]:[local_port];transport=[transport]>")
    assert "transport=[transport]>" in xml
    return xml.encode()


def send_stray_rtp(address):
    """Sends PCMU noise from one socket to every even relay port for two seconds.

    It starts once the relay has had its 3 seconds to learn each stream's peer, so a relay that
    forwards packets from any source delivers the noise into the call's echo check.
    """
    time.sleep(5)
    stray = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for sequence in range(100):
        header = struct.pack("!BBHII", 0x80, 0, sequence, sequence * 160, 0x5EED5EED)
        for port in range(20000, 20200, 2):
            stray.sendto(header + os.urandom(160), (address, port))
        time.sleep(0.02)


# A TLS callee's REGISTER and the caller's INVITE share this Call-ID. It is unique per run so
# that repeated SRTP calls do not reuse an earlier dialog.
srtp_call = f"srtp-callee-{time.time_ns()}@pbx.test"

# The consultation dialog: SIPp's fixed Call-ID, the caller's tag (its call number), and the
# callee scenario's tag.
consultation = "attended-transfer@pbx.test"

receiver = None
with tempfile.TemporaryDirectory() as directory:
    try:
        if args.callee_srtp or args.callee_tls:
            endpoint = pathlib.Path(directory) / "callee-tls.xml"
            endpoint.write_bytes(ringing_scenario(args.register_scenario) if args.no_answer
                                 else srtp_callee_scenario(args.register_scenario))
            receiver = subprocess.Popen([
                "sipp", f"{args.address}:5061", "-sf", str(endpoint), "-s", args.callee,
                "-au", args.callee, "-ap", "vm-phone-password",
                "-key", "from_user", args.callee, "-key", "aor_user", args.callee,
                "-t", "l1", "-tls_cert", "/run/client.crt", "-tls_key", "/run/client.key",
                "-mp", "8100", "-rtp_echo", "-m", "1", "-l", "1",
                "-key", "attack_script", str(scenarios / "forged-bye.py"),
                "-timeout", f"{max(20, sipp_timeout)}s", "-nostdin", "-cid_str", srtp_call,
            ], cwd=directory)
            registered = pathlib.Path(directory) / "registered"
            for _ in range(100):
                if registered.exists() or receiver.poll() is not None:
                    break
                time.sleep(0.1)
            assert registered.exists(), "TLS callee did not register"
        elif args.expected in ["200", "486", "487"] or args.no_answer:
            if not args.registered:
                subprocess.run([
                    "python3", args.register_script, args.register_address or args.address,
                    args.register_scenario, args.callee, "vm-phone-password", "--local-port", args.port,
                ], check=True, timeout=20)
            endpoint = {"200": scenarios / "callee.xml", "486": args.busy_scenario,
                        "487": scenarios / "cancel.xml"}.get(args.expected)
            if args.expected == "200":
                endpoint = pathlib.Path(directory) / "callee.xml"
                endpoint.write_text(callee_scenario())
            if args.no_answer:
                endpoint = pathlib.Path(directory) / "callee-ringing.xml"
                endpoint.write_bytes(ringing_scenario())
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
                "-key", "attack_script",
                "/dev/null" if args.replaces or args.call_id else str(scenarios / "forged-bye.py"),
                "-timeout", f"{sipp_timeout}s", "-nostdin",
            ], cwd=directory)
        path = pathlib.Path(directory) / "caller.xml"
        path.write_bytes(caller_scenario(
            args.expected, g723=args.g723, answer_pcmu=args.callee_g723,
            opus=args.opus, reinvite=args.reinvite, talk_ms=9000 if args.stray_rtp else 3000,
            final_timeout_ms=ring_ms if args.no_answer else None))
        if args.stray_rtp:
            threading.Thread(target=send_stray_rtp, args=(args.address,), daemon=True).start()
        # SIPp counts an echo arriving later than the next 20 ms send as an error, which CPU contention causes.
        command = [
            "sipp", f"{args.address}:5060", "-sf", str(path), "-s", args.target,
            "-au", args.caller, "-ap", "vm-phone-password",
            "-key", "from_user", args.from_user or args.caller,
            "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1",
            "-t", args.transport,
            "-timeout", f"{sipp_timeout}s", "-nostdin", "-audiotolerance", "0.5",
            "-rtpcheck_debug",
        ]
        if args.callee_srtp or args.callee_tls:
            command += ["-cid_str", srtp_call]
        if args.call_id:
            command += ["-cid_str", args.call_id]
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
                "sipp", f"{args.address}:5060", "-sf", str(takeover_path), "-s", args.target,
                "-au", args.replaces, "-ap", "vm-phone-password", "-key", "from_user", args.replaces,
                "-p", "7004", "-mp", "8004", "-m", "1", "-l", "1", "-timeout", "15s", "-nostdin",
                *(["-audiotolerance", "0.5"] if args.replaces_expected == "200" else []),
            ], timeout=25, cwd=takeover)
            assert transferee.returncode == 0, f"Transferee scenario failed: {transferee.returncode}"
            result = subprocess.CompletedProcess(command, caller.wait(timeout=25))
        else:
            result = subprocess.run(command, timeout=10 + sipp_timeout, cwd=directory)
        if result.returncode != (253 if args.rtp_failure else 0):
            for log in pathlib.Path(directory).glob("debugafile"):
                lines = log.read_text().splitlines()
                print(f"RTP check: {sum('NODATA' in line for line in lines)} empty reads, "
                      f"{sum('COMPARISON FAILED' in line for line in lines)} mismatched payloads")
                print("\n".join(lines[-8:]))
        assert result.returncode == (253 if args.rtp_failure else 0), result.returncode
        if receiver:
            assert receiver.wait(timeout=10) == 0, "Callee scenario failed"
        if args.expected == "200" and not args.replaces and not args.call_id:
            assert (pathlib.Path(directory) / "forged-bye-passed").exists(), "Forged BYE check failed"
    finally:
        if receiver and receiver.poll() is None:
            receiver.terminate()
            receiver.wait(timeout=5)
