# Using the dashboard

How to run a hosted PBX account from the website. Screenshots are from the local demo
(`http://localhost:3000`) after `pnpm stack:up`, `pnpm db:seed`, and `pnpm dev`. Stack setup,
ports, and SIPp are in [README.md](../README.md).

There is no separate operator console for every customer, every call, or platform revenue. Each
login sees **one business at a time**. The only extra page for a platform operator is **Open
tickets**.

## Accounts and roles

| Kind | Who | What they can do |
| --- | --- | --- |
| Business **owner** or **admin** | Seed user `owner@demo.pbx.local`, or anyone you add via the API | Change this business: numbers, extensions, flows, cards, invoices |
| Business **member** | Created only through `POST /api/v1/users` | Read the same pages; they cannot buy numbers or change settings |
| Platform operator | Email listed in `PLATFORM_ADMIN_EMAILS` | Same as their business role, plus **Open tickets** (every account's open tickets) |

The seed owner is also listed as a platform operator in local `.env.local`, which is why **Open
tickets** appears in the sidebar below.

Switch businesses with the **Business** dropdown at the top of the sidebar. Create another business
under Settings.

## Create an account

Open [http://localhost:3000/register](http://localhost:3000/register) (or **Create an account** on
the login page). Registration can be turned off with `ALLOW_REGISTRATION=false`.

![Create account](images/16-register.png)

1. Enter your name, email, password (at least 10 characters), business name, and time zone.
2. Time zone is used for opening hours and invoice timestamps. It is fixed after signup.
3. If Stripe is configured, fill the card field (Stripe.js; the number never reaches this server)
   and submit. The first invoice period starts when the account is created.
4. If Stripe is not configured, the account is created without a card. Local demo accounts can
   still buy 555 stock.

The published plan on this form is **Starter**: $10.00 per 7 days, 2 included extensions, 100 US
minutes, extra extension $10.00. Other catalog prices (local number, toll-free, add-ons) show on
Invoices and Settings.

## Log in

![Log in](images/15-login.png)

Demo seed (development only):

| Field | Value |
| --- | --- |
| Email | `owner@demo.pbx.local` |
| Password | `demo-password` |

Wrong password returns 403. After login you land on Overview.

## Overview

![Overview](images/01-overview.png)

The home page for the selected business:

- Counts for calls today, unread voicemail, phone numbers, and extensions
- The five most recent calls
- A getting-started checklist
- The same WebRTC **softphone** as Test phone (register an extension, then dial)

SIP domain and time zone are shown under the business name.

## Phone numbers

Callers dial these E.164 numbers. Each number runs one published call flow. A number with no flow,
or a flow that is not published, rejects inbound calls.

![Phone numbers](images/02-numbers.png)

### Search and buy

1. Country ISO (default `US`), optional area code, kind (Any / Local / Toll-free).
2. **Search**.
3. Pick a call flow on the result row and **Buy**.

When `DIDWW_API_KEY` is unset (local default), search returns **local 555 stock**. Those numbers
are stored with `source: dev`. They work for SIPp and the test phone. They are not real NANP
assignments; a cell phone cannot reach them.

When DIDWW keys are set, search hits the course DID provider and buy creates a `source: didww`
order. Inbound from a real phone still needs the COMPAS public IPs, trunk host, and SRV records
described in the repository README.

### Development number

**Add a development number** registers an E.164 on this account without a provider order. Use it
for SIPp and local tests.

### Edit

Change the label or call flow and **Save**. **Remove** releases the number on this account.

## Extensions

Staff SIP accounts. A call flow transfers to these numbers (`101`, `102`, …). Dial `*98` from a
registered phone to hear that extension's voicemail box.

![Extensions](images/03-extensions.png)

### Create

**Create extension**: 2–6 digit number and a display name. A random SIP password is shown **once**.
Reset password generates a new one and invalidates the old one. Disable stops the phone from
registering; Delete removes the row.

Seed extensions:

| Number | Name | SIP password |
| --- | --- | --- |
| `101` | Kitchen | `demo-ext-101` |
| `102` | Counter | `demo-ext-102` |
| `103` | Owner (browser) | `demo-ext-103` |

SIP domain / realm is `demo-pizza.sip.pbx.local`. Server for a desk phone: `127.0.0.1:5060`
(UDP/TCP) or `ws://127.0.0.1:8080`. Codecs: G.711, Opus, G.729, G.723.1.

### Call handling

Per extension:

- **Voicemail box** — reached with `*98`
- **Forward when** — none, always, busy, or unanswered
- **Forward to** — another extension or an external E.164
- **Simultaneous ring** — extra E.164 numbers that ring with this extension

Always-forward to an external number uses the US or international PSTN vendor. International
targets need the international add-on (see Settings).

## Call flows

What happens when someone calls a business number. Every save creates a new version; calls already
in progress keep the old one.

![Call flows](images/04-flows.png)

**Create and open editor** starts from either:

- **A chime, then voicemail** — two nodes
- **Restaurant starter menu** — opening hours, DTMF menu, kitchen, ring group, hold, voicemail

A flow is **Live** only after you publish a version. Assign that flow on Phone numbers.

### Editor

![Call flow editor](images/05-flow-editor.png)

**Callers start at** picks the first node. **Save as draft version** keeps it unpublished.
**Save and publish** makes it live for assigned numbers. **Take offline** unpublishes.

Add a step with the type menu at the bottom:

| Step | What it does |
| --- | --- |
| Opening hours | Branch on weekday/time in the business time zone. `24:00` is midnight. Overnight hours need two windows |
| Menu | Play a prompt, wait for a key (`0`–`9`, `*`, `#`), jump to another step |
| Play a message | Play uploaded audio or a built-in tone, then continue |
| Transfer | Ring one extension or an outside number |
| Ring group | Ring several extensions at once or one after another |
| Hold with music | Announcement, then music, then continue |
| Voicemail | Record a message into a mailbox name |
| Hang up | End the call (`NORMAL_CLEARING`, `USER_BUSY`, or `CALL_REJECTED`) |

Prompts can use **Audio** uploads or built-in `chime` / `beep` / `ringback` / `silence`. Version
history at the bottom loads an old version into the editor; saving then creates a new version.

The seed **Main number** menu: `1` kitchen, `2` counter and kitchen, `3` hold, `9` voicemail. It
follows America/New_York opening hours. **E2E always open** on `+15551230099` is for `pnpm e2e:sip`.

## Audio

Recordings that flows play (greetings, menu prompts, closed messages). Until you upload files, use
the built-in tones in the flow editor.

![Audio](images/06-audio.png)

WAV, 16-bit PCM, mono or stereo, 8–48 kHz, up to 10 MB. 8 or 16 kHz mono sounds best on a phone.
Name the clip, choose the file, **Upload**. Play it in the list or delete it.

## Test phone

Browser WebRTC phone. Same widget as Overview. Register as an extension, then dial, answer, hold,
or transfer.

![Test phone](images/13-test-phone.png)

1. Pick an extension (`103` for the seed owner phone).
2. Enter the SIP password (`demo-ext-103`).
3. Tick **Send a test tone instead of the microphone** if you do not want to use the mic.
4. **Register**. Status should change from Offline.
5. Type a number or pick one from the list (`+15551230001` or `101`) and **Call**.
6. During a call: Hang up, Hold, Blind transfer, Attended transfer. The keypad sends DTMF.

When a flow rings this extension, **Answer** / **Decline** become available.

A cell phone cannot call localhost. Local tests are this page, a SIP softphone on `127.0.0.1:5060`,
or `pnpm e2e:sip`.

## Call log

This business's CDRs only. Times use the business time zone.

![Call log](images/07-calls.png)

Filter by number (full or partial), day range, direction (incoming / outgoing / internal),
extension, and outcome (answered / busy / no answer / failed / blocked). **Search**. If call
recording is on, answered calls can include a recording player.

## Voicemail

Messages left on a flow **Voicemail** step (not only `*98`). The sidebar badge is the unread
count.

![Voicemail](images/09-voicemail.png)

Play the message, **Mark read**, or **Delete**.

## Invoices

7-day billing for **this** business. Recurring charges (plan, numbers, extra extensions, add-ons)
are paid in advance. Usage of the previous period is itemized by call.

![Invoices](images/08-invoices.png)

Statuses: `open`, `paid`, `past_due`. Owner/admin can **Pay** an open or past-due invoice; the
saved card is charged. While the account is `past_due`, outbound PSTN is rejected with SIP 403
(including US).

There is no page that sums revenue across all customers.

## Tickets (customer)

Open a ticket when something fails. Close it when it works again. This list is **your** business
only.

![Tickets](images/10-tickets.png)

Filter All / Open / Closed. Fill subject and description, **Open ticket**. **Close** marks it
closed. The platform operator sees open tickets on the next page; they cannot reply from this UI.

## Open tickets (platform operator)

Shown only when the logged-in email is in `PLATFORM_ADMIN_EMAILS`. Bearer API keys cannot call
this; use a dashboard session.

![Open tickets](images/11-open-tickets.png)

Every account's **open** tickets, newest first: account name, subject, description, opened time.
Customers close their own tickets. This is not a user directory, call archive, or billing
dashboard.

## Blocklist

Inbound callers on this list are rejected with SIP 603 before anyone rings.

![Blocklist](images/12-blocklist.png)

Enter E.164 (`+15551239999`) and **Block number**. **Unblock** removes the row.

## Settings

![Settings](images/14-settings.png)

- **Business** — name and time zone
- **Phone system** — SIP domain (fixed; extension passwords are tied to it) and your role
- **Add-ons**
  - **International calling** — billed per 7-day period. While this is off, a staff phone that
    dials a non-US number is refused with **SIP 403**. US NANP still goes out (unless the account
    is past due). Canada and other `+1` countries count as international.
  - **Call recording** — billed per 7-day period. Answered calls are recorded when this is on.
- **Cards** — Stripe.js SetupIntent. The PAN never reaches this server. A newly saved card is
  charged against overdue invoices immediately.
- **Your businesses** — list of memberships; **Add a business** creates another tenant for the
  same user

## Features that are API-only

No dashboard buttons for these. OpenAPI: [http://localhost:3000/openapi.json](http://localhost:3000/openapi.json).

| Action | Endpoint |
| --- | --- |
| Mint an API key by email/password (owner/admin only; rotates the `login` key) | `POST /api/v1/tokens` |
| List / create / revoke API keys | `/api/v1/api-keys` |
| List / add users on this business (`admin` or `member`) | `/api/v1/users` |
| Platform open tickets (dashboard session whose email is a platform operator) | `GET /api/v1/support/tickets` |

Send `Authorization: Bearer <key>` or `x-api-key`. Dashboard cookie sessions still need a matching
Origin on mutations.

## Suggested order for a new business

1. Register or log in.
2. Settings: confirm time zone; add a card if you will buy real numbers or keep invoices paid.
3. Extensions: create staff phones; note each password.
4. Audio: upload greetings if you have WAV files.
5. Call flows: create, edit, **Save and publish**.
6. Phone numbers: search/buy or add a development number; attach the published flow.
7. Test phone: register `103` (or your extension) and dial the business number.
8. Call log / Voicemail / Invoices as calls happen.
9. Tickets if something is broken; Blocklist for abusive callers.
