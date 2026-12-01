import asyncio
import ssl
import sys
import uuid

from websockets.exceptions import InvalidStatus
from websockets.asyncio.client import connect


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


async def main():
    try:
        async with connect(
            f"ws://{address}:5060", origin="https://pbx.test",
            subprotocols=["sip"], open_timeout=5,
        ):
            raise AssertionError("Plain WebSocket accepted for the HTTPS website")
    except InvalidStatus as error:
        assert error.response.status_code == 404, error

    try:
        async with connection("https://untrusted.test"):
            raise AssertionError("Untrusted browser origin accepted")
    except InvalidStatus as error:
        assert error.response.status_code == 403, error

    async with connection("https://pbx.test") as websocket:
        assert websocket.subprotocol == "sip"
        for method, target, expected in [
            ("OPTIONS", "pbx.test", "200"),
            ("REGISTER", "probe@pbx.test", "401"),
            ("INVITE", "101@pbx.test", "407"),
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
            await websocket.send(message)
            response = await asyncio.wait_for(websocket.recv(), timeout=5)
            # Kamailio answers an INVITE with 100 Trying before it authenticates.
            while isinstance(response, str) and response.startswith("SIP/2.0 1"):
                response = await asyncio.wait_for(websocket.recv(), timeout=5)
            assert isinstance(response, str), response
            assert response.startswith(f"SIP/2.0 {expected} "), response


asyncio.run(main())

print("WSS certificate validation, origin checks, SIP health, and authentication challenges passed")
