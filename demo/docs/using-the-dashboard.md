# Using the dashboard

How to run a hosted PBX account from the website. Screenshots are from the local demo
(`http://localhost:3000`) after `pnpm stack:up`, `pnpm db:seed`, and `pnpm dev`. Architecture,
why, API, deploy, and follow-up work: [teammate-guide.md](./teammate-guide.md). Stack setup,
ports, and SIPp are in [README.md](../README.md).

There is no separate operator console for every customer, every call, or platform revenue. Each
login sees **one business at a time**. The only extra page for a platform operator is **Open
tickets**.

- [Shell](#shell)
- [Accounts and roles](#accounts-and-roles)
- [Create an account](#create-an-account)
- [Log in](#log-in)
- [Set up your business (onboarding)](#set-up-your-business-onboarding)
- [Overview](#overview)
- [Phone numbers](#phone-numbers)
- [Extensions](#extensions)
- [Call flows](#call-flows)
- [Audio](#audio)
- [Test phone](#test-phone)
- [Call log](#call-log)
- [Recordings](#recordings)
- [Voicemail](#voicemail)
- [Invoices](#invoices)
- [Tickets (customer)](#tickets-customer)
- [Open tickets (platform operator)](#open-tickets-platform-operator)
- [Blocklist](#blocklist)
- [Users](#users)
- [Settings](#settings)
- [Corner notices](#corner-notices)
- [Features that are API-only](#features-that-are-api-only)
- [Suggested order for a new business](#suggested-order-for-a-new-business)

## Shell

Every dashboard page shares the same chrome.

**Sidebar (top to bottom)**

| Control                                                               | What it does                                                                                                                               |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **PBX** wordmark                                                      | Branding only                                                                                                                              |
| **Business** dropdown                                                 | Switches the active account. Submits as soon as you pick another name. Pages then show that business's numbers, calls, invoices, and so on |
| **Overview**                                                          | Home                                                                                                                                       |
| **Phone numbers**                                                     | DIDs callers dial                                                                                                                          |
| **Extensions**                                                        | Staff SIP accounts                                                                                                                         |
| **Call flows**                                                        | IVR graphs assigned to numbers                                                                                                             |
| **Audio**                                                             | WAV prompts for flows                                                                                                                      |
| **Call log**                                                          | This business's CDRs                                                                                                                       |
| **Recordings**                                                        | WAV of answered calls while the recording add-on is on                                                                                     |
| **Invoices**                                                          | This business's 7-day bills                                                                                                                |
| **Voicemail**                                                         | Messages; a numeric **badge** is the unread count                                                                                          |
| **Tickets**                                                           | This business's support tickets                                                                                                            |
| **Open tickets**                                                      | Every account's open tickets. Shown only when the logged-in email is in `PLATFORM_ADMIN_EMAILS`                                            |
| **Blocklist**                                                         | Inbound callers to reject                                                                                                                  |
| **Test phone**                                                        | Browser WebRTC phone (the same widget as Overview)                                                                                         |
| **Users**                                                             | People who can log in to this business                                                                                                     |
| **Settings**                                                          | Name, time zone (read-only), add-ons, cards, extra businesses                                                                              |
| Your **name**, **email**, and **role** (`owner` / `admin` / `member`) | Session identity                                                                                                                           |
| **Log out**                                                           | Ends the cookie session and returns to Log in                                                                                              |

The Overview link is highlighted only on `/dashboard`, not on every sub page.

**Main column** is the page body (max width about the screenshots below). Every list
(Call log, Recordings, Voicemail, Invoices, Tickets, Phone numbers, Extensions, Call flows,
Audio, Users, Blocklist, Open tickets) loads **10 / 25 / 50** rows per page. The default is 25.

Members (`role: member`) can open every page and use the test phone, tickets, and voicemail
read/unread. They cannot create, edit, buy, delete, pay, or change settings. Those buttons are
hidden. Owners and admins add members and admins on **Users** (or `POST /api/v1/users`).

## Accounts and roles

| Kind                            | Who                                                                                     | What they can do                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Business **owner** or **admin** | Seed user `owner@demo.pbx.local`, or anyone you add on **Users** / `POST /api/v1/users` | Change this business: numbers, extensions, flows, cards, invoices, users          |
| Business **member**             | Added on **Users** or `POST /api/v1/users`                                              | Read the same pages; they cannot buy numbers or change settings                   |
| Platform operator               | Email listed in `PLATFORM_ADMIN_EMAILS`                                                 | Same as their business role, plus **Open tickets** (every account's open tickets) |

The seed owner is also listed as a platform operator in local `.env.local`, which is why **Open
tickets** appears in the sidebar.

Switch businesses with the **Business** dropdown. Create another business under Settings → Your
businesses.

## Create an account

Open [http://localhost:3000/register](http://localhost:3000/register) (or **Create an account** on
the login page). Registration can be turned off with `ALLOW_REGISTRATION=false`; then `/register`
redirects to login.

![Create account](images/16-register.png)

| Field              | Rules                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan blurb         | **Starter**: $10.00 per 7 days, 2 included extensions, 100 US minutes, extra extension $10.00. Other catalog prices (local number, toll-free, add-ons) show on Invoices and Settings                                                                                                                                                                                |
| Your name          | Required                                                                                                                                                                                                                                                                                                                                                            |
| Email              | Required; becomes the login                                                                                                                                                                                                                                                                                                                                         |
| Password           | At least 10 characters                                                                                                                                                                                                                                                                                                                                              |
| Business name      | Required; first tenant for this user                                                                                                                                                                                                                                                                                                                                |
| Time zone          | Native `<select>` of IANA zones, grouped by region (`America`, `Europe`, …). Underscores in names show as spaces (`America/New York`). Defaults to the browser zone. Used for invoice timestamps and as the default for new Opening hours steps. **Fixed after signup** (website and API). Hours **inside an already saved flow** keep the zone stored on that step |
| Card               | Shown only when Stripe is configured. Stripe.js; the PAN never reaches this server                                                                                                                                                                                                                                                                                  |
| **Create account** | Creates the user, the business, the first 7-day invoice period, and (if Stripe ran) attaches the card                                                                                                                                                                                                                                                               |
| **Log in**         | Link to `/login`                                                                                                                                                                                                                                                                                                                                                    |

If Stripe is not configured, the account is created without a card. Local demo accounts can still
buy 555 stock.

A user who is already logged in and visits `/register` is sent to Overview.

## Log in

![Log in](images/15-login.png)

| Field                 | Rules                                                         |
| --------------------- | ------------------------------------------------------------- |
| Email                 | Required                                                      |
| Password              | Required. Wrong password returns **403** with an inline error |
| **Log in**            | Cookie session; lands on Overview                             |
| **Create an account** | Shown only when `ALLOW_REGISTRATION` is true                  |

Demo seed (development only):

| Field    | Value                  |
| -------- | ---------------------- |
| Email    | `owner@demo.pbx.local` |
| Password | `demo-password`        |

`/` redirects to Overview when logged in, otherwise to Log in.

## Set up your business (onboarding)

`/onboarding` is for a logged-in user who does not belong to any business yet (for example an API
user created without a tenant). If they already have a business, this page redirects to Overview.

| Field               | Rules                                         |
| ------------------- | --------------------------------------------- |
| Business name       | Required                                      |
| Time zone           | Same IANA select as signup                    |
| **Create business** | Creates the tenant and sends them to Overview |

## Overview

The home page for the selected business.

![Overview](images/01-overview.png)

**Header:** business name, then `SIP domain … · time zone …`.

**Softphone:** the same WebRTC widget as [Test phone](#test-phone). If this business has no
extensions yet, a line under it says to add one first.

**Four stat tiles** (each is a link):

| Tile             | Count                                    | Goes to       |
| ---------------- | ---------------------------------------- | ------------- |
| Calls today      | CDRs whose start is after local midnight | Call log      |
| Unread voicemail | `isRead = false`                         | Voicemail     |
| Phone numbers    | DID rows, including Released             | Phone numbers |
| Extensions       | Staff SIP accounts                       | Extensions    |

**Recent calls:** the five newest CDRs. Columns: When (business time zone), From, To, Length.
Empty copy: “No calls yet. Place one from the test phone.”

**Getting started** checklist (Done / To do, each row is a link):

| Step                                      | Done when                    |
| ----------------------------------------- | ---------------------------- |
| Add extensions for your staff phones      | At least one extension       |
| Build a call flow (menu, hold, voicemail) | At least one flow            |
| Attach a business number to the flow      | At least one DID             |
| Call your number from the test phone      | At least one call in the log |

## Phone numbers

Callers dial these E.164 numbers. Each row is one DID on this business. The table is not a catalog
of special number types — the left box is a nickname you typed, and the dropdown is which **call
flow** (from the Call flows page) runs when someone dials that DID.

![Phone numbers](images/02-numbers.png)

| Column     | What it is                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Number     | The E.164 callers dial. **Released** next to it (dotted underline) means Remove was used. Hover or focus it: “Remove was used. The number keeps working until the prepaid period ends, then it is dropped.”                                                                           |
| Label      | Free-text nickname (`Main line`, `New York`, anything), max 60 characters. It does not change routing                                                                                                                                                                                 |
| Call flow  | Which published flow this DID runs. The names in the list are the flows you created, not built-in modes. Unpublished flows show as `Name (not published)`                                                                                                                             |
| **Save**   | Writes label and flow                                                                                                                                                                                                                                                                 |
| **Remove** | Confirms, then releases the number. If `paidThrough` is still in the future, the row stays with **Released** and still answers until that instant. If the period has ended, the row is deleted. A DIDWW number is also terminated at the provider so it drops at the end of its cycle |

After a fresh `pnpm db:seed` (and `pnpm e2e:sip` once), the seed account only has two DIDs. Extra
rows on a local dashboard (bought 555 stock, **Add a development number**, leftover API tests) are
not part of the product — relabel or Remove them.

| Seed DID       | Default label | Call flow           | What callers get                                                                                                                                          |
| -------------- | ------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `+15551230001` | Main line     | **Main number**     | Restaurant hours, then the DTMF menu (`1` kitchen / `101`, `2` ring group, `3` hold, `9` voicemail). Closed → message, then voicemail                     |
| `+15551230099` | E2E fixture   | **E2E always open** | Same kind of menu, but no hours check, so SIPp (`pnpm e2e:sip`) always hits the keys. Extra digits `4` and `5` cover always-forward and simultaneous ring |

**No call flow (calls are rejected)** is the empty dropdown, not a flow you publish. Inbound to
that DID is refused with SIP **480** until you pick a published flow and Save. A flow that exists
but is not published is the same: callers are rejected.

A DID cannot point at extension `101` by itself. Route it to a flow whose first step is a
**Transfer** to `101`, or to a **Menu** whose keys jump to that transfer. That is how number
routing in the spec maps onto this page (DID → hours, menu, ring group, or extension).

Members see labels and flow names as text, with no Save / Remove.

### Search and buy

Country ISO (default `US`), optional area code, kind (**Any** / **Local** / **Toll-free**), then
**Search**. Results show E.164, kind, and city. On each row pick a call flow (or leave **No call
flow yet**) and **Buy**. The label is filled from the city (or region).

When `DIDWW_API_KEY` is unset (local default), search returns **local 555 stock**. Those numbers
are stored with `source: dev`. They work for SIPp and the test phone. They are not real NANP
assignments; a cell phone cannot reach them. Stock examples: `+15551230002` / `0003` (New York
local), a Hoboken local, `+18005551201` and `+18885551201` (toll-free). The seed DID `0001` is
omitted from stock so SIPp keeps using the pizza line.

When DIDWW keys are set, search hits the course DID provider and buy creates a `source: didww`
order. Inbound from a real phone still needs the COMPAS public IPs, trunk host, and SRV records
described in the repository README.

### Add a development number

Registers an E.164 on this account without a provider order. Use it for SIPp and local tests.

| Field          | Rules                                         |
| -------------- | --------------------------------------------- |
| Phone number   | Required E.164, for example `+1 555 123 4567` |
| Label          | Optional nickname                             |
| Call flow      | Optional; empty means no flow yet             |
| **Add number** | Creates the DID (`source: dev`)               |

## Extensions

Staff SIP accounts. A call flow transfers to these numbers (`101`, `102`, …). Dial `*98` from a
registered phone to hear that extension's voicemail box (Cisco Unity-style conversation).

![Extensions](images/03-extensions.png)

### Table

| Column                   | What it is                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Number                   | Short code unique in this business, 2–6 digits                                                                      |
| SIP username             | Digest username phones register with (on the demo account this matches the short code, for example `101`)           |
| Name                     | Display name shown to people you call                                                                               |
| Status                   | **Enabled** (green) or **Disabled** (grey)                                                                          |
| **Reset password**       | Confirms. Invalidates the old password. The new one appears once in the amber corner card                           |
| **Disable** / **Enable** | Disable refuses REGISTER and stops the phone ringing. Enable restores it. Seed 101–105 should stay enabled for SIPp |
| **Delete**               | Confirms and removes the row                                                                                        |

### Add an extension

| Field                | Rules                                                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension number     | 2 to 6 digits, unique in this business                                                                                                                                                                    |
| Name                 | Required, max 60, for example Kitchen                                                                                                                                                                     |
| **Create extension** | Generates a random SIP password, shown **once** in the amber corner card (Copy / Close). Creating more extensions than the plan includes (Starter: 2) bills an extra-extension line on the current period |

Seed extensions (development only):

| Number | Name                          | SIP password                                                       |
| ------ | ----------------------------- | ------------------------------------------------------------------ |
| `101`  | Kitchen                       | `demo-ext-101`                                                     |
| `102`  | Counter                       | `demo-ext-102`                                                     |
| `103`  | Owner (browser)               | `demo-ext-103`                                                     |
| `104`  | E2E always-forward to kitchen | `demo-ext-104` (created by `pnpm e2e:sip`, always-forwards to 101) |
| `105`  | E2E simultaneous ring to PSTN | `demo-ext-105` (created by `pnpm e2e:sip`)                         |

SIP domain / realm for the seed business is `demo-pizza.sip.pbx.local`. Desk phone server:
`127.0.0.1:5060` (UDP/TCP) or `ws://127.0.0.1:8080`. Codecs: G.711 (PCMU/PCMA), Opus, G.729,
G.723.1.

### Call handling (one card per extension)

| Field                   | What it does                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| **Voicemail box**       | Checkbox. When on, `*98` from this phone plays that mailbox                                         |
| **Forward when**        | **Do not forward** / **Always** / **When busy** / **When unanswered**                               |
| **Forward to**          | **Not set** / **Another extension** / **External number**                                           |
| **Forward destination** | Extension short code, or E.164 such as `+15551239999`                                               |
| **Simultaneous ring**   | Extra E.164 numbers (comma-separated, up to 8) that ring **with** this extension. First answer wins |
| **Save call handling**  | Writes the card                                                                                     |

Always-forward or simultaneous ring to an external number uses the US or international PSTN
vendor. International targets need the international add-on (see Settings). While the account is
`past_due`, outbound PSTN is SIP **403**.

### Connecting a phone (read-only)

Username (SIP username in the table), domain / realm (`tenant.sipDomain`), server (UDP/TCP 5060),
codecs listed above.

### `*98` on a registered phone (not a dashboard page)

Main menu: `1` new messages, `3` then `1` saved messages. During playback: `1` restart, `2` save,
`3` delete, `##` next. After playback: `1` replay, `2` save, `3` delete, `#` next. Changes show
here on Voicemail as well.

## Call flows

What happens when someone calls a business number. Every save can create a new **immutable
version**; calls already in progress keep the old one because node destinations include the
version id.

![Call flows](images/04-flows.png)

### List

| Column              | What it is                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------- |
| Name                | Link to the editor. Description (if any) under the name                                  |
| Status              | **Draft** (no published version; assigned numbers reject callers) or **Live: version N** |
| Numbers             | E.164s currently pointing at this flow, or `-`                                           |
| Updated             | Business time zone                                                                       |
| **Edit** / **View** | Opens the editor (View for members)                                                      |
| **Delete**          | Confirms. Refuses if any DID still points here — retarget those numbers first            |

### Create a call flow

| Field                      | Rules                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                       | Required, max 60, unique per business. Placeholder `Main number`                                                                                                             |
| Start from                 | **A chime, then voicemail** — play + voicemail. **Restaurant starter menu** — opening hours, DTMF menu, kitchen, ring group, hold, voicemail, using the first two extensions |
| **Create and open editor** | Saves and navigates to `/dashboard/flows/<id>`                                                                                                                               |

The two **seed** flow names (you can rename them; they are not system presets):

| Flow name           | Why it exists                                                                                                                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Main number**     | Demo pizza line on `+15551230001`. Opening hours in America/New_York, then `1` kitchen, `2` counter and kitchen, `3` hold, `9` voicemail                                                                                               |
| **E2E always open** | Fixture for `pnpm e2e:sip` on `+15551230099`. Description: `Fixture for pnpm e2e:sip`. No hours check. Keys `1`–`5` and `9`. Do **not** rename this if you still run `pnpm e2e:sip` — the fixture looks the flow up by that exact name |

Those names show up in the Phone numbers dropdown only because the flows were published and
assigned. **No call flow** on that dropdown is not a third seed flow.

### Editor

![Call flow editor](images/05-flow-editor.png)

Header of this page: flow name, description, **All call flows** link, Live/Draft badge, and which
DIDs use it (`Used by +1555…` or `Not attached to a phone number yet.`).

**Callers start at** picks the first node. **Editing version N** is the version loaded into the
form (from history **Open**, or the live/latest version).

Each step is a card:

- Type badge (`Menu (press a key)`, `Play a message`, …) and a small id (`menu-1`)
- **Start** badge on the entry node
- **Step name** (optional label, max 80) — this is what other “go to” dropdowns show
- **Remove** deletes the step

**Add a step:** type dropdown + **Add**. Types:

| Step                    | Fields                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Opening hours**       | Time zone (IANA select; if it differs from the business zone, a hint shows the business zone). One or more windows (max 14): weekday checkboxes `mon`–`sun`, opens / closes as 24-hour times (`24:00` is midnight; overnight needs two windows), **Remove** / **Add hours**. **When open, go to** and **When closed, go to** (required other steps)                                              |
| **Menu (press a key)**  | **Menu prompt** (audio). **When the caller presses…** one DTMF key per row: `0`–`9`, `*`, `#` (twelve keys, **not** extension numbers like `101`). **go to** another step. **Remove** / **Add key** (disabled at 12 keys). **Seconds to wait for a key** 1–30. **Attempts** 1–5. **Played after a wrong key** (optional audio). **If the caller presses nothing valid** (other step, or hang up) |
| **Play a message**      | **Message** (audio), **Then continue with** (other step, or hang up)                                                                                                                                                                                                                                                                                                                             |
| **Transfer to a phone** | **Connect the caller to** a staff extension **or** an outside E.164. **Ring for (seconds)** 5–120. **If nobody answers** (other step, or hang up)                                                                                                                                                                                                                                                |
| **Ring group**          | Checkboxes for which extensions ring. **How they ring:** **All at once** or **One after another**. **Ring for (seconds)** 5–120. **If nobody answers**                                                                                                                                                                                                                                           |
| **Hold with music**     | Optional announcement audio, **Hold for (seconds)** 1–600, **Then continue with** (required)                                                                                                                                                                                                                                                                                                     |
| **Voicemail**           | Optional greeting audio, **Mailbox name** (max 32, default `general` — this label shows on the Voicemail page), **Longest message (seconds)** 5–300                                                                                                                                                                                                                                              |
| **Hang up**             | Reason sent to the caller: **Normal hang up**, **Busy signal**, or **Call rejected**                                                                                                                                                                                                                                                                                                             |

Audio dropdowns: **Built-in chime**, **Built-in beep**, **Built-in ringback tone**, **Silence**,
plus every clip from the Audio page. Optional fields can be **None**. Upload WAVs on Audio; the
editor does not attach files itself.

IVR menus collect a **single keypad digit**, then jump to another step. Callers never type `101`
at this prompt. `101` is the kitchen **extension**: a Transfer step rings it, or a registered
phone dials it as an internal call.

Validation: red list of problems (save buttons disabled until fixed). Amber warnings, including
“Extension N does not exist. Calls to it will skip this step.”

| Button                    | What it does                                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Save as draft version** | Writes a new version if the graph changed. Does **not** take the live version offline. Pending label is **Saving…** only on this button                               |
| **Save and publish**      | Same save, then that version becomes Live. New calls use it immediately. Already-running calls keep the old version. Pending label is **Saving…** only on this button |
| Members                   | “Only owners and admins can edit call flows.”                                                                                                                         |

If you save with no edits: “No changes since version N.”

### Version history

| Column           | What it is                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version          | Integer, oldest first in the database, newest at the top of this table                                                                                                             |
| Saved            | Business time zone                                                                                                                                                                 |
| By               | User who saved it, or `-` for seed/fixture                                                                                                                                         |
| Status           | **Live** on the published version                                                                                                                                                  |
| **Open**         | Loads that version into the editor (`?version=N`). Saving then creates a **new** version; it does not rewrite history                                                              |
| **Make live**    | Publishes that existing version without a new save (hidden on the already-live row)                                                                                                |
| **Take offline** | Confirms. Sets published version to none. Assigned numbers then reject callers with SIP 480 until you publish again. Do not take **E2E always open** offline if you still run SIPp |

### Name and description

At the bottom of the editor. Display only — it does not change routing, menu keys, or which DIDs
are attached (those use the flow id).

| Field       | Rules                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| Name        | Required, max 60, unique per business. Shows in the flows list, the editor title, and the Phone numbers dropdown |
| Description | Optional, max 200. Shows under the name in the list. Callers never hear it                                       |
| **Save**    | Writes name/description only                                                                                     |

Renaming **E2E always open** is allowed on this form, but the next `pnpm e2e:sip` looks up that
exact name and will create a second flow if it is missing.

## Audio

Recordings that flows play (greetings, menu prompts, closed messages). Until you upload files, use
the built-in tones in the flow editor.

![Audio](images/06-audio.png)

Each clip: name, duration, size in KB, created time, an HTML5 **play** control
(`/api/audio/<id>`), and **Delete** (confirms). Empty copy: “No recordings yet.”

**Upload a recording**

| Field      | Rules                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Name       | Required, max 80, for example Welcome greeting                                                                                                                                                   |
| WAV file   | 16-bit PCM, mono or stereo, 8–48 kHz, up to 10 MB. 8 or 16 kHz mono sounds best on a phone. Accepts `.wav` / `audio/wav`                                                                         |
| **Upload** | Tries a presigned PUT to object storage, then falls back to `POST /api/audio/upload` through this server. Either path validates the file before it becomes an asset. Success toast **Uploaded.** |

Deleting a clip that a **live** flow still references leaves that step as “Missing audio file”
until you edit the flow.

## Test phone

Browser WebRTC phone. Same widget as Overview. Register as an extension, then dial, answer, hold,
or transfer. Media goes Kamailio → RTPEngine → FreeSWITCH.

![Test phone](images/13-test-phone.png)

If there are no extensions, the page is only: “Create an extension first; the test phone
registers as one of them.”

### Register an extension

| Control                                        | What it does                                                                                                                 |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Extension**                                  | Dropdown of this business's extensions. Locked while registered                                                              |
| **SIP password**                               | Kept in this page's memory only. Shown once when the extension was created or reset                                          |
| **Send a test tone instead of the microphone** | 440 Hz tone instead of getUserMedia. Locked while registered                                                                 |
| **Register**                                   | SIP REGISTER over `NEXT_PUBLIC_SIP_WS_URL` (local default `ws://localhost:8080`). Status: Offline → Connecting… → Registered |
| **Unregister**                                 | Disabled during a call or while ringing                                                                                      |
| Status text                                    | Offline, Connecting, Registered, Calling, Ringing, In call, On hold, Consult                                                 |
| Server                                         | The WebSocket URL                                                                                                            |

Seed: extension `103`, password `demo-ext-103`.

### Call

| Control                              | What it does                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| Incoming banner                      | **Incoming call** when a flow rings this extension                                        |
| **Number to call or transfer**       | Type E.164 or a short code (`+15551230001` or `101`)                                      |
| **Pick a number…**                   | Quick list of this business's DIDs and extensions; choosing one fills the box             |
| **Call**                             | INVITE. Disabled unless registered, a number is filled, and you are not already in a call |
| **Answer** / **Decline** via Hang up | Enabled while Ringing. A second incoming call while busy is declined automatically        |
| **Hang up**                          | Ends the consult leg if any, otherwise the primary call                                   |
| **Hold** / **Resume**                | Hold the far end                                                                          |
| **Blind transfer**                   | Sends the live call to the number in the box, then drops you                              |
| **Attended transfer**                | Holds the caller, dials the number in the box (Consult)                                   |
| **Complete transfer**                | Bridges the caller to the consult party and drops you                                     |
| Keypad `1`–`9`, `*`, `0`, `#`        | DTMF on the live (or consult) call, for IVR menus                                         |
| Event log                            | Last 40 SIP lines (register, dial, hold, keys)                                            |

A cell phone cannot call localhost. Local tests are this page, a SIP softphone on `127.0.0.1:5060`,
or `pnpm e2e:sip`. On some Windows Docker setups the call **connects** but media is silent; that is
the UDP path to RTPEngine, not a missing dashboard control.

## Call log

This business's CDRs only. Times use the business time zone. Newest first. **10 / 25 / 50**
rows per page (default 25). Opening the page browses this business's calls (tenant + start time).
**Search** runs a separate filtered query; **Clear** returns to browse.

![Call log](images/07-calls.png)

**Filters** (GET form, **Search** / **Clear**):

| Field     | What it matches                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Number    | Full or partial, against From **or** To                                                                                                 |
| From / To | Calendar days in the business time zone (To is inclusive)                                                                               |
| Direction | Any / Incoming / Outgoing / Internal                                                                                                    |
| Extension | Short code against the CDR extension field **or** From **or** To (so `103` still finds calls that only stored 103 in the phone numbers) |
| Outcome   | Any / Answered / Busy / No answer / Failed / Blocked                                                                                    |

**Table:** Started, Direction, From, To, Result (colored badge), Length.

Pager: **10 / 25 / 50**, **Newer** / **Older**, and “Page N of M · T calls”.

Call **recordings** are not a column on this page. Turn the add-on on under Settings; play files
on [Recordings](#recordings).

## Recordings

WAV of answered calls while **Call recording** is on under Settings. Newest first. Same 16-bit
PCM mono 8 kHz files as `GET /api/v1/recordings`.

Each row: From → To (from the linked call log, or **Unknown**), time in the business time zone,
duration, direction, HTML5 **play**. Empty copy: “Turn on call recording under Settings…” when
the add-on is off; “No recordings yet…” when it is on and nothing has been stored.

There is no delete control here. Turning the add-on off stops new files; existing rows stay.

## Voicemail

Messages left on a flow **Voicemail** step **and** the same mailboxes you reach with `*98`. Newest
first, **10 / 25 / 50** rows per page. The sidebar badge is the unread count.

![Voicemail](images/09-voicemail.png)

Each row: caller (or **Unknown caller**), **New** if unread, mailbox name badge (`general`,
`e2e`, …), time, duration, HTML5 **play**, **Mark read** / **Mark unread** (any role), **Delete**
(owner/admin, confirms). Empty copy: “No messages yet.”

## Invoices

7-day billing for **this** business, aligned to midnight in the account time zone on the signup
weekday. Recurring charges (plan, numbers, extra extensions, add-ons) are paid in advance. Usage
of the previous period is itemized by call (30/6, US included minutes then overage).

![Invoices](images/08-invoices.png)

Each invoice card:

| Piece                 | What it is                                                                            |
| --------------------- | ------------------------------------------------------------------------------------- |
| Title                 | Total in USD and status words (`open`, `paid`, `past due`)                            |
| Period                | Start–end in the business time zone                                                   |
| Badge                 | `open` (amber), `paid` (green), `past_due` (red), `void`                              |
| Paid / Due timestamps | When the card was charged, or when payment is due                                     |
| **Pay**               | Owner/admin, only for `open` or `past_due`. Charges the saved card (**Charging…**)    |
| Line table            | Description, kind (`plan`, `extension`, `number`, `addon`, `usage`, `credit`), amount |

While the account is `past_due`, outbound PSTN is rejected with SIP **403** (including US). Adding
a new card under Settings charges overdue invoices immediately and unblocks outbound.

There is no page that sums revenue across all customers.

## Tickets (customer)

This list is **your** business only. Open a ticket when something fails. Close it when it works
again. Any logged-in member of the business can open or close.

![Tickets](images/10-tickets.png)

**All** / **Open** / **Closed** filters.

| Column                | What it is                                                                              |
| --------------------- | --------------------------------------------------------------------------------------- |
| Subject + description | Body of the ticket                                                                      |
| Status                | `open` (amber) or `closed` (green)                                                      |
| Opened                | Business time zone                                                                      |
| **Close**             | Confirms; only on open rows. The platform operator then stops seeing it on Open tickets |

**Open a ticket:** Subject (max 120), Description (max 4000), **Open ticket**.

The platform operator sees open tickets on the next page; they cannot reply from this UI.

## Open tickets (platform operator)

Shown only when the logged-in email is in `PLATFORM_ADMIN_EMAILS`. Anyone else hitting
`/dashboard/support` is redirected to Overview. Bearer API keys cannot call this inbox; use a
dashboard session.

![Open tickets](images/11-open-tickets.png)

Every account's **open** tickets, newest first: account name, subject, description, `open` badge,
opened time in UTC. Customers close their own tickets. This is not a user directory, call archive,
or billing dashboard.

## Blocklist

Inbound callers on this list are rejected with SIP **603** before anyone rings (DID or extension).

![Blocklist](images/12-blocklist.png)

| Column      | What it is                   |
| ----------- | ---------------------------- |
| Number      | E.164                        |
| Added       | Business time zone           |
| **Unblock** | Confirms and removes the row |

**Block a caller:** E.164 such as `+15551239999`, **Block number**. Seed/e2e uses `+15559991111`
on the pizza account for the inbound-reject case.

## Users

People who can log in to **this** business. Emails are unique on the whole platform (one login
cannot be created twice).

| Column | What it is                          |
| ------ | ----------------------------------- |
| Name   | Display name                        |
| Email  | Login                               |
| Role   | **owner**, **admin**, or **member** |
| Added  | Business time zone                  |

### Add a user (owner/admin)

| Field        | Rules                                                                              |
| ------------ | ---------------------------------------------------------------------------------- |
| Name         | Required, max 80                                                                   |
| Email        | Required, unique. Already registered → “A user with this email already exists.”    |
| Password     | At least 10 characters. They type it; it is not shown again in a notice            |
| Role         | **Member** (default) or **Admin**. Owner cannot be assigned here                   |
| **Add user** | Creates the login. Toast: they can log in with that email and the password you set |

Members see the table and not the form. There is no remove-user control.

## Settings

![Settings](images/14-settings.png)

### Business

| Field         | Rules                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Business name | Required, max 80. Also what the sidebar dropdown shows                                                                                                                                 |
| Time zone     | Read-only IANA name chosen at signup (or when adding a business). Invoice timestamps and new Opening hours defaults use it. Existing hours **nodes** keep the zone stored on that node |
| **Save**      | Owner/admin. Writes the name only. Members see name and zone as text                                                                                                                   |

### Phone system (read-only)

SIP domain (`Mono`), your role badge. “The SIP domain cannot be changed because extension
passwords are tied to it.”

### Add-ons

Billed per 7-day period at catalog cents (shown on the form).

| Checkbox                  | While off / on                                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **International calling** | Off: a staff phone that dials a non-US number is refused with **SIP 403**. US NANP still goes out unless the account is past due. Canada and other `+1` countries count as international |
| **Call recording**        | On: answered calls are recorded (WAV). Play them on **Recordings**; they are not a Call log column                                                                                       |
| **Save add-ons**          | Writes both checkboxes                                                                                                                                                                   |

Members see on/off as text.

### Cards

Saved with a Stripe SetupIntent. The PAN never reaches this server. Local demo without Stripe:
“The payment gateway is not configured on this server. Local demo accounts skip cards.”

| Control        | What it does                                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| List           | `visa ···· 4242` (brand + last4), **Default** on the default card                                                                      |
| **Remove**     | Confirms                                                                                                                               |
| **Add a card** | Starts a SetupIntent, then the Stripe card field and **Save card**. A newly saved card is charged against overdue invoices immediately |

### Your businesses

Every membership for this login (`name · role`). **Add a business** creates another tenant for
the same user (name + time zone). After it succeeds, pick the new name in the sidebar dropdown.

## Corner notices

Green/red toasts appear at the bottom-right after Save, Buy, errors, and so on. They auto-dismiss
after about 4 seconds, keep at most three, and survive a page refresh via `sessionStorage` (key
`pbx-notices`). **Close** dismisses one immediately. Login/register field errors stay inline on
those forms, not here.

**SIP password** uses a separate **amber card** (not a toast): label, the password, “Copy it now.
It is not stored and cannot be shown again.”, **Copy**, **Close**. It is in memory only; a refresh
loses it. Create extension and Reset password both use this card.

## Features that are API-only

No dashboard buttons for these. OpenAPI: [http://localhost:3000/openapi.json](http://localhost:3000/openapi.json).

| Action                                                                        | Endpoint                      |
| ----------------------------------------------------------------------------- | ----------------------------- |
| Mint an API key by email/password (owner/admin only; rotates the `login` key) | `POST /api/v1/tokens`         |
| List / create / revoke API keys                                               | `/api/v1/api-keys`            |
| Platform open tickets (dashboard session whose email is a platform operator)  | `GET /api/v1/support/tickets` |

Send `Authorization: Bearer <key>` or `x-api-key`. Dashboard cookie sessions still need a matching
Origin on mutations.

## Suggested order for a new business

1. Register or log in.
2. Settings: confirm the time zone (it cannot change later); add a card if you will buy real numbers or keep invoices paid.
3. Extensions: create staff phones; copy each SIP password from the amber card.
4. Audio: upload greetings if you have WAV files.
5. Call flows: create, edit, **Save and publish**.
6. Phone numbers: search/buy or add a development number; attach the published flow.
7. Test phone: register `103` (or your extension) and dial the business number. Use the keypad for
   menu keys (`1`, `2`, `3`, `9` on Main number while the shop is open).
8. Call log / Recordings / Voicemail / Invoices as calls happen.
9. Users if someone else should log in. Tickets if something is broken; Blocklist for abusive callers.
