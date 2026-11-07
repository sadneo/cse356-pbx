# Teammate guide

How this demo is built, why it looks this way, how to run it, what every feature does, how to
deploy it on the course VM, and what is still left. Read this first if you are joining the
group. Screenshots of each dashboard page live in
[using-the-dashboard.md](./using-the-dashboard.md). VM env tables live in
[deploying.md](./deploying.md).

The graded code is **only** under `demo/`. The Nix/Rust tree (`backend/`, `flake/`) is an
earlier prototype and is not what Course Services will hit.

- [What we are building](#what-we-are-building)
- [How to run it on a laptop](#how-to-run-it-on-a-laptop)
- [Repository layout](#repository-layout)
- [Architecture](#architecture)
- [Why it is built this way](#why-it-is-built-this-way)
- [Call paths](#call-paths)
- [Every product feature](#every-product-feature)
- [HTTP API](#http-api)
- [Billing](#billing)
- [Auth and cookies](#auth-and-cookies)
- [Tests](#tests)
- [Deploying to the course VM](#deploying-to-the-course-vm)
- [What to do next](#what-to-do-next)
- [How to add a feature](#how-to-add-a-feature)
- [Rules that keep the repo safe](#rules-that-keep-the-repo-safe)

## What we are building

A hosted virtual PBX for small businesses (CSE 356). A customer signs up on the website, buys
phone numbers, draws an IVR, registers SIP desk phones and a browser softphone, pays by card,
and opens support tickets. We sit between:

| Course service            | What it does for us                                                                          |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| DIDWW                     | Inventory, buy, inbound INVITEs to our SIP edge                                              |
| US PSTN vendor            | Digest SIP for US destinations                                                               |
| International PSTN vendor | Everything else, including non-US `+1`                                                       |
| Stripe clone              | Cards and charges; 2.9% + $0.30 from the group bank. Cards you type yourself deposit nothing |

No real money moves. Simulated customers talk to **`/api/v1`** (OpenAPI at `/openapi.json`) and
to the website. Their phones find us with SRV on the group FQDN.

## How to run it on a laptop

Node.js 20+, pnpm 9, Docker. Windows: see [README.md](../README.md#running-on-windows). Keep
the repo on LF endings (`pnpm normalize:eol`).

```bash
cd demo
pnpm install
pnpm stack:up          # first time ~10 min (FreeSWITCH + RTPEngine compile)
pnpm db:seed
pnpm dev               # http://localhost:3000
```

| What          | Value                                               |
| ------------- | --------------------------------------------------- |
| Dashboard     | `owner@demo.pbx.local` / `demo-password`            |
| Extensions    | `101` Kitchen, `102` Counter, `103` Owner (browser) |
| SIP passwords | `demo-ext-101`, `demo-ext-102`, `demo-ext-103`      |
| SIP domain    | `demo-pizza.sip.pbx.local`                          |
| Main DID      | `+15551230001`                                      |

Local DIDWW / Stripe / PSTN keys stay **empty**. Search uses 555 stock. Outbound PSTN and DID
inbound in tests use SIPp stubs on `172.28.0.40`–`.42`. Filling course keys on a laptop does not
make a cell phone ring `127.0.0.1`; it only breaks `pnpm e2e:sip`.

**Try a call:** Test phone → extension `103` / `demo-ext-103` → Register → dial `+15551230001`.
Open hours (America/New_York): `1` kitchen, `2` ring group, `3` hold, `9` voicemail.

## Repository layout

```
cse356-pbx/
  README.md                 Course-facing overview (must stay pullable from Project GitHub)
  doc/requirements/         The assignment text (PROJECT.md)
  backend/  flake/          Untouched Nix/Rust prototype
  demo/                     Graded system
    apps/web                Next.js: dashboard, /api/v1, FreeSWITCH xml_curl
    packages/db             Drizzle schema, migrations, Kamailio SQL views, seed
    packages/ivr            Zod IVR graph + FreeSWITCH XML renderer (pure, unit tested)
    packages/billing        30/6, 7-day periods, prefix rates, proration (pure)
    infra/                  Compose, Kamailio, RTPEngine, FreeSWITCH, SIPp
    docs/                   This guide, dashboard screenshots, VM deploy
    scripts/                billing-tick, load-probe, english check
```

pnpm workspace. TypeScript is strict. Everything in git is English (`pnpm check:english`).

## Architecture

### Processes

```mermaid
flowchart LR
  subgraph laptop [Host]
    Next["Next.js :3000\ndashboard + API + xml_curl"]
  end
  subgraph docker [Compose network 172.28.0.0/24]
    PG[(Postgres :10)]
    S3[RustFS S3 :11]
    Kam[Kamailio :20]
    RTP[RTPEngine :21]
    FS[FreeSWITCH :22]
  end
  Phone[SIP phone / SIPp]
  Browser[Browser]
  Phone -->|5060 UDP/TCP, 5061 TLS| Kam
  Browser -->|ws 8080 / wss 8443| Kam
  Browser -->|HTTP 3000| Next
  Kam --> RTP
  RTP --> FS
  Kam --> FS
  FS -->|xml_curl / CDR / WAV| Next
  Next --> PG
  Next --> S3
  Kam --> PG
```

| Address             | Role                                                                         |
| ------------------- | ---------------------------------------------------------------------------- |
| `172.28.0.10`       | Postgres                                                                     |
| `172.28.0.11`       | Object storage (prompts, voicemail, recordings)                              |
| `172.28.0.20`       | Kamailio (edge). Internal SIP to FS: port **5070**                           |
| `172.28.0.21`       | RTPEngine                                                                    |
| `172.28.0.22`       | FreeSWITCH (only Kamailio is allowed to talk SIP to it)                      |
| `172.28.0.40`–`.42` | SIPp stubs (DID skip-auth, US vendor, intl vendor) while `pnpm e2e:sip` runs |
| host `:3000`        | Next. Containers reach it as `http://host.docker.internal:3000`              |

keepalived is **not** in Compose. VRRP needs two Linux hosts. Locally there is no VIP.

Published ports (see [README.md](../README.md#ports)): SIP 5060/5061, WS 8080, WSS 8443, RTP
30000–30100/udp. Postgres 55432, S3 9000, RTPEngine ng 22222 stay on `127.0.0.1`.

### Who owns what

```mermaid
flowchart TB
  subgraph edge [Kamailio]
    WSS[Terminate WSS/SIPS]
    DIG[Digest REGISTER / INVITE]
    SKIP[Skip-auth DID source IPs]
    UAC[uac_auth to PSTN vendors]
    RTPB[RTPEngine offer/answer]
  end
  subgraph media [FreeSWITCH]
    IVR[IVR / park / voicemail / record]
    BRIDGE[Bridge legs back to Kamailio]
  end
  subgraph app [Next.js]
    UI[Dashboard]
    API["/api/v1"]
    CURL["/api/internal/freeswitch/*"]
  end
  edge --> media
  media --> CURL
  UI --> API
  API --> PG[(Postgres)]
  CURL --> PG
```

FreeSWITCH **never** dials a phone or a vendor. Every bridged leg is `KAMAILIO_SIP_URI`
(`sip:172.28.0.20:5070`). That keeps NAT, TLS, and vendor passwords out of the media server.

### Codecs

Phones may offer only PCMU, PCMA, G.729, G.723.1, or Opus. RTPEngine transcodes G.729 (bcg729)
and G.723.1 (libavcodec). FreeSWITCH stays on G.711 and Opus. Check a build with
`pnpm verify:codecs`.

## Why it is built this way

These are the load-bearing choices. Do not “simplify” them without a SIPp case that still
passes.

| Choice                                                 | Why                                                                                                                                                                                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Next.js process for website, OpenAPI, and xml_curl | Course tools and the UI must call the **same** functions. Drift is a grading failure. The cost is that a heavy dashboard request shares CPU with INVITEs. Splitting xml_curl out later is an ops change, not a second source of truth. |
| Kamailio in front of FreeSWITCH                        | Digest, DID skip-auth by source IP, PSTN `uac_auth`, WSS, SIPS belong at the edge.                                                                                                                                                     |
| RTPEngine, not FS transcode                            | G.729/G.723.1 modules in FS are painful; RTPEngine already sits on the media path.                                                                                                                                                     |
| Dialplan from Postgres on each lookup                  | Multi-tenant IVR cannot be static XML files. Each node is compiled to a destination (`node~…`) so the built-in `ivr` app is not used (it fetches `ivr.conf` with no tenant context).                                                   |
| Globally unique `sipUsername`                          | Two businesses can both have extension `101`. REGISTER uses the generated SIP user, not `101`.                                                                                                                                         |
| `@pbx/billing` with no I/O                             | 30/6, periods, prefix match, proration are unit-tested. The web app writes invoices and 403s past-due outbound.                                                                                                                        |
| Course HTTP behind env                                 | Empty keys → 555 stock + SIPp stubs. Same binary on the VM with Course Services URLs.                                                                                                                                                  |
| Cards only in Stripe.js                                | PAN never hits our server. SetupIntent `client_secret` is described in OpenAPI.                                                                                                                                                        |
| `demo/` next to untouched Nix                          | Graded work cannot accidentally rewrite the old prototype.                                                                                                                                                                             |

## Call paths

### Inbound DID (customer calls the business)

```mermaid
sequenceDiagram
  participant DID as DIDWW or SIPp stub
  participant Kam as Kamailio
  participant RTP as RTPEngine
  participant FS as FreeSWITCH
  participant Web as Next xml_curl
  DID->>Kam: INVITE to +1555… (skip-auth if source IP allowed)
  Kam->>RTP: offer
  Kam->>FS: INVITE (Record-Route Kamailio)
  FS->>Web: POST /dialplan (DID)
  Web->>FS: XML: start node of the published flow
  loop each IVR hop
    FS->>Web: POST /dialplan (node~…)
    Web->>FS: XML for that node
  end
  FS->>Kam: bridge to extension or PSTN via Kamailio
  FS->>Web: POST /cdr when the call ends
```

Skip-auth is a **two-IP allowlist** (`DIDWW_INBOUND_SOURCE` and the local stub `.40`), not
“digest off.” Phones still REGISTER with HA1. A DIDWW INVITE that is not from that IP gets
**407** and will not retry with an extension password.

A DID with no published flow is refused with SIP **480**. Number routing in the spec (DID →
extension / ring group / menu / hours) is a **flow** whose first step is that thing, not a
separate dropdown on the number.

### Outbound (staff dials the PSTN)

The extension INVITEs Kamailio. Kamailio authenticates the phone, sends the call to FS, FS asks
xml_curl. Next checks past-due and the international add-on, then returns a dial-string that
FS sends **back through Kamailio**. Kamailio `uac_auth`s to the US or intl vendor.

- US: 10 digits or `1` + 10 digits, or E.164.
- International (including other `+1`): SIP **403** without the add-on.
- Past due: outbound blocked until a card pays.

### Internal (101 calls 102)

Same edge: both REGISTER at Kamailio, FS bridges, RTPEngine still anchors media so mixed
codecs work.

### Browser softphone

WebRTC in the dashboard (Overview **and** Test phone; spec requires it on the page after
login). Signalling is SIP over WebSocket to Kamailio (`NEXT_PUBLIC_SIP_WS_URL`). Required
`data-testid`s are listed in `doc/requirements/PROJECT.md` §4.

## Every product feature

Website and API do the same things. Members can read; owners/admins change settings.

### Accounts

- Signup: name, email, password, business name, **time zone fixed forever**, optional card.
- Login: cookie session. `POST /api/v1/tokens` mints a Bearer key (owner/admin).
- Roles: `owner`, `admin`, `member`. Platform operator = email in `PLATFORM_ADMIN_EMAILS`
  (sees **Open tickets**).
- Several businesses per login; sidebar **Business** dropdown switches the active tenant.
- SIP domain is `{slug}.{NEXT_PUBLIC_SIP_DOMAIN_SUFFIX}`. Changing the suffix only affects
  **new** tenants.

### Phone numbers

- Search DIDWW (country, area code, local/toll-free). Empty key → 555 stock (`source: dev`).
- Buy attaches a published flow (or “no flow” = inbound 480).
- Development number: E.164 without DIDWW (SIPp / local).
- Release: works until `paidThrough`, then the provider number is gone.

### Extensions

- Short code unique **inside the account** (`101`). SIP username globally unique.
- Password shown once (amber card). Reset generates a new one.
- Voicemail box, forward (always / busy / no answer) to an extension or E.164, simultaneous
  ring extra numbers.
- A call to the extension rings all registered devices, the softphone, and those extra numbers;
  first answer wins.
- `*98` is Cisco Unity-style voicemail (main menu `1` / `3 1`; during/after playback `1` `2`
  `3` `##` / `#`).

### Call flows (IVR)

Graph of steps, saved as an **immutable version**. Calls in progress keep the version they
started. **Save and publish** is what inbound uses.

| Step                | What it does                                                |
| ------------------- | ----------------------------------------------------------- |
| Opening hours       | Weekly windows in an IANA zone; open vs closed destination  |
| Menu                | One DTMF digit (`0–9 * #`), timeout, retries, invalid audio |
| Play a message      | WAV then continue or hang up                                |
| Transfer to a phone | Extension or E.164, ring timeout                            |
| Ring group          | Selected extensions, all-at-once or in order                |
| Hold with music     | Park with MOH                                               |
| Voicemail           | Record into a named mailbox, upload to S3                   |
| Hang up             | Normal / busy / rejected                                    |

Audio: built-in chime/beep/ringback/silence, or uploads (16-bit PCM WAV, 8 kHz mono preferred).

### Call log, recordings, voicemail

- CDR on hangup: direction, numbers, DID, extension, start/answer/end, 30/6 billable seconds,
  outcome, vendor, cost, charge. Idempotent on FreeSWITCH `uuid`.
- Search: number (full or partial), time range, direction, extension, outcome. Newest first,
  paged. Dashboard lists use **10 / 25 / 50** rows (default 25). Browse without filters uses
  `tenant_id + started_at`. Filters run a separate ILIKE / equality query (trigram GIN on
  caller/callee).
- Recordings: add-on; WAV 16-bit PCM mono 8 kHz; play on Recordings, not a Call log column.
- Voicemail: website + `*98`; unread badge in the sidebar.

### Billing and add-ons

See [Billing](#billing). Invoices are 7-day, recurring in advance, usage itemized by call.
International calling and call recording are add-ons. Cards via Stripe.js. Past due → outbound
blocked; new card charges overdue invoices.

### Support

- Customer: open / list / close tickets for this business.
- Platform: **Open tickets** is every account’s open tickets (dashboard session whose email is
  in `PLATFORM_ADMIN_EMAILS`). Bearer keys cannot use that inbox.

### Blocklist

Listed callers are rejected (SIP 603) before anything rings.

### API-only on the website

API keys (`/api/v1/api-keys`, `POST /api/v1/tokens`). No dashboard screen for minting keys
beyond login-as-admin.

## HTTP API

Published as OpenAPI 3.1 at [http://localhost:3000/openapi.json](http://localhost:3000/openapi.json).
Every operation, parameter, and field has a description (`document.test.ts` enforces this).
Submit that URL on Course Services whenever it changes.

Auth: `Authorization: Bearer <key>` or `x-api-key`. Cookie sessions also work from the
dashboard origin. Mutations from a browser need a matching Origin.

| Area                                | Prefix                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------- |
| Account, prices, invoices, cards    | `/api/v1/accounts`, `/prices`, `/invoices`, `/account/payment-methods` |
| Users, API keys                     | `/api/v1/users`, `/api-keys`                                           |
| Extensions, numbers, flows          | `/api/v1/extensions`, `/numbers`, `/flows`                             |
| Calls, voicemail, recordings, audio | `/api/v1/calls`, `/voicemail`, `/recordings`, `/audio`                 |
| Tickets, platform inbox, blocklist  | `/api/v1/tickets`, `/support/tickets`, `/blocklist`                    |

Growing lists (`calls`, `invoices`, `voicemail`, `recordings`, `tickets`) take `page` and
`pageSize` (default 50, max 100). Config lists (extensions, numbers, flows, users, blocklist)
still return the full set so course tools do not miss a phone.

Logic lives in `apps/web/src/lib/v1/services/`. The dashboard **server actions** call those
same functions. Do not implement a behaviour twice.

### FreeSWITCH and cron (not public)

Basic-auth with `FREESWITCH_XML_CURL_SECRET`:

| Path                                      | Who                             |
| ----------------------------------------- | ------------------------------- |
| `POST /api/internal/freeswitch/dialplan`  | xml_curl, every lookup          |
| `POST /api/internal/freeswitch/cdr`       | JSON CDR                        |
| `POST /api/internal/freeswitch/voicemail` | Upload script after a message   |
| `POST /api/internal/freeswitch/recording` | Upload script after a recording |
| `GET /api/internal/freeswitch/audio/…`    | Prompt bytes (signed)           |
| `GET /api/internal/freeswitch/vm/…`       | `*98` playback (signed)         |
| `POST /api/internal/billing/tick`         | `pnpm billing:tick` cron        |

## Billing

`@pbx/billing` is pure:

- Answered time in **30/6** increments.
- Periods: 7 days from midnight **in the account time zone** on the signup weekday.
- Recurring (plan, numbers, extra extensions, add-ons) billed in advance; mid-period buys
  prorated to period end.
- Usage: US minutes share a pool, then overage; other destinations and inbound toll-free
  always per minute. Longest matching prefix. Customer rate is US overage ceiling / 6× vendor
  intl (at least 6¢).
- Ceilings are in `PROJECT.md` §2. Catalog is `price_catalog` + `pstn_rates`.

The web app:

- Rates the CDR on insert (`cost_cents` / `charge_cents`).
- `GET /api/v1/invoices` and the Invoices page also run a **per-tenant tick** so course tools
  see a just-ended period without waiting for cron. Cron (`pnpm billing:tick`, at least hourly)
  still must run on the VM: it invoices every tenant, retries charges, marks `past_due`, and
  refreshes PSTN CSV decks when `PSTN_*_RATES_URL` is set.

Unpaid 24 hours after period end → `past_due` → outbound 403. New card charges overdue
invoices and unblocks.

## Auth and cookies

- Dashboard: httpOnly session cookie. `NODE_ENV=production` sets `Secure`, so the site **must**
  be HTTPS or login looks like a no-op.
- API: Bearer. Owner/admin can `POST /tokens` with email/password (rotates the `login` key).
- Kamailio: HA1 from SQL views over `extensions` (`kamailio.subscriber`).

## Tests

```bash
cd demo
pnpm typecheck && pnpm lint && pnpm test && pnpm check:english
pnpm e2e:sip
pnpm verify:codecs
pnpm load:probe          # needs stack + pnpm dev (or start)
```

`pnpm e2e:sip` is the contract for audible behaviour: digest, DTMF (INFO and RFC 2833),
transfer, ring group, hold, voicemail, CDR, DID inbound, PSTN digest, `*98`, blocklist,
always-forward, simultaneous ring, past-due outbound, intl without add-on. One case:
`pnpm e2e:sip --only <name>`. Traces: `infra/e2e/.out/`.

Call-path bugs: `pnpm stack:logs kamailio` (or `rtpengine`, `freeswitch`). Docker clock skew
vs the host is a common CDR false negative; tests compare to the database `now()`.

## Deploying to the course VM

Not a rewrite. Same images, different env. Full tables: [deploying.md](./deploying.md).

1. Linux COMPAS host (not Windows Docker for Traffic On). Public IPv4.
2. Open 5060 UDP/TCP, 5061 TCP, 8443 TCP, 30000–30100 UDP, 80/443. Do **not** publish Postgres,
   S3, or ng.
3. Group tab SRV: `_sip._udp` → 5060, `_sips._tcp` → 5061.
4. Copy Course Services keys into `demo/infra/.env` and `demo/apps/web/.env.local` only.
   Advertise IP = public IPv4 for **both** Kamailio and RTPEngine. SIP domain suffix = group
   FQDN. WSS = `wss://<group-fqdn>:8443`.
5. Recreate Kamailio if TLS names changed (cert volume is written once).
6. `pnpm db:migrate`. **Do not** `NODE_ENV=production pnpm db:seed`.
7. `pnpm --filter @pbx/web build && pnpm --filter @pbx/web start` behind HTTPS.
8. Cron `pnpm billing:tick` every 10 minutes.
9. Submit `/openapi.json`. Top up DIDWW and PSTN prepaid balances.
10. Buy a real DID with `DIDWW_TRUNK_HOST` set (`auth_enabled: false` trunk to you:5060).
    Kamailio must **not** 407 that INVITE.

`NEXT_PUBLIC_*` is baked in at **build** time if you use `next start`. After changing those,
rebuild.

## What to do next

Not blocking first Traffic On. Do not invent scaling numbers in the root README until you
measure (`pnpm load:probe` against `next start`, plus live xml_curl / RTP / CDR times).

**Hot path (architecture)**

1. Cache published dialplan XML in memory; invalidate on Save and publish. IVR digits should
   not rebuild the whole graph from Postgres every hop.
2. Run xml_curl / CDR / voicemail upload as a **second Node process** that imports
   `lib/freeswitch/`. Point FreeSWITCH `WEB_BASE_URL` at that port. Dashboard Next keeps
   cookies and `/api/v1`. Same functions, two processes, so a Call log search cannot stall
   INVITEs.
3. Stop running a full billing tick on every Invoices **page** load (keep it on the public
   `GET /invoices` if course tools need a just-closed period, and on cron).
4. Sidebar unread badge: a small counter on the tenant, not `COUNT(*)` on every layout render.

**CDRs after a month (do not DELETE rows)**

The spec wants searchable history and just-ended calls. The table will grow; search must stay
fast.

1. Default Call log search to the current 7-day window; full history is an explicit range.
2. Replace `COUNT(*)` + `OFFSET` with keyset pagination (`started_at, id`) and “has next page”.
3. Partition `call_logs` by week on `started_at`. Unique becomes `(call_uuid, started_at)` —
   FreeSWITCH retries keep the same uuid and start time, so idempotency still holds.
4. Do **not** add Elasticsearch or Timescale for this course. Dates are almost always present;
   native partitions plus the existing `(tenant_id, started_at)` index are enough. ES would
   dual-write and miss “just-ended” until it catches up.

**Ops if we get a second machine**

- Box A: Kamailio, RTPEngine, FreeSWITCH.
- Box B: Postgres + Next.
- Two Kamailios later: keepalived VIP + `KAMAILIO_USRLOC_DB_MODE=3`. New project.

**Course README**

After you have timings, fill root `README.md` **Scaling and load handling** with evidence, not
plans. **Team process** still needs real names and dates before submission.

## How to add a feature

Customer-visible:

1. Implement in `apps/web/src/lib/v1/services/`.
2. Expose on `lib/v1/router.ts`.
3. Describe in `lib/openapi/document.ts` (every field needs a description).
4. Call the same function from the dashboard action or page.
5. Update [using-the-dashboard.md](./using-the-dashboard.md) if the UI changed.

Audible / on-the-wire:

1. `apps/web/src/lib/freeswitch/` plus `@pbx/ivr` if the graph changed.
2. A SIPp case under `infra/scripts/e2e/`.

## Rules that keep the repo safe

- Never commit `demo/infra/.env`, `demo/apps/web/.env.local`, or Course Services keys.
- Never write Hangul (or other non-English) into tracked files. Chat may be Korean.
- Do not edit `backend/` or `flake/` for graded work.
- Do not bridge FreeSWITCH to DIDWW or to phones. Always Kamailio.
- Do not turn skip-auth into “open proxy.”
- Do not seed the graded database with `demo-password`.
- Do not fill DIDWW/PSTN on a laptop “to see if it works.”
