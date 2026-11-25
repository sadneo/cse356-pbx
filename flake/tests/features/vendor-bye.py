"""Hangs up a PSTN call as the vendor, from another port than the one that answered it."""

import pathlib
import re
import socket
import sys
import time

local, address, call_id, caller, vendor, contact, routes = (value.strip() for value in sys.argv[1:])
target = re.search(r"<([^>]+)>", contact)
target = target.group(1) if target else contact
# The caller checks 3 seconds of echoed audio before it expects the BYE.
time.sleep(4)
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
    peer.bind((local, 6002))
    peer.settimeout(5)
    request = "\r\n".join([
        f"BYE {target} SIP/2.0",
        f"Via: SIP/2.0/UDP {local}:6002;branch=z9hG4bK-vendor-bye;rport",
        f"From: {vendor}",
        f"To: {caller}",
        f"Call-ID: {call_id}",
        "CSeq: 2 BYE",
        f"Route: {routes}",
        "Max-Forwards: 10",
        "Content-Length: 0", "", "",
    ])
    peer.sendto(request.encode("ascii"), (address, 5060))
    response = peer.recv(4096)
    while response.startswith(b"SIP/2.0 1"):
        response = peer.recv(4096)
    assert response.startswith(b"SIP/2.0 200 "), response
pathlib.Path("vendor-bye-passed").touch()
