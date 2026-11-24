"""A TLS registrar stub for checks.staging-load-vm.

Challenges each REGISTER, accepts the digest of --password, and prints one JSON line per event:
register (user, port), closed (port), and for --call the outcome of one call to each phone. With
--call it calls a phone once, over the connection the phone registered on, as the SIP edge does.
SIGUSR1 closes every connection; SIGUSR2 drops them.
"""

import argparse
import asyncio
import hashlib
import json
import re
import signal
import ssl
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--listen", required=True)
parser.add_argument("--port", type=int, default=5061)
parser.add_argument("--cert", required=True)
parser.add_argument("--key", required=True)
parser.add_argument("--realm", required=True)
parser.add_argument("--password", required=True)
parser.add_argument("--call", action="store_true")
args = parser.parse_args()

connections = set()


def log(**event):
    print(json.dumps(event), flush=True)


def md5(text):
    return hashlib.md5(text.encode()).hexdigest()


def header(message, name):
    match = re.search(rf"^{name}:[ \t]*(.*?)\r?$", message, re.M | re.I)
    return match and match.group(1)


async def read(reader):
    head = (await reader.readuntil(b"\r\n\r\n")).decode()
    await reader.readexactly(int(header(head, "Content-Length") or 0))
    return head


def reply(request, status, *extra):
    to = header(request, "To")
    lines = [
        f"SIP/2.0 {status}",
        f"Via: {header(request, 'Via')}",
        f"From: {header(request, 'From')}",
        f"To: {to}" + ("" if ";tag=" in to else ";tag=stub"),
        f"Call-ID: {header(request, 'Call-ID')}",
        f"CSeq: {header(request, 'CSeq')}",
        *extra,
        "Content-Length: 0",
        "",
        "",
    ]
    return "\r\n".join(lines).encode()


def user_of(request):
    """The authenticated user, None without credentials, or False for a wrong digest."""
    authorization = header(request, "Authorization")
    if not authorization:
        return None
    fields = dict(re.findall(r'(\w+)="?([^",]*)"?', authorization))
    ha1 = md5(f"{fields['username']}:{args.realm}:{args.password}")
    expected = md5(f"{ha1}:{fields['nonce']}:{md5('REGISTER:' + fields['uri'])}")
    return fields["username"] if fields.get("response") == expected else False


async def call(writer, responses, user, address, port):
    call_id = uuid.uuid4().hex
    queue = responses[call_id] = asyncio.Queue()
    sdp = (f"v=0\r\no=stub 1 1 IN IP4 {args.listen}\r\ns=-\r\nc=IN IP4 {args.listen}\r\nt=0 0\r\n"
           "m=audio 4000 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n")

    def send(method, cseq, to_tag="", body=""):
        writer.write((
            f"{method} sip:{user}@{address}:{port};transport=tls SIP/2.0\r\n"
            f"Via: SIP/2.0/TLS {args.listen}:{args.port};branch=z9hG4bK{uuid.uuid4().hex}\r\n"
            f"From: <sip:stub@{args.realm}>;tag=stub\r\n"
            f"To: <sip:{user}@{args.realm}>{to_tag}\r\n"
            f"Call-ID: {call_id}\r\nCSeq: {cseq} {method}\r\nMax-Forwards: 70\r\n"
            f"Contact: <sip:stub@{args.listen}:{args.port};transport=tls>\r\n"
            + ("Content-Type: application/sdp\r\n" if body else "")
            + f"Content-Length: {len(body)}\r\n\r\n{body}"
        ).encode())

    async def final():
        while True:
            response = await asyncio.wait_for(queue.get(), 10)
            if int(response.split()[1]) >= 200:
                return response

    try:
        send("INVITE", 1, body=sdp)
        answer = await final()
        if not answer.startswith("SIP/2.0 200"):
            raise RuntimeError(answer.splitlines()[0])
        tag = ";tag=" + re.search(r";tag=([^;>\s]+)", header(answer, "To")).group(1)
        send("ACK", 1, tag)
        await asyncio.sleep(1)
        send("BYE", 2, tag)
        log(event="answered", user=user, bye=(await final()).splitlines()[0])
    except Exception as error:
        log(event="call-failed", user=user, error=repr(error))


async def phone(reader, writer):
    address, port = writer.get_extra_info("peername")[:2]
    connections.add(writer)
    responses = {}
    called = False
    try:
        while True:
            message = await read(reader)
            if message.startswith("SIP/2.0"):
                queue = responses.get(header(message, "Call-ID"))
                if queue:
                    queue.put_nowait(message)
                continue
            if not message.startswith("REGISTER"):
                continue
            user = user_of(message)
            if user is None:
                nonce = uuid.uuid4().hex
                writer.write(reply(message, "401 Unauthorized",
                                   f'WWW-Authenticate: Digest realm="{args.realm}", nonce="{nonce}"'))
            elif user is False:
                writer.write(reply(message, "403 Forbidden"))
            else:
                writer.write(reply(message, "200 OK", f"Contact: {header(message, 'Contact')};expires=300"))
                log(event="register", user=user, port=port)
                if args.call and not called:
                    called = True
                    asyncio.create_task(call(writer, responses, user, address, port))
    except (asyncio.IncompleteReadError, ConnectionError, ssl.SSLError):
        pass
    finally:
        connections.discard(writer)
        writer.close()
        log(event="closed", port=port)


async def main():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(args.cert, args.key)
    server = await asyncio.start_server(phone, args.listen, args.port, ssl=context, backlog=4096)

    def close(drop):
        log(event="signal", drop=drop, connections=len(connections))
        for writer in list(connections):
            # abort() drops the connection without a TLS close_notify, as a Kamailio that stops does.
            writer.transport.abort() if drop else writer.close()

    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGUSR1, close, False)
    loop.add_signal_handler(signal.SIGUSR2, close, True)
    async with server:
        await server.serve_forever()


asyncio.run(main())
