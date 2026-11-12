import ssl
import sys
import uuid

from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect


address, certificate = sys.argv[1:]
context = ssl.create_default_context(cafile=certificate)
url = f"wss://{address}:8443"


def connection(origin):
    return connect(
        url,
        ssl=context,
        server_hostname="pbx.test",
        origin=origin,
        subprotocols=["sip"],
        open_timeout=5,
        close_timeout=2,
    )


try:
    with connection("https://untrusted.test"):
        raise AssertionError("Untrusted browser origin accepted")
except InvalidStatus as error:
    assert error.response.status_code == 403, error

with connection("https://pbx.test") as websocket:
    assert websocket.subprotocol == "sip"
    for method, target, expected in [
        ("OPTIONS", "pbx.test", "200"),
        ("REGISTER", "probe@pbx.test", "503"),
        ("INVITE", "101@pbx.test", "503"),
    ]:
        message = "\r\n".join(
            [
                f"{method} sip:{target} SIP/2.0",
                f"Via: SIP/2.0/WSS client.invalid;branch=z9hG4bK{uuid.uuid4().hex}",
                "From: <sip:probe@pbx.test>;tag=probe",
                f"To: <sip:{target}>",
                f"Call-ID: {uuid.uuid4()}",
                f"CSeq: 1 {method}",
                "Max-Forwards: 10",
                "Content-Length: 0",
                "",
                "",
            ]
        )
        websocket.send(message)
        response = websocket.recv(timeout=5)
        assert isinstance(response, str), response
        assert response.startswith(f"SIP/2.0 {expected} "), response

print("WSS certificate validation, origin checks, SIP health, and closed admission passed")
