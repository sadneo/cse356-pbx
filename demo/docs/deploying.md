# Deploying to the course VM

This is not a rewrite. The graded system is the Compose stack under `demo/`. Local development
uses loopback addresses, empty vendor keys, and SIPp stand-ins so laptops and Windows Docker can
run calls without a public IP. A COMPAS host runs **the same images and the same Next.js app**
with different environment values so DIDWW, the PSTN vendors, and Stripe can reach you.

Do not fork Kamailio, FreeSWITCH, or the web app for “production.” Fill secrets on the host,
never in git.

Related: [teammate-guide.md](./teammate-guide.md) (architecture and why),
[using-the-dashboard.md](./using-the-dashboard.md), stack ports in [README.md](../README.md),
course-facing summary in the repository [README](../../README.md#pointing-the-same-binary-at-the-course-vm).

## Why local looks the way it does

| Local choice                                                 | Why it exists                                                                                                                                  | What the course needs instead                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `KAMAILIO_ADVERTISE_IP=127.0.0.1` and the same for RTPEngine | SDP/ICE and SIP `Record-Route` must name an address the **client** can send packets to. On a laptop that is loopback                           | The host's public IP (or keepalived VIP if you add one later)                                                                                   |
| `NEXT_PUBLIC_SIP_WS_URL=ws://localhost:8080`                 | Browser WebRTC talks to Kamailio on the same machine                                                                                           | `wss://<group-fqdn>:8443` (TLS, public name)                                                                                                    |
| `NEXT_PUBLIC_SIP_DOMAIN_SUFFIX=sip.pbx.local`                | New businesses get `<slug>.sip.pbx.local` as digest realm; no public DNS required                                                              | `<group>.cse356.compas.cs.stonybrook.edu` so realms sit under the group name phones SRV-lookup                                                  |
| Empty `DIDWW_API_KEY`                                        | Search/buy uses the 555 stock (`source: dev`). Real DIDWW on a laptop has no public trunk, so inbound INVITEs never arrive and SIPp e2e breaks | Course DIDWW base URL + key                                                                                                                     |
| Empty `DIDWW_TRUNK_HOST`                                     | There is nothing for DIDWW to INVITE locally                                                                                                   | The advertised SIP host (public IP or FQDN) and UDP 5060                                                                                        |
| Empty `PSTN_*`                                               | Compose defaults those URIs to SIPp stubs `172.28.0.41` / `.42`, which **only exist while `pnpm e2e:sip` is running**                          | Course US and international vendor `sip:host:port` plus digest                                                                                  |
| Empty Stripe keys                                            | Signup skips the card field; local 555 buys still work                                                                                         | Course Stripe clone base, secret, publishable key, Stripe.js URL                                                                                |
| `DIDWW_STUB_SOURCE=172.28.0.40`                              | `pnpm e2e:sip` pretends to be DIDWW from that docker IP and skip-auth lets the INVITE in                                                       | Leave it; nothing public sends from `.40`. Real DIDWW uses `DIDWW_INBOUND_SOURCE`                                                               |
| `WEB_BASE_URL=http://host.docker.internal:3000`              | FreeSWITCH is in Docker; Next.js is on the host (`pnpm dev`)                                                                                   | Same pattern on the VM if Next still runs on the host. If you later put Next in Compose, point this at that service name                        |
| No keepalived in Compose                                     | VRRP only makes sense on two Linux hosts with a VIP. Docker Desktop cannot own a course VIP                                                    | Single VM: just the public IP. HA is a later ops change, not required to go live                                                                |
| `pnpm db:seed` demo passwords                                | Fixed `owner@demo.pbx.local` / `demo-ext-101` so humans and SIPp have a known account                                                          | Simulated customers **sign up through your API**. Seed refuses when `NODE_ENV=production`. Do not seed the graded database with those passwords |
| Self-signed Kamailio cert for `localhost`                    | WSS/SIPS on a laptop                                                                                                                           | Regenerated SAN must include the group FQDN (see TLS below)                                                                                     |

The skip-auth list is **source-IP allowlisting**, not “turn off digest.” Phones still REGISTER
with HA1. Only INVITEs from DIDWW (`130.245.136.142` by default) and the local stub (`.40`) skip
the 407 challenge, because a DID provider is not one of your extensions.

## What you change (two files, then restart)

Secrets live only in:

- `demo/infra/.env` — Compose / Kamailio / RTPEngine / FreeSWITCH
- `demo/apps/web/.env.local` — Next.js (`/api/v1`, dashboard, xml_curl)

`pnpm stack:up` creates both from `infra/.env.example` the first time and **does not overwrite**
them later. Edit in place. Both files are gitignored.

`NEXT_PUBLIC_*` is inlined when Next.js **builds**. After changing those values, either keep
using `pnpm dev` (reads `.env.local` each request) or run `pnpm --filter @pbx/web build` again
before `pnpm --filter @pbx/web start`.

Copy URLs, keys, SIP URIs, and rate decks from the **Course Services** tab. Never commit them.

## Host checklist

1. Linux COMPAS VM (not Windows Docker). UDP 5060 and RTP through Docker Desktop's user-space
   proxy is the weak path; the course's simulated phones will not tolerate silent media.
2. Public IPv4 that Course Services and DIDWW can reach.
3. Docker Engine, Node.js 20+, pnpm 9, git clone of this repo (LF line endings).
4. Open on the **host firewall** (and any security group):

   | Port        | Proto       | Who talks                                                             |
   | ----------- | ----------- | --------------------------------------------------------------------- |
   | 5060        | UDP and TCP | Desk phones, DIDWW INVITEs (`_sip._udp`)                              |
   | 5061        | TCP         | SIPS (`_sips._tcp`); SRTP/SDES                                        |
   | 8080        | TCP         | `ws://` (dev only; prefer 8443 on the VM)                             |
   | 8443        | TCP         | `wss://` for the browser softphone                                    |
   | 30000–30100 | UDP         | RTPEngine media. Widen later if you run out of ports under load       |
   | 80 / 443    | TCP         | Website and `/api/v1` (put HTTPS in front of Next; see cookies below) |

   Do **not** publish Postgres `55432`, RustFS `9000`, RTPEngine ng `22222`, or Kamailio's
   internal `5070` / LAN `5061/udp` on the public interface. Those stay on the docker bridge
   (`172.28.0.0/24`) or `127.0.0.1`.

5. Group tab SRV (RFC 3263), **before** Traffic On:

   - `_sip._udp.<group-fqdn>` → this host, port **5060**
   - `_sips._tcp.<group-fqdn>` → this host, port **5061**

   Course phones look up the group name, not `sip.pbx.local`.

## `infra/.env` (Kamailio / RTPEngine / FreeSWITCH)

| Variable                        | Local                                  | Set on the VM to                                                                             | If you get it wrong                                                               |
| ------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `KAMAILIO_ADVERTISE_IP`         | `127.0.0.1`                            | Public IPv4 (or VIP)                                                                         | Phones and DIDWW send ACK/RTP to 127.0.0.1. One-way audio or no reply             |
| `RTPENGINE_ADVERTISED_IP`       | `127.0.0.1`                            | **The same** public IPv4                                                                     | SDP `c=` / ICE candidates point at loopback; WebRTC and SIP phones go silent      |
| `KAMAILIO_TLS_HOSTNAMES`        | `localhost`                            | Group FQDN (comma-separated if you also want the raw IP)                                     | WSS/SIPS certificate SAN mismatch; browsers refuse the socket                     |
| `DIDWW_INBOUND_SOURCE`          | `130.245.136.142`                      | Course Services DIDWW signalling IP (keep the default unless they publish another)           | Real inbound INVITEs get **407**; DIDWW will not retry with an extension password |
| `DIDWW_STUB_SOURCE`             | `172.28.0.40`                          | Leave it                                                                                     | Harmless on the VM. Needed only for `pnpm e2e:sip`                                |
| `PSTN_US_SIP_URI`               | empty → Compose `sip:172.28.0.41:5060` | Course US vendor `sip:host:port`                                                             | Outbound US INVITEs go to a docker IP that is not running                         |
| `PSTN_US_USERNAME` / `PASSWORD` | empty / demo defaults                  | Course US digest                                                                             | Vendor answers 407 forever; outbound fails                                        |
| `PSTN_INTL_SIP_URI` + user/pass | same pattern `.42`                     | Course international vendor                                                                  | Non-US (including other `+1`) cannot complete                                     |
| `WEB_BASE_URL`                  | `http://host.docker.internal:3000`     | How **FreeSWITCH** reaches Next. On a typical VM keep this if Next still listens on the host | xml_curl / CDR / voicemail upload fail; IVR has no dialplan                       |
| `FREESWITCH_XML_CURL_SECRET`    | random from first `stack:up`           | Keep the generated value; copy the **same** string into `.env.local`                         | 401 on `/api/internal/freeswitch/*`; every call 404/503                           |
| `RTP_PORT_MIN` / `MAX`          | 30000–30100                            | Same until you measure exhaustion                                                            | Only ~100 concurrent media sessions                                               |

After changing advertise IP or TLS hostnames:

1. If TLS names changed, delete the Kamailio cert volume so `entrypoint.sh` mints a new
   self-signed cert (`docker volume ls` → `…kamailio-certs`, then `stack:down` / remove volume /
   `stack:up`). The first boot writes `cert.pem` and will **not** rotate it on env edits.
2. `pnpm stack:down` then `pnpm stack:up`, or `docker compose … up -d --force-recreate kamailio rtpengine`.

Kamailio substitutes these values into `kamailio.cfg.tmpl` at container start. Editing the file
on disk inside a running container is the wrong layer.

## `apps/web/.env.local` (Next.js)

| Variable                                    | Local                              | Set on the VM to                                                                                               | If you get it wrong                                                                                                                                                                              |
| ------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                              | `localhost:55432`                  | Leave if Next stays on the host; use `postgres:5432` only if Next joins the compose network                    | App cannot boot                                                                                                                                                                                  |
| `FREESWITCH_WEB_BASE_URL`                   | `http://host.docker.internal:3000` | Public-to-FS URL of this app (same idea as `WEB_BASE_URL`). Used inside dialplan XML so FS can fetch prompts   | Hold/menu audio 404                                                                                                                                                                              |
| `FREESWITCH_XML_CURL_SECRET`                | must match infra                   | Same as infra                                                                                                  | See above                                                                                                                                                                                        |
| `KAMAILIO_SIP_URI`                          | `sip:172.28.0.20:5070`             | Leave. That is the **internal** docker address FreeSWITCH uses to send every bridged leg back through Kamailio | FS tries to dial phones itself; NAT/TLS/digest break                                                                                                                                             |
| `NEXT_PUBLIC_SIP_WS_URL`                    | `ws://localhost:8080`              | `wss://<group-fqdn>:8443`                                                                                      | Softphone cannot REGISTER from a customer's browser                                                                                                                                              |
| `NEXT_PUBLIC_SIP_DOMAIN_SUFFIX`             | `sip.pbx.local`                    | Group FQDN                                                                                                     | New accounts get the wrong digest realm; SRV and REGISTER disagree                                                                                                                               |
| `NEXT_PUBLIC_STUN_URL`                      | unset (host candidates only)       | A STUN URI if browsers are behind NAT and ICE fails, e.g. `stun:stun.l.google.com:19302`                       | Optional. Try without first; add if WebRTC has no audio off-campus                                                                                                                               |
| `DIDWW_API_BASE` / `DIDWW_API_KEY`          | empty                              | Course DIDWW                                                                                                   | Search stays on 555 stock; customers cannot buy real numbers                                                                                                                                     |
| `DIDWW_TRUNK_HOST` / `PORT`                 | empty / 5060                       | Advertised SIP host, **5060**                                                                                  | First real buy fails: “Set DIDWW_TRUNK_HOST so inbound INVITEs … reach this SIP edge.” The buy path creates a DIDWW inbound trunk with `auth_enabled: false` pointing at you                     |
| `DIDWW_INBOUND_SOURCE`                      | `130.245.136.142`                  | Same as infra                                                                                                  | Next.js does not skip-auth (Kamailio does); keep them equal so operators are not confused                                                                                                        |
| `PSTN_US_*` / `PSTN_INTL_*`                 | empty                              | Same vendor URIs as infra                                                                                      | Next.js uses these when building outbound dial-strings / 403-before-vendor; Kamailio uses infra. They must describe the **same** vendors                                                         |
| `PSTN_US_RATES_URL` / `PSTN_INTL_RATES_URL` | empty (seeded prefixes)            | Course Services **us vendor rates.csv** / **intl vendor rates.csv** download URLs                              | Empty keeps the demo seed (`1` → $0.008, `44`/`81`/`''` international). Set on the VM so `GET /prices` and billing use live longest-prefix decks. A failed fetch never wipes the last good table |
| `STRIPE_API_BASE`                           | empty (or a leftover test clone)   | Course Stripe **clone** URL, not `api.stripe.com`                                                              | Charges miss the group bank                                                                                                                                                                      |
| `STRIPE_SECRET_KEY`                         | empty                              | Course secret                                                                                                  | Invoices cannot charge                                                                                                                                                                           |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`        | empty                              | Course publishable                                                                                             | Signup/Settings card field missing or talks to the wrong gateway                                                                                                                                 |
| `NEXT_PUBLIC_STRIPE_JS_URL`                 | derived from API base              | Course Stripe.js script URL (**not** `js.stripe.com`)                                                          | Card numbers must never hit our server; the script origin is part of that                                                                                                                        |
| `PLATFORM_ADMIN_EMAILS`                     | often the seed owner               | Comma-separated emails of humans who should see **Open tickets**                                               | You will not see customer tickets until this matches a logged-in dashboard user                                                                                                                  |
| `ALLOW_REGISTRATION`                        | `true` (default)                   | Keep `true` so simulated customers can sign up                                                                 | `false` hides `/register` and the course tools cannot create accounts through the website                                                                                                        |
| `SESSION_SECRET`                            | random 32+ chars                   | Keep. Not used as a JWT today; required so the host already has a long secret                                  | App refuses to start                                                                                                                                                                             |
| `S3_*`                                      | local RustFS                       | Leave for the VM unless you point at another S3 API                                                            | Voicemail/prompts/recordings fail                                                                                                                                                                |

Existing tenants keep the `sipDomain` stored at create time. Changing
`NEXT_PUBLIC_SIP_DOMAIN_SUFFIX` only affects **new** businesses. If you accidentally seeded
`demo-pizza.sip.pbx.local` on the VM, either drop the database and migrate without seed, or live
with a leftover demo tenant that is not the course's customer traffic.

## Process on the VM

```bash
cd demo
pnpm install
pnpm stack:up          # first run: ~10 min to build FreeSWITCH + RTPEngine
# edit infra/.env and apps/web/.env.local with Course Services values
# recreate kamailio/rtpengine if advertise IP / TLS names changed
pnpm db:migrate        # already part of stack:up; safe to repeat
# do not: NODE_ENV=production pnpm db:seed
pnpm --filter @pbx/web build
pnpm --filter @pbx/web start   # or keep `pnpm dev` until the first real call works
```

Put `pnpm billing:tick` on cron **at least hourly** (spec: close a period within one hour of
midnight in the account time zone). The script POSTs `/api/internal/billing/tick` with the same
basic-auth secret FreeSWITCH uses. Each tick also re-fetches the PSTN rate CSVs when those URLs
are set. `GET /api/v1/prices` refreshes them at most every 15 minutes as well.

```cron
# every 10 minutes is plenty and stays inside the one-hour window
*/10 * * * * cd /path/to/cse356-pbx/demo && pnpm billing:tick >> /var/log/pbx-billing-tick.log 2>&1
```

Without this job, invoices never roll, `past_due` never flips, and outbound is not blocked after
non-payment.

`NODE_ENV=production` (`next start`) sets the session cookie `Secure`. The site then **must** be
HTTPS or browsers drop the cookie and login appears to do nothing. Put Caddy/nginx with a real
certificate in front of `:3000`, or stay on `pnpm dev` over HTTP only while debugging.

Submit `/openapi.json` on the Course Services tab after the host is up, and again whenever the
API document changes.

Top up the DIDWW and PSTN **prepaid balances** from the group bank on that tab. At zero, DIDWW
refuses orders and stops delivering calls; a PSTN vendor returns SIP **402**.

## What you do not change in code

- FreeSWITCH still only sees Kamailio (`KAMAILIO_SIP_URI`). Do not “simplify” by bridging FS to
  DIDWW.
- Skip-auth stays a **two-IP allowlist**. Do not skip digest for the whole internet.
- Empty DIDWW/PSTN on a **laptop** is still correct. Filling them there does not make a cell
  phone ring localhost; it only makes `pnpm e2e:sip` fight a real trunk.
- `backend/` and `flake/` stay untouched. Graded traffic hits `demo/`.
- 555 stock remains as a fallback when the DIDWW key is unset. On the VM the key is set, so
  Search uses DIDWW.

## Verify before Traffic On

1. `pnpm stack:ps` — postgres, s3, kamailio, rtpengine, freeswitch healthy.
2. Dashboard HTTPS (or HTTP during bring-up): register a throwaway account **with a course test
   card**, not a card you typed that deposits nothing useful.
3. Settings → add-ons as needed. Open tickets email is in `PLATFORM_ADMIN_EMAILS`.
4. Phone numbers → Search (not 555) → Buy with `DIDWW_TRUNK_HOST` set. The DIDWW trunk named by
   the provider module must exist (`auth_enabled: false` → your `host:5060`).
5. Extension create → copy the SIP password from the amber card.
6. Test phone: `NEXT_PUBLIC_SIP_WS_URL` WSS, Register, dial the new DID.
7. From Course Services, place a call from a registered US phone to a number you bought (or to
   633-6004 / 633-6005 if those route to your SRV).
8. Outbound from an extension to a US number uses the US vendor digest (Kamailio `uac_auth`).
9. International without the add-on is SIP 403; with the add-on it uses the intl vendor.
10. `pnpm billing:tick` once by hand; an invoice row exists.
11. Kamailio log: inbound from DIDWW must **not** show 407.

## After you are live (not blocking first deploy)

These are real limits of the **current** single-node Compose layout. Do not invent scaling claims
in the root README until you have Traffic On numbers.

- One Next.js process owns dashboard, OpenAPI, and every xml_curl. CPU there stalls IVR.
- RTPEngine port span is 100 UDP ports.
- Postgres is one container on the same VM as media.
- Call-log browse uses `tenant_id + started_at`. Partial number search is SQL `ILIKE` plus
  trigram GIN indexes (`packages/db/sql/002-search.sql`). Measure both with `pnpm load:probe`
  before splitting Next.js into more processes.
- No keepalived in this Compose file. Adding a VIP means Linux hosts, VRRP, and
  `KAMAILIO_USRLOC_DB_MODE=3` so two Kamailios share `location`. That is a new ops project.

When you have logs (latency, FS xml_curl time, RTPEngine transcode CPU, CDR insert time), put
the evidence in the root README **Scaling and load handling** section as the course asks.
