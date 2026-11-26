"""Plays a FreeSWITCH node that answers Kamailio's probes but refuses calls, as a full one does.

Appends the Call-ID of every refused INVITE to the log file."""

import socket
import sys

address, log = sys.argv[1:]
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.bind((address, 5080))
    while True:
        data, peer = sock.recvfrom(65535)
        head = data.decode("utf-8", "replace").split("\r\n\r\n", 1)[0].split("\r\n")
        method = head[0].split(" ", 1)[0]
        if method not in ("OPTIONS", "INVITE"):
            continue
        headers = [line for line in head[1:] if line.split(":", 1)[0].strip().lower()
                   in ("via", "v", "from", "f", "to", "t", "call-id", "i", "cseq")]
        headers = [f"{line};tag=refusing" if line.lower().startswith(("to:", "t:")) and ";tag=" not in line
                   else line for line in headers]
        status = "200 OK" if method == "OPTIONS" else "503 Maximum Calls In Progress"
        response = "\r\n".join([f"SIP/2.0 {status}", *headers, "Content-Length: 0", "", ""])
        sock.sendto(response.encode("utf-8"), peer)
        if method == "INVITE":
            call_id = next(line.split(":", 1)[1].strip() for line in headers
                           if line.split(":", 1)[0].strip().lower() in ("call-id", "i"))
            with open(log, "a") as file:
                file.write(call_id + "\n")
