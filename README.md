# CSE 356 Virtual PBX

Hosted PBX for small businesses: signup, numbers, IVR, desk phones, a WebRTC softphone, invoices,
and support tickets. Customers pay by card through the course Stripe clone. DIDWW supplies numbers;
US and international PSTN vendors complete outbound calls. No real money moves.

The implementation the course grades lives in [`demo/`](demo/). The original Nix/Rust prototype
(`backend/`, `flake/`) is untouched. How the demo is wired, every feature, deploy, and follow-up
work: [`demo/docs/teammate-guide.md`](demo/docs/teammate-guide.md).

## How the parts talk

```mermaid
flowchart LR
  subgraph edge [SIP edge]
    VIP[keepalived VIP]
    Kam[Kamailio]
    RTP[RTPEngine]
  end
  Phone[Desk phone / SIPp]
  Soft[Browser softphone]
  Web[Next.js website and API]
  FS[FreeSWITCH]
  PG[(Postgres)]
  S3[Object storage]
  Stripe[Course Stripe]
  DIDWW[DIDWW API]
  PSTN[PSTN vendors]
  Phone -->|UDP 5060 / TLS 5061| VIP
  Soft -->|WSS| Kam
  VIP --> Kam
  Kam --> RTP
  RTP --> FS
  Kam --> FS
  Web --> PG
  Web --> S3
  Web --> Stripe
  Web --> DIDWW
  FS -->|xml_curl / CDR / voicemail| Web
  Kam -->|digest outbound| PSTN
  DIDWW -->|INVITE from provider IP| Kam
```

Kamailio terminates WSS itself and is the only SIP peer FreeSWITCH sees. Media is anchored on
RTPEngine, which transcodes G.729 and G.723.1 so FreeSWITCH only needs G.711 and Opus. Every
bridged call leg goes back through Kamailio; FreeSWITCH never dials a phone or vendor directly.

## Running the system

Work in `demo/`. Requirements: Node.js 20+, pnpm 9, Docker.

```bash
cd demo
pnpm install
pnpm stack:up          # writes infra/.env and apps/web/.env.local, builds, migrates
pnpm db:seed           # demo tenant, extensions, IVR
pnpm dev               # dashboard at http://localhost:3000
```

Details, Windows notes, ports, and the demo login are in [`demo/README.md`](demo/README.md).
Never commit `demo/infra/.env` or `demo/apps/web/.env.local`.

### Tests

```bash
cd demo
pnpm typecheck && pnpm lint && pnpm test && pnpm check:english
pnpm e2e:sip           # SIPp through Kamailio, RTPEngine, FreeSWITCH (stack + `pnpm dev`)
pnpm verify:codecs     # RTPEngine PCMU / PCMA / G.729 / G.723.1 / Opus
```

`pnpm e2e:sip --only <name>` runs one case. Traces land in `demo/infra/e2e/.out/`.

OpenAPI 3.1 is at `http://localhost:3000/openapi.json` while the app is running.

## Pointing the same binary at the course VM

Local SIPp, the 555 stock, and empty Stripe/DIDWW keys are enough to develop. Traffic On and real
DIDWW INVITEs need a public IP. That is an environment swap, not a rewrite.

On the COMPAS host, run the same Compose stack from `demo/`. Then set:

| Variable                                | Local                     | Course host                                      |
| --------------------------------------- | ------------------------- | ------------------------------------------------ |
| `KAMAILIO_ADVERTISE_IP`                 | `127.0.0.1`               | Public IP / keepalived VIP                       |
| `RTPENGINE_ADVERTISED_IP`               | `127.0.0.1`               | Same public IP                                   |
| `KAMAILIO_TLS_HOSTNAMES`                | `localhost`               | Group FQDN                                       |
| `NEXT_PUBLIC_SIP_DOMAIN_SUFFIX`         | `sip.pbx.local`           | Group FQDN (`….cse356.compas.cs.stonybrook.edu`) |
| `NEXT_PUBLIC_SIP_WS_URL`                | `ws://localhost:8080`     | `wss://<group-fqdn>:8443`                        |
| `DIDWW_API_BASE` / `DIDWW_API_KEY`      | empty (555 stock)         | Course Services                                  |
| `DIDWW_INBOUND_SOURCE`                  | `130.245.136.142`         | Course DIDWW signalling IP                       |
| `DIDWW_TRUNK_HOST` / `DIDWW_TRUNK_PORT` | empty                     | Advertised SIP host, UDP 5060                    |
| `PSTN_US_*` / `PSTN_INTL_*`             | Compose SIPp stubs        | Course vendor SIP URI + digest                   |
| `STRIPE_API_BASE` / `STRIPE_SECRET_KEY` | empty                     | Course Stripe clone                              |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`    | empty                     | Course publishable key                           |
| `NEXT_PUBLIC_STRIPE_JS_URL`             | derived from the API base | Course Stripe.js URL (not js.stripe.com)         |
| `PLATFORM_ADMIN_EMAILS`                 | empty                     | Dashboard emails that see every open ticket      |

Publish SRV on the Group tab: `_sip._udp` to UDP 5060, `_sips._tcp` to TCP 5061. TLS-registered
phones use SRTP with SDES. Reload Kamailio after advertise-IP or TLS hostname changes.

Copy keys from Course Services into `demo/infra/.env` and `demo/apps/web/.env.local` only. The
repository must never contain them.

Why each local default exists, what to set on the VM, firewall/SRV, billing cron, and a
go-live checklist: [demo/docs/deploying.md](demo/docs/deploying.md).

## Scaling and load handling

This section is empty on purpose. We have not run a load test against this stack, so there are no
measured bottlenecks, throughput numbers, or “we scaled X” claims to report. After Traffic On (or
an equivalent load test) the evidence — logs, latency, CPU, RTPEngine, CDR write time, search —
goes here, with the changes those measurements justify.

## Design decisions

- **One Next.js process** owns HTTP: dashboard, `/api/v1`, `/openapi.json`, and FreeSWITCH
  `xml_curl` / CDR / voicemail. Shared service functions back both the website and the API so
  course tools and the UI cannot drift.
- **Kamailio in front of FreeSWITCH.** Digest, DID skip-auth by source IP, PSTN `uac_auth`, WSS,
  and SIPS live at the edge. FreeSWITCH only sees Kamailio, which keeps NAT, TLS and vendor
  credentials out of the media server.
- **RTPEngine transcode.** Phones may offer only PCMU, PCMA, G.729, G.723.1 or Opus. RTPEngine
  transcodes G.729 (bcg729) and G.723.1 (libavcodec); FreeSWITCH stays on G.711 and Opus.
- **Dialplan from Postgres.** IVR graphs, forwarding, simultaneous ring, the blocklist, `*98`
  Unity, recording and past-due outbound are rendered to FreeSWITCH XML on each INVITE. There is
  no static dialplan per tenant.
- **Globally unique SIP usernames.** Extension `101` is the short code inside one account;
  REGISTER uses `sipUsername` so two businesses can both have a 101 on the shared group realm.
- **Billing as a pure library.** `@pbx/billing` does 30/6, 7-day periods, prefix rates and
  proration without I/O. The web app rates CDRs, writes invoices, and returns 403 on past-due
  outbound before a vendor is used.
- **Course HTTP behind env.** DIDWW, Stripe and PSTN clients read base URLs and keys from the
  environment. Empty keys keep local SIPp and the 555 stock working.
- **Cards never touch our server.** Signup and saved cards use Stripe.js SetupIntent
  `client_secret` loaded from the course gateway URL.

## Developer guide

Start with [`demo/docs/teammate-guide.md`](demo/docs/teammate-guide.md). Dashboard clicks:
[`demo/docs/using-the-dashboard.md`](demo/docs/using-the-dashboard.md). Course VM env:
[`demo/docs/deploying.md`](demo/docs/deploying.md).

| Path                    | Purpose                                                   |
| ----------------------- | --------------------------------------------------------- |
| `demo/apps/web`         | Next.js dashboard, `/api/v1`, FreeSWITCH config endpoints |
| `demo/packages/db`      | Drizzle schema, migrations, Kamailio SQL views, seed      |
| `demo/packages/ivr`     | IVR flow schema and FreeSWITCH XML renderer               |
| `demo/packages/billing` | 30/6 rating, periods, prefix rates, proration             |
| `demo/infra`            | Compose stack, Kamailio, RTPEngine, FreeSWITCH, SIPp      |

Adding a customer-visible action: put the logic in `demo/apps/web/src/lib/v1/services/`, expose it
on the router, describe it in `lib/openapi/document.ts` (every field needs a description; the
document test checks this), then call the same function from the dashboard server action.

Call-path changes belong in `lib/freeswitch/` plus a SIPp case under `demo/infra/scripts/e2e/` when
the behaviour is audible on the wire.

Debug a failed `pnpm e2e:sip` case with `pnpm stack:logs kamailio` (or `rtpengine`, `freeswitch`)
and the SIPp traces in `demo/infra/e2e/.out/`. Docker VM clock skew vs the host is a common CDR
false negative; the tests compare rows to the database's `now()`.

## Team process and contributions

Fill this in before submission: goals, how work was divided, each member's responsibilities, how
you communicated, and internal milestones with target vs actual dates. This file does not invent
those names or dates.
