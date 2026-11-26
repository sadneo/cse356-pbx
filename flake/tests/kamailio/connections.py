"""Hold authenticated contacts across a controlled disconnect and reconnect."""

import argparse
from email.parser import Parser
import hashlib
import pathlib
import re
import socket
import ssl
import time
import uuid
from urllib.request import parse_http_list, parse_keqv_list

from websockets.sync.client import connect


parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("transport", choices=["tcp", "tls", "wss"])
parser.add_argument("directory", type=pathlib.Path)
parser.add_argument("--crlf", type=float, help="seconds between CRLF keepalives while waiting to close")
parser.add_argument("--expires", type=int, default=300)
args = parser.parse_args()
args.directory.mkdir()
context = ssl.create_default_context(cafile="/run/test-ca.crt")


def headers(message):
    return Parser().parsestr(message.split("\r\n", 1)[1])


class Phone:
    def __init__(self):
        port = {"tcp": 5060, "tls": 5061, "wss": 8443}[args.transport]
        raw = socket.create_connection((args.address, port), timeout=15)
        self.ip, self.port = raw.getsockname()
        self.buffer = b""
        if args.transport == "wss":
            self.connection = connect(
                f"wss://{args.address}:8443", sock=raw, ssl=context,
                server_hostname="pbx.test", origin="https://pbx.test",
                subprotocols=["sip"], open_timeout=30, close_timeout=2,
            )
        elif args.transport == "tls":
            self.connection = context.wrap_socket(raw, server_hostname="pbx.test")
        else:
            self.connection = raw
        transport = "ws" if args.transport == "wss" else args.transport
        self.contact = f"sip:phone_t@{self.ip}:{self.port};transport={transport}"

    def send(self, message):
        if args.transport == "wss":
            self.connection.send(message)
        else:
            self.connection.sendall(message.encode())

    def recv(self, timeout=15):
        if args.transport == "wss":
            return self.connection.recv(timeout=timeout)
        self.connection.settimeout(timeout)
        while True:
            if b"\r\n\r\n" in self.buffer:
                head, body = self.buffer.split(b"\r\n\r\n", 1)
                size = int(headers(head.decode() + "\r\n")["Content-Length"] or 0)
                if len(body) >= size:
                    message = head + b"\r\n\r\n" + body[:size]
                    self.buffer = body[size:]
                    return message.decode()
            chunk = self.connection.recv(65536)
            assert chunk, "Connection closed before SIP message"
            self.buffer += chunk

    def register(self):
        call_id = uuid.uuid4().hex
        authorization = ""
        for cseq, expected in [(1, "401"), (2, "200")]:
            self.send("\r\n".join([
                "REGISTER sip:pbx.test SIP/2.0",
                f"Via: SIP/2.0/{args.transport.upper()} {self.ip}:{self.port};branch=z9hG4bK{uuid.uuid4().hex}",
                "From: <sip:phone_t@pbx.test>;tag=cleanup",
                "To: <sip:phone_t@pbx.test>",
                f"Call-ID: {call_id}", f"CSeq: {cseq} REGISTER",
                f"Contact: <{self.contact}>", f"Expires: {args.expires}", "Max-Forwards: 10",
                *([authorization] if authorization else []),
                "Content-Length: 0", "", "",
            ]))
            response = self.recv()
            assert response.startswith(f"SIP/2.0 {expected} "), response
            if expected == "401":
                challenge = headers(response)["WWW-Authenticate"]
                fields = parse_keqv_list(parse_http_list(challenge.removeprefix("Digest ")))
                assert fields.get("algorithm", "MD5") == "MD5", fields
                assert "auth" in fields["qop"].split(","), fields
                nonce, realm, cnonce = fields["nonce"], fields["realm"], uuid.uuid4().hex
                md5 = lambda value: hashlib.md5(value.encode()).hexdigest()
                ha1 = md5(f"phone_t:{realm}:vm-phone-password")
                ha2 = md5("REGISTER:sip:pbx.test")
                digest = md5(f"{ha1}:{nonce}:00000001:{cnonce}:auth:{ha2}")
                authorization = (
                    f'Authorization: Digest username="phone_t", realm="{realm}", '
                    f'nonce="{nonce}", uri="sip:pbx.test", response="{digest}", '
                    f'algorithm=MD5, qop=auth, nc=00000001, cnonce="{cnonce}"'
                )

    def ping(self):
        # RFC 5626 keepalive: the edge answers a double CRLF with a single one.
        self.send("\r\n\r\n")
        self.connection.settimeout(15)
        pong = self.connection.recv(16)
        assert pong == b"\r\n", pong

    def close(self):
        self.connection.close()


def marker(name, text=""):
    (args.directory / name).write_text(text)


def wait(name):
    # Long enough for a phone to outlive the edge's idle connection lifetime.
    deadline = time.monotonic() + 900
    ping = time.monotonic() + (args.crlf or 0)
    while not (args.directory / name).exists():
        assert time.monotonic() < deadline, f"Timed out waiting for {name}"
        if args.crlf and time.monotonic() >= ping:
            phone.ping()
            ping += args.crlf
        time.sleep(0.02)


phone = Phone()
try:
    phone.register()
    marker("a", phone.contact)
    wait("close")
    phone.close()
    marker("closed")
    wait("reconnect")
    phone = Phone()
    phone.register()
    marker("b", phone.contact)
    branches = set()
    deadline = time.monotonic() + 30
    acknowledged = False
    while time.monotonic() < deadline:
        try:
            message = phone.recv(timeout=1 if acknowledged else 5)
        except TimeoutError:
            assert acknowledged, "No ACK for declined call"
            break
        if message.startswith("INVITE "):
            request = headers(message)
            branch = re.search(r";branch=([^;\s]+)", request["Via"]).group(1)
            branches.add((request["Call-ID"], request["CSeq"], branch))
            assert message.startswith(f"INVITE {phone.contact} SIP/2.0"), message
            phone.send("\r\n".join([
                "SIP/2.0 603 Decline",
                *[f"Via: {via}" for via in request.get_all("Via")],
                f'From: {request["From"]}', f'To: {request["To"]};tag=cleanup',
                f'Call-ID: {request["Call-ID"]}', f'CSeq: {request["CSeq"]}',
                "Content-Length: 0", "", "",
            ]))
        elif message.startswith("ACK "):
            # Keep collecting briefly so extra branches cannot hide behind the first ACK.
            acknowledged = True
    assert len(branches) == 1, branches
    marker("passed", repr(branches))
    wait("finish")
finally:
    phone.close()
