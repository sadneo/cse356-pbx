"""Calls a DID through a record-routing proxy, stays silent, and checks FreeSWITCH's hangup.

The DID provider's proxy forwards the call from its own address with its own Record-Route entry,
while the Contact names the caller behind it. When the menu times out and hangs up, the BYE must
reach the proxy addressed to that Contact, so the proxy can deliver it."""

import re
import socket
import sys
import uuid

server, proxy, number = sys.argv[1:]
proxy_port = 7002
# The caller behind the proxy; only the proxy can reach this address.
contact = "sip:+15555550123@192.0.2.10:5099"
call_id = f"{uuid.uuid4()}@did-proxy"
from_header = f"From: <sip:+15555550123@{proxy}>;tag=did-proxy"
sdp = "\r\n".join([
    "v=0",
    f"o=caller 1 1 IN IP4 {proxy}",
    "s=DID call",
    f"c=IN IP4 {proxy}",
    "t=0 0",
    "m=audio 8400 RTP/AVP 0",
    "a=rtpmap:0 PCMU/8000",
    "a=sendrecv", "",
])


def headers(message):
    """Returns the start line and (name, value) pairs, splitting comma-joined Record-Route values."""
    head = message.split("\r\n\r\n", 1)[0].split("\r\n")
    pairs = []
    for line in head[1:]:
        name, value = line.split(":", 1)
        name, value = name.strip().lower(), value.strip()
        if name == "record-route":
            pairs += [("record-route", part.strip()) for part in re.findall(r"<[^>]+>[^,]*", value)]
        else:
            pairs.append((name, value))
    return head[0], pairs


def first(pairs, name):
    return next(value for key, value in pairs if key == name)


def receive(peer):
    return peer.recv(65535).decode("ascii", "replace")


with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
    peer.bind((proxy, proxy_port))
    peer.settimeout(20)
    invite = "\r\n".join([
        f"INVITE sip:{number}@{server} SIP/2.0",
        f"Via: SIP/2.0/UDP {proxy}:{proxy_port};branch=z9hG4bK-did-proxy-invite;rport",
        f"Record-Route: <sip:{proxy}:{proxy_port};lr>",
        from_header,
        f"To: <sip:{number}@{server}>",
        f"Call-ID: {call_id}",
        "CSeq: 1 INVITE",
        f"Contact: <{contact}>",
        "Max-Forwards: 10",
        "Content-Type: application/sdp",
        f"Content-Length: {len(sdp)}", "", sdp,
    ])
    peer.sendto(invite.encode("ascii"), (server, 5060))
    response = receive(peer)
    while response.startswith("SIP/2.0 1"):
        response = receive(peer)
    assert response.startswith("SIP/2.0 200 "), response
    _, pairs = headers(response)
    # The proxy would remove its own entry before the caller sees the route set.
    routes = [value for key, value in reversed(pairs) if key == "record-route" and f"{proxy}:{proxy_port}" not in value]
    target = re.search(r"<([^>]+)>", first(pairs, "contact")).group(1)
    ack = "\r\n".join([
        f"ACK {target} SIP/2.0",
        f"Via: SIP/2.0/UDP {proxy}:{proxy_port};branch=z9hG4bK-did-proxy-ack;rport",
        *[f"Route: {route}" for route in routes],
        from_header,
        f"To: {first(pairs, 'to')}",
        f"Call-ID: {call_id}",
        "CSeq: 1 ACK",
        "Max-Forwards: 10",
        "Content-Length: 0", "", "",
    ])
    peer.sendto(ack.encode("ascii"), (server, 5060))
    # The menu waits 5 seconds for a digit, then hangs up.
    while True:
        message = receive(peer)
        if message.startswith("SIP/2.0 "):
            continue
        start, pairs = headers(message)
        method, uri, _ = start.split(" ", 2)
        reply = "\r\n".join([
            "SIP/2.0 200 OK",
            *[f"Via: {value}" for key, value in pairs if key == "via"],
            f"From: {first(pairs, 'from')}",
            f"To: {first(pairs, 'to')}",
            f"Call-ID: {call_id}",
            f"CSeq: {first(pairs, 'cseq')}",
            "Content-Length: 0", "", "",
        ])
        peer.sendto(reply.encode("ascii"), (server, 5060))
        if method == "BYE":
            assert uri == contact, f"BYE addressed to {uri}, expected the caller's contact {contact}"
            break
