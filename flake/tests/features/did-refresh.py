"""Refreshes a DID call's session as the DID provider, from another address than it called from."""

import pathlib
import socket
import sys

address, source, call_id, from_header, to_header, target, routes, contact = (
    value.strip() for value in sys.argv[1:]
)
media = contact.split("@", 1)[1].split(":", 1)[0]
sdp = "\r\n".join([
    "v=0",
    f"o=caller 1 2 IN IP4 {media}",
    "s=IVR call",
    f"c=IN IP4 {media}",
    "t=0 0",
    "m=audio 8000 RTP/AVP 0",
    "a=rtpmap:0 PCMU/8000",
    "a=sendrecv", "",
])


def request(method, branch, body=""):
    lines = [
        f"{method} {target} SIP/2.0",
        f"Via: SIP/2.0/UDP {source}:6003;branch=z9hG4bK-did-{branch};rport",
        from_header,
        to_header,
        f"Call-ID: {call_id}",
        f"CSeq: 3 {method}",
        routes,
        f"Contact: <{contact}>",
        "Max-Forwards: 10",
    ]
    if body:
        lines.append("Content-Type: application/sdp")
    lines += [f"Content-Length: {len(body)}", "", body]
    return "\r\n".join(lines).encode("ascii")


with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
    peer.bind((source, 6003))
    peer.settimeout(5)
    peer.sendto(request("INVITE", "refresh", sdp), (address, 5060))
    response = peer.recv(4096)
    while response.startswith(b"SIP/2.0 1"):
        response = peer.recv(4096)
    assert response.startswith(b"SIP/2.0 200 "), response
    peer.sendto(request("ACK", "refresh-ack"), (address, 5060))
pathlib.Path("did-refresh-passed").touch()
