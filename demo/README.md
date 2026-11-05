# Hosted PBX demo

Temporary Docker Compose demo of the hosted PBX: Kamailio, RTPEngine, FreeSWITCH, Postgres, object
storage and a Next.js dashboard. It lives under `demo/` so the existing NixOS/Rust tree
(`backend/`, `flake/`) stays untouched.

Signalling: Kamailio terminates WSS itself, then routes every call leg to FreeSWITCH. Media goes
through RTPEngine, which transcodes G.729 and G.723.1 so FreeSWITCH only needs G.711 and Opus.

New teammates: read [docs/teammate-guide.md](docs/teammate-guide.md) (architecture, every
feature, why, deploy, what to do next). Dashboard screenshots:
[docs/using-the-dashboard.md](docs/using-the-dashboard.md). Course VM:
[docs/deploying.md](docs/deploying.md).

## Quick start

Requirements: Node.js 20+, pnpm 9, Docker. On Windows, Docker Desktop (WSL2 backend) works for
development; see [Running on Windows](#running-on-windows) for the better WSL2 setup.

```bash
cd demo
pnpm install
pnpm stack:up          # creates infra/.env and apps/web/.env.local, builds, starts, migrates
pnpm db:seed           # demo tenant, extensions, IVR flow
pnpm dev               # dashboard on http://localhost:3000
```

The first `pnpm stack:up` compiles FreeSWITCH and RTPEngine and takes about 10 minutes. Other
helpers: `pnpm stack:ps`, `pnpm stack:logs [service]`, `pnpm stack:down`.

Demo login (development only, created by the seed):

| What            | Value                                                                                  |
| --------------- | -------------------------------------------------------------------------------------- |
| Dashboard       | `owner@demo.pbx.local` / `demo-password`                                               |
| Extensions      | `101` Kitchen, `102` Counter, `103` Owner (browser)                                    |
| Extension login | `demo-ext-101`, `demo-ext-102`, `demo-ext-103` (SIP domain `demo-pizza.sip.pbx.local`) |
| Business number | `+15551230001`                                                                         |

Page-by-page dashboard usage, with screenshots: [docs/using-the-dashboard.md](docs/using-the-dashboard.md).
Full teammate guide: [docs/teammate-guide.md](docs/teammate-guide.md).

## Try a call without a phone

1. Open **Test phone** in the dashboard.
2. Pick extension `103`, enter `demo-ext-103`, tick "Send a test tone instead of the microphone"
   (or allow the microphone) and press **Register**.
3. Dial `+15551230001`, then press keys: `1` kitchen, `2` counter and kitchen, `3` hold music,
   `9` voicemail. The page also receives calls: when a flow rings extension `103`, an incoming
   call banner with **Answer** and **Decline** appears.

The demo flow follows opening hours (America/New_York); outside them callers hear the closed message
and can only leave a voicemail. `pnpm e2e:sip` also creates an always-open flow on `+15551230099`.

Any SIP softphone works as well: register `101@demo-pizza.sip.pbx.local` with `demo-ext-101`
against `127.0.0.1:5060` (UDP/TCP) or `ws://127.0.0.1:8080` (WebSocket).

## Tests

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm check:english   # static checks and unit tests
pnpm e2e:sip           # SIPp end-to-end suite (stack, seed and `pnpm dev` must be running)
pnpm verify:codecs     # RTPEngine codec matrix: PCMU, PCMA, G.729, G.723.1, Opus (stack running)
pnpm load:probe        # concurrent API + xml_curl timings (stack, seed and `pnpm dev` must be running)
```

`pnpm e2e:sip` drives real SIP and RTP through Kamailio, RTPEngine, FreeSWITCH and the Next.js app:
digest authentication, IVR digits (SIP INFO and RFC 2833), transfer to a phone, a ring group with an
offline member, hold with music, voicemail upload, call detail records, unauthenticated DID inbound,
outbound PSTN digest, `*98` Unity, the caller blocklist, always-forward, simultaneous ring to an
external number, past-due outbound blocked, and international dialling without the add-on. Run one
case with `pnpm e2e:sip --only <name>`. Traces are written to `infra/e2e/.out/`.

Things that help when a case fails:

- The Docker VM clock can differ from the host clock by a few seconds; the tests therefore compare
  database rows against the database's own `now()`.
- After a laptop sleep, FreeSWITCH used to report times minutes in the past (it counted time on a
  monotonic clock that stops during suspend), so call records no longer matched the database clock.
  `enable-use-system-time` in `switch.conf.xml` makes it follow the wall clock. If records still look
  skewed, compare `docker exec pbx-demo-freeswitch-1 date -u` with `fs_cli -x "strftime %H:%M:%S"` and
  restart the stack.
- SIPp answers OPTIONS automatically (`-aa`) and Kamailio sends keep-alive OPTIONS to registered LAN
  phones, so those requests count towards `-m`; the kitchen phone scenario uses a high call count and
  is stopped by the runner.
- `pnpm stack:logs kamailio` (or `rtpengine`, `freeswitch`) shows what the proxy decided; RTPEngine
  logs `Unknown call-id` warnings while the tests poll it before a call exists - that is harmless.

## Running on Windows

Docker Desktop publishes UDP ports through a user-space proxy. That is fine for SIP signaling and
for a handful of RTP streams, but it is the weakest part of a Windows setup. Recommended options,
best first:

1. **Docker Engine inside WSL2 (Ubuntu)** with mirrored networking. Create `%UserProfile%\.wslconfig`:

   ```ini
   [wsl2]
   networkingMode=mirrored
   ```

   then `wsl --shutdown`, open Ubuntu, install Docker Engine, clone the repo into the Linux
   filesystem (not `/mnt/c`) and run the commands above there. `localhost` ports are then shared
   with Windows, including UDP, so softphones on Windows can register to `127.0.0.1:5060`.

2. **Docker Desktop (WSL2 backend)** also works for development. Keep
   `RTPENGINE_ADVERTISED_IP=127.0.0.1` and run softphones/browsers on the same Windows machine.

Always keep the repository on LF line endings (`pnpm normalize:eol`); a carriage return in a shell
script or Kamailio/FreeSWITCH config breaks the containers.

## Ports

| Port        | Protocol | Service     | Notes                                                      |
| ----------- | -------- | ----------- | ---------------------------------------------------------- |
| 5060        | UDP/TCP  | Kamailio    | SIP for desk phones and softphones                         |
| 5061        | TCP      | Kamailio    | SIPS (`_sips._tcp`); SRTP/SDES for TLS-registered phones   |
| 8080        | TCP      | Kamailio    | WebSocket (`ws://`) for browsers in dev                    |
| 8443        | TCP      | Kamailio    | Secure WebSocket (`wss://`), self-signed cert              |
| 30000-30100 | UDP      | RTPEngine   | RTP/SRTP/ICE media                                         |
| 55432       | TCP      | Postgres    | Bound to 127.0.0.1 (container port 5432)                   |
| 9000        | TCP      | S3 (RustFS) | S3 API, bound to 127.0.0.1                                 |
| 22222       | UDP      | RTPEngine   | ng control protocol, 127.0.0.1 only (`pnpm verify:codecs`) |

FreeSWITCH (5080), the Kamailio internal listener (5070) and the Kamailio LAN listener (5061) are
only reachable inside the Docker network. The LAN listener is for phones on the Docker network, such
as the SIPp containers of `pnpm e2e:sip`: their media uses a separate RTPEngine `lan` interface, so
they need no published ports.

## Codecs

| Codec          | Browser | SIP phone | FreeSWITCH | RTPEngine               |
| -------------- | ------- | --------- | ---------- | ----------------------- |
| Opus           | yes     | optional  | yes        | native / transcode      |
| G.711 (PCMU/A) | yes     | yes       | yes        | native / transcode      |
| G.729          | no      | yes       | no         | transcoded (bcg729)     |
| G.723.1        | no      | yes       | no         | transcoded (libavcodec) |

Verify an RTPEngine build supports every codec with `pnpm verify:codecs` (needs the stack running).

## Layout

| Path            | Purpose                                                    |
| --------------- | ---------------------------------------------------------- |
| `apps/web`      | Next.js dashboard, admin API, `/api/internal/freeswitch/*` |
| `packages/db`   | Drizzle schema, migrations, Kamailio SQL views, seed data  |
| `packages/ivr`  | IVR flow schema (Zod) and FreeSWITCH XML renderer          |
| `infra`         | Docker Compose stack and Kamailio / RTPEngine / FreeSWITCH |
| `infra/scripts` | Stack helper, SIPp end-to-end tests, codec verification    |

Never commit `infra/.env` or `apps/web/.env.local`.

## Course VM (env swap)

The process on a COMPAS host is the same Compose stack. Fill course keys and advertised addresses;
do not fork the code. Step-by-step (why local defaults exist, which two env files to edit, SRV,
TLS certs, billing cron, go-live checks): [docs/deploying.md](docs/deploying.md). Short env table:
repository [README](../README.md#pointing-the-same-binary-at-the-course-vm).

Locally the generated `apps/web/.env.local` leaves DIDWW, Stripe and PSTN vendor fields empty.
Search and buy then use the 555 stock; outbound PSTN and DID inbound use the SIPp stubs on
`172.28.0.40`–`42`. When those keys are set, the same endpoints talk to Course Services instead.

## Language policy

All code, comments, documentation and UI strings are written in English.
