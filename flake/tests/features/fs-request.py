"""Sends one OPTIONS or INVITE straight to a FreeSWITCH on port 5080, as Kamailio would, and prints
every response's status line and Retry-After header. A final INVITE response is acknowledged."""

import re
import socket
import sys
import uuid

address, method = sys.argv[1], sys.argv[2]
tag = uuid.uuid4().hex
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
    peer.connect((address, 5080))
    peer.settimeout(5)
    local, port = peer.getsockname()
    target = "sip:104@pbx.test" if method == "INVITE" else f"sip:{address}:5080"
    via = f"Via: SIP/2.0/UDP {local}:{port};branch=z9hG4bK-{tag};rport"
    headers = [
        via,
        "Max-Forwards: 10",
        f"From: <sip:probe@pbx.test>;tag={tag}",
        f"To: <{target}>",
        f"Call-ID: {tag}",
    ]
    body = ""
    if method == "INVITE":
        body = (
            f"v=0\r\no=probe 1 1 IN IP4 {local}\r\ns=probe\r\nc=IN IP4 {local}\r\nt=0 0\r\n"
            "m=audio 9 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n"
        )
        headers += [f"Contact: <sip:probe@{local}:{port}>", "Content-Type: application/sdp"]
    request = "\r\n".join(
        [f"{method} {target} SIP/2.0", *headers, f"CSeq: 1 {method}", f"Content-Length: {len(body)}", "", body]
    )
    peer.send(request.encode("ascii"))
    while True:
        response = peer.recv(4096).decode("ascii", "replace")
        status = response.split("\r\n", 1)[0]
        retry = re.search(r"^Retry-After:.*$", response, re.MULTILINE | re.IGNORECASE)
        print(status + (" | " + retry[0] if retry else ""))
        if not status.startswith("SIP/2.0 1"):
            break
    if method == "INVITE":
        to = re.search(r"^(To|t):.*$", response, re.MULTILINE | re.IGNORECASE)
        assert to, response
        ack = "\r\n".join(
            [f"ACK {target} SIP/2.0", via, "Max-Forwards: 10", f"From: <sip:probe@pbx.test>;tag={tag}",
             to[0], f"Call-ID: {tag}", "CSeq: 1 ACK", "Content-Length: 0", "", ""]
        )
        peer.send(ack.encode("ascii"))
