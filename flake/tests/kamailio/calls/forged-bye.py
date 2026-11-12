import pathlib
import socket
import sys

address, call_id, caller_tag, callee_tag = sys.argv[1:]
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
    peer.bind(("0.0.0.0", 7002))
    peer.settimeout(3)
    request = "\r\n".join([
        "BYE sip:target@198.51.100.1 SIP/2.0",
        "Via: SIP/2.0/UDP 127.0.0.1:7002;branch=z9hG4bK-forged;rport",
        f"From: <sip:caller@pbx.test>;tag={caller_tag}",
        f"To: <sip:callee@pbx.test>;tag={callee_tag}",
        f"Call-ID: {call_id}",
        "CSeq: 3 BYE",
        f"Route: <sip:{address}:5060;lr>",
        "Max-Forwards: 10",
        "Content-Length: 0", "", "",
    ])
    peer.sendto(request.encode("ascii"), (address, 5060))
    response = peer.recv(4096)
    assert response.startswith(b"SIP/2.0 403 "), response
pathlib.Path("forged-bye-passed").touch()
