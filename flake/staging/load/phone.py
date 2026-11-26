"""TLS phones for pbx-load: many phones in one asyncio process.

Each phone registers with digest authentication over its own TLS connection, re-registers every
expires - 10 seconds, answers calls on that connection and echoes their RTP, and stops after
--hold seconds. In reconnect mode a phone closes its connection and registers from a new one
instead of re-registering. When the edge closes a connection, the phone reconnects and registers
again at once.

Statistics use SIPp's file formats in the working directory, counting REGISTER transactions as
calls: <name>_<pid>_.csv every second (with the event loop's worst lag), <name>_<pid>_rtt.csv
(connect or REGISTER to 200 OK) and <name>_<pid>_error_codes.csv.
"""

import argparse
import asyncio
import collections
import datetime
import hashlib
import os
import re
import ssl
import sys
import time
import uuid

import guard

TIMEOUT = 10
# shortcut: a phone whose registration fails retries after a fixed delay; add backoff if storms need it.
RETRY = 10
COMPACT = {"via": "v", "from": "f", "to": "t", "call-id": "i", "contact": "m", "content-length": "l"}

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("mode", choices=["register", "reconnect"])
parser.add_argument("--name", required=True, help="statistics file prefix")
parser.add_argument("--target", required=True, help="the SIP edge")
parser.add_argument("--port", type=int, default=5061)
parser.add_argument("--local", required=True, help="source IP")
parser.add_argument("--realm", required=True)
parser.add_argument("--users", required=True, help="SIPp injection file: user;password;...")
parser.add_argument("--rate", type=float, required=True, help="phones started per second")
parser.add_argument("--limit", type=int, required=True, help="phones running at once")
parser.add_argument("--count", type=int, required=True, help="phones in total; users repeat")
parser.add_argument("--hold", type=float, required=True, help="seconds each phone runs")
parser.add_argument("--expires", type=int, required=True, help="registration lifetime; phones refresh 10 s before")
args = parser.parse_args()
args.target = guard.require_staging(args.target)

users = [line.split(";")[:2] for line in open(args.users).read().splitlines()[1:] if line]
context = ssl.create_default_context()
context.check_hostname = False
context.verify_mode = ssl.CERT_NONE
counters = collections.Counter()
codes, setup_times = [], []


class Failed(Exception):
    """A registration that did not end in 200 OK: a SIP status code or a SIPp failure name."""


def header(message, name, all_values=False):
    names = name if name.lower() not in COMPACT else f"(?:{name}|{COMPACT[name.lower()]})"
    values = re.findall(rf"^{names}[ \t]*:[ \t]*(.*?)\r?$", message, re.M | re.I)
    return values if all_values else (values[0] if values else None)


def md5(text):
    return hashlib.md5(text.encode()).hexdigest()


class Connection:
    """One TLS connection: sends requests, queues responses, and answers incoming requests."""

    def __init__(self, reader, writer, user):
        self.reader, self.writer, self.user = reader, writer, user
        self.local_port = writer.get_extra_info("sockname")[1]
        self.responses = asyncio.Queue()
        self.media = {}
        self.closed = asyncio.Event()
        self.task = asyncio.create_task(self.read())

    def send(self, text):
        self.writer.write(text.replace("\n", "\r\n").encode())

    async def read(self):
        try:
            while True:
                head = (await self.reader.readuntil(b"\r\n\r\n")).lstrip(b"\r\n").decode()
                body = await self.reader.readexactly(int(header(head, "Content-Length") or 0)) if head else b""
                if head.startswith("SIP/2.0 "):
                    self.responses.put_nowait(head)
                elif head:
                    await self.answer(head, body)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, OSError, ssl.SSLError):
            pass
        finally:
            self.closed.set()
            for transport in self.media.values():
                transport.close()

    async def answer(self, request, body):
        method, call_id = request.split(" ", 1)[0], header(request, "Call-ID")
        if method == "ACK":
            return
        extra, sdp = "", ""
        if method == "INVITE":
            if call_id not in self.media:
                counters["IncomingCall(C)"] += 1
                self.media[call_id], _ = await asyncio.get_running_loop().create_datagram_endpoint(
                    Echo, local_addr=(args.local, 0))
            port = self.media[call_id].get_extra_info("sockname")[1]
            sdp = (f"v=0\no=phone 1 1 IN IP4 {args.local}\ns=-\nc=IN IP4 {args.local}\nt=0 0\n"
                   f"m=audio {port} RTP/AVP 0\na=rtpmap:0 PCMU/8000\na=sendrecv\n")
            extra = "".join(f"Record-Route: {route}\n" for route in header(request, "Record-Route", True))
            extra += (f"Contact: <sip:{self.user}@{args.local}:{self.local_port};transport=tls>\n"
                      "Content-Type: application/sdp\n")
        elif method == "BYE" and call_id in self.media:
            self.media.pop(call_id).close()
        to = header(request, "To")
        vias = "".join(f"Via: {via}\n" for via in header(request, "Via", True))
        tag = "" if ";tag=" in to else ";tag=" + uuid.uuid4().hex[:8]
        length = len(sdp) + sdp.count("\n")  # send() turns each \n into \r\n
        self.send(f"SIP/2.0 200 OK\n{vias}From: {header(request, 'From')}\nTo: {to}{tag}\n"
                  f"Call-ID: {call_id}\nCSeq: {header(request, 'CSeq')}\n{extra}"
                  f"Content-Length: {length}\n\n{sdp}")

    async def final(self):
        """The next final response, or Failed when it does not come or the connection closes."""
        while True:
            get = asyncio.ensure_future(self.responses.get())
            closed = asyncio.ensure_future(self.closed.wait())
            done, _ = await asyncio.wait({get, closed}, timeout=TIMEOUT, return_when=asyncio.FIRST_COMPLETED)
            closed.cancel()
            if get not in done:
                get.cancel()
                raise Failed("FailedTcpClosed" if closed in done else "FailedTimeoutOnRecv")
            if int(get.result().split()[1]) >= 200:
                return get.result()


class Echo(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, address):
        self.transport.sendto(data, address)


class Phone:
    def __init__(self, user, password):
        self.user, self.password = user, password
        self.call_id, self.cseq, self.tag = uuid.uuid4().hex, 0, uuid.uuid4().hex[:8]

    def register_request(self, connection, authorization=""):
        self.cseq += 1
        return (
            f"REGISTER sip:{args.realm} SIP/2.0\n"
            f"Via: SIP/2.0/TLS {args.local}:{connection.local_port};branch=z9hG4bK{uuid.uuid4().hex};rport\n"
            f"From: <sip:{self.user}@{args.realm}>;tag={self.tag}\n"
            f"To: <sip:{self.user}@{args.realm}>\n"
            f"Call-ID: {self.call_id}\nCSeq: {self.cseq} REGISTER\n"
            f"Contact: <sip:{self.user}@{args.local}:{connection.local_port};transport=tls>\n"
            f"Expires: {args.expires}\nMax-Forwards: 70\n{authorization}Content-Length: 0\n\n"
        )

    def authorization(self, challenge):
        name = "Proxy-Authorization" if challenge.startswith("SIP/2.0 407") else "Authorization"
        line = header(challenge, "Proxy-Authenticate" if name == "Proxy-Authorization" else "WWW-Authenticate")
        fields = dict(re.findall(r'(\w+)="?([^",]*)"?', line))
        uri = f"sip:{args.realm}"
        ha1 = md5(f"{self.user}:{fields['realm']}:{self.password}")
        ha2 = md5(f"REGISTER:{uri}")
        value = f'Digest username="{self.user}", realm="{fields["realm"]}", nonce="{fields["nonce"]}", uri="{uri}"'
        if "auth" in fields.get("qop", "").split(","):
            cnonce = uuid.uuid4().hex[:16]
            response = md5(f"{ha1}:{fields['nonce']}:00000001:{cnonce}:auth:{ha2}")
            value += f', qop=auth, nc=00000001, cnonce="{cnonce}"'
        else:
            response = md5(f"{ha1}:{fields['nonce']}:{ha2}")
        value += f', response="{response}", algorithm=MD5'
        if "opaque" in fields:
            value += f', opaque="{fields["opaque"]}"'
        return f"{name}: {value}\n"

    async def register(self, connection, started):
        counters["TotalCallCreated"] += 1
        connection.send(self.register_request(connection))
        response = await connection.final()
        if response.split()[1] in ("401", "407"):
            connection.send(self.register_request(connection, self.authorization(response)))
            response = await connection.final()
        if response.split()[1] != "200":
            raise Failed(response.split()[1])
        counters["SuccessfulCall(C)"] += 1
        setup_times.append(1000 * (time.monotonic() - started))

    async def session(self, stop):
        """Registers on a new connection; returns when it should reconnect or stop."""
        started = time.monotonic()
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection(
                args.target, args.port, ssl=context, local_addr=(args.local, 0)), TIMEOUT)
        except (OSError, asyncio.TimeoutError, ssl.SSLError) as error:
            counters["TotalCallCreated"] += 1
            raise Failed("FailedTcpConnect") from error
        connection = Connection(reader, writer, self.user)
        try:
            await self.register(connection, started)
            counters["CurrentCall"] += 1
            try:
                while (left := stop - time.monotonic()) > 0:
                    try:
                        await asyncio.wait_for(connection.closed.wait(), min(left, args.expires - 10))
                        counters["Dropped(C)"] += 1
                        return
                    except asyncio.TimeoutError:
                        pass
                    if args.mode == "reconnect" or time.monotonic() >= stop:
                        return
                    await self.register(connection, time.monotonic())
            finally:
                counters["CurrentCall"] -= 1
        finally:
            writer.close()
            connection.task.cancel()

    async def run(self):
        stop = time.monotonic() + args.hold
        while time.monotonic() < stop:
            try:
                await self.session(stop)
            except Failed as failure:
                print(f"phone.py: {self.user}: {failure} {failure.__cause__ or ''}", file=sys.stderr, flush=True)
                counters["FailedCall(C)"] += 1
                reason = str(failure)
                counters[reason + "(C)" if reason.startswith("Failed") else "FailedUnexpectedMessage(C)"] += 1
                if not reason.startswith("Failed"):
                    codes.append(reason)
                await asyncio.sleep(min(RETRY, max(0, stop - time.monotonic())))


COLUMNS = ["StartTime", "LastResetTime", "CurrentTime", "ElapsedTime(C)", "TotalCallCreated", "OutgoingCall(C)",
           "IncomingCall(C)", "CurrentCall", "SuccessfulCall(C)", "FailedCall(C)", "FailedTcpConnect(C)",
           "FailedTcpClosed(C)", "FailedTimeoutOnRecv(C)", "FailedUnexpectedMessage(C)", "Retransmissions(C)",
           "DeadCallMsgs(C)", "Dropped(C)", "LoopLagMax(ms)"]
prefix = f"{args.name}_{os.getpid()}_"
begin = time.time()


def stamp(seconds):
    moment = datetime.datetime.fromtimestamp(seconds)
    return f"{moment:%Y-%m-%d}\t{moment:%H:%M:%S.%f}\t{seconds:.6f}"


def write_statistics():
    now = time.time()
    counters["OutgoingCall(C)"] = counters["TotalCallCreated"]
    row = {**counters, "StartTime": stamp(begin), "LastResetTime": stamp(begin), "CurrentTime": stamp(now),
           "ElapsedTime(C)": f"{now - begin:.3f}"}
    with open(prefix + ".csv", "a") as file:
        if file.tell() == 0:
            file.write(";".join(COLUMNS) + ";\n")
        file.write(";".join(str(row.get(column, 0)) for column in COLUMNS) + ";\n")
    with open(prefix + "rtt.csv", "a") as file:
        if file.tell() == 0:
            file.write("Date_ms;response_time_ms;rtd_no\n")
        file.writelines(f"{now * 1000:.0f};{value:.3f};setup\n" for value in setup_times)
    setup_times.clear()
    if codes:
        with open(prefix + "error_codes.csv", "a") as file:
            file.write(f"{stamp(now)};{now - begin:.3f};{','.join(codes)},\n")
        codes.clear()


async def main():
    running = asyncio.Semaphore(args.limit)

    async def start(phone):
        try:
            await phone.run()
        finally:
            running.release()

    async def statistics():
        while True:
            write_statistics()
            asked = time.monotonic()
            await asyncio.sleep(1)
            # How late the event loop wakes up: phones wait this long too.
            counters["LoopLagMax(ms)"] = max(counters["LoopLagMax(ms)"], round(1000 * (time.monotonic() - asked - 1)))

    reporter = asyncio.create_task(statistics())
    tasks = []
    for i in range(args.count):
        await running.acquire()
        tasks.append(asyncio.create_task(start(Phone(*users[i % len(users)]))))
        await asyncio.sleep(1 / args.rate)
    await asyncio.gather(*tasks)
    reporter.cancel()
    write_statistics()


asyncio.run(main())
