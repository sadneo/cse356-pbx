import io
import json
import ssl
import subprocess
import time
import sys
import wave
from urllib.request import Request, urlopen
from urllib.error import HTTPError


context = ssl.create_default_context(cafile="/run/test-tls.crt")
origin = "https://pbx.test"


def request(path, data=None, token=None, method=None, status=200):
    headers = {"origin": origin}
    if data is not None:
        headers["content-type"] = "application/json"
    if token:
        headers["authorization"] = f"Bearer {token}"
    req = Request(
        origin + path,
        data=json.dumps(data).encode() if data is not None else None,
        headers=headers,
        method=method,
    )
    try:
        response = urlopen(req, context=context, timeout=15)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (path, response.status)
        body = response.read().decode()
        return json.loads(body) if "application/json" in response.headers.get("content-type", "") else body


assert "<html" in request("/login").lower()
assert request("/openapi.json")["openapi"].startswith("3.1.")
admin = request("/api/v1/auth/signup", {
    "businessName": "VM test business",
    "name": "VM Admin",
    "timezone": "America/New_York",
    "email": "admin@example.test",
    "password": "vm-test-admin-password",
}, status=201)
assert request("/api/v1/billing/account", token=admin["token"])["status"] == "pending"
request("/api/v1/extensions", token=admin["token"], status=402)
# Stands in for a confirmed first payment; the VM has no payment gateway.
subprocess.run([
    "k3s", "kubectl", "exec", "-n", "pbx", "postgres-1", "--",
    "psql", "-U", "postgres", "-d", "pbx", "-v", "ON_ERROR_STOP=1", "-c",
    "INSERT INTO billing.accounts (business_id, status, timezone, paid_through) "
    f"VALUES ('{admin['actor']['businessId']}', 'active', 'America/New_York', now() + interval '7 days'); "
    "INSERT INTO billing.invoices (id, business_id, kind, period_start, period_end, created_at, exact_amount_cents, total_cents, status, gateway_customer_id, setup_intent_id, payment_method_id) "
    f"VALUES ('{admin['actor']['businessId']}', '{admin['actor']['businessId']}', 'purchase', now(), now() + interval '7 days', now(), 0, 0, 'paid', 'cus_vm', 'seti_vm', 'pm_vm'); "
    "INSERT INTO billing.subscription_items (id, business_id, product, resource_ref, quantity, unit_price, initial_invoice_id, effective_at, period_start, period_end, included_extensions, included_us_minutes) "
    f"VALUES ('{admin['actor']['businessId']}', '{admin['actor']['businessId']}', 'plan', 'plan', 1, '8.99', '{admin['actor']['businessId']}', now(), now(), now() + interval '7 days', 5, 250)",
], check=True)
member = request("/api/v1/users", {
    "name": "VM Member",
    "email": "member@example.test",
    "password": "vm-test-member-password",
}, token=admin["token"], status=201)
login = request("/api/v1/auth/login", {
    "email": "member@example.test",
    "password": "vm-test-member-password",
})
extension = request("/api/v1/extensions", {
    "number": "101",
    "displayName": "VM phone",
    "assignedUserId": member["id"],
}, token=admin["token"], status=201)
assert extension["sipPassword"]
listing = request("/api/v1/extensions", token=admin["token"])
assert [item["id"] for item in listing] == [extension["id"]]
assert "sipPassword" not in listing[0]
assert request("/api/v1/me/softphone", token=login["token"])["authorizationHa1"]

# This crosses the PBX outbox, a RabbitMQ quorum queue, and the telephony inbox.
def projection(enabled):
    deadline = time.monotonic() + 60
    while True:
        try:
            value = request(f'/api/v1/runtime/extensions/{extension["id"]}', token=admin["token"])
            assert value["enabled"] == enabled
            return
        except (OSError, AssertionError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


projection(True)
address, registration_script, scenario = sys.argv[1:]
subprocess.run([
    "python3", registration_script, address, scenario,
    extension["sipUsername"], extension["sipPassword"],
], check=True, timeout=20)
request(f'/api/v1/extensions/{extension["id"]}', {"enabled": False}, token=admin["token"], method="PATCH")
projection(False)
subprocess.run([
    "python3", registration_script, address, scenario,
    extension["sipUsername"], extension["sipPassword"], "--expected", "401",
], check=True, timeout=20)
assert request("/api/v1/billing/account", token=admin["token"]) == {
    "businessId": admin["actor"]["businessId"],
    "status": "active",
    "timezone": "America/New_York",
}
assert request("/config.json") == {"stripeJsUrl": None}

audio = io.BytesIO()
with wave.open(audio, "wb") as greeting:
    greeting.setnchannels(1)
    greeting.setsampwidth(2)
    greeting.setframerate(8000)
    greeting.writeframes(b"\x00\x00" * 800)
with urlopen(Request(
    origin + "/api/v1/audio-assets",
    data=audio.getvalue(),
    headers={"origin": origin, "content-type": "audio/wav", "authorization": f'Bearer {admin["token"]}'},
), context=context, timeout=15) as response:
    asset = json.loads(response.read())
with urlopen(Request(
    origin + f'/api/v1/audio-assets/{asset["id"]}/content',
    headers={"authorization": f'Bearer {admin["token"]}'},
), context=context, timeout=15) as response:
    assert response.read() == audio.getvalue()
print("Platform smoke test passed: HTTPS, signup, login, members, extensions, broker projection, SIP registration, and audio storage.")
