# Virtual PBX Service

Build a hosted virtual PBX for small businesses. Customers sign up on your website, buy phone numbers, configure call handling, make and take calls from SIP desk phones and a WebRTC softphone, and pay by card. The course provides a DID provider, PSTN vendors, and a payment gateway; no real money moves.

## 1. Course services

URLs, keys, SIP addresses, credentials, and rate decks are on the Course Services tab.

**Bank.** Your group's bank account starts with an initial balance. Each customer charge through the gateway is deposited, minus 2.9% + $0.30. Charges to cards you enter yourself deposit nothing. A simulated customer's card declines charges above the price ceilings (§2). Each vendor (DID provider, US vendor, international vendor) keeps a prepaid balance that you top up from your bank on the Course Services tab. At zero, the DID provider refuses orders and stops delivering calls; a PSTN vendor rejects calls with `402 Payment Required`. Your VMs are billed by Clanode; pay it from your bank on the same tab, and the payment becomes credit for your group's cloud project.

**DID provider.** [DIDWW API v3](https://doc.didww.com/api3/2026-04-16/index.html): coverage, inventory (orders, DIDs, inbound trunks and trunk groups), balance, and CDR exports. It charges a setup fee per number, a renewal fee per number every 7 days, and a per-second fee on answered incoming toll-free calls. Incoming calls arrive as SIP INVITEs at the DID's inbound trunk.

**PSTN vendors.** SIP with digest authentication. **US vendor:** US numbers. **International vendor:** everything else, including non-US `+1` countries. Each publishes a per-minute rate deck by destination prefix and charges per second of answered time.

**Payment gateway.** [Stripe API](https://docs.stripe.com/api) clone (Customers, PaymentMethods, SetupIntents, PaymentIntents, idempotent requests; [test cards](https://docs.stripe.com/testing) behave as documented). Collect cards in the browser with [Stripe.js](https://docs.stripe.com/js) loaded from the gateway's URL; card numbers must never reach your servers. Save cards with a SetupIntent ([guide](https://docs.stripe.com/payments/save-and-reuse)).

**Real phones.** Members may register their own US phones on the Course Services tab. Calls from them to (201) 633-6004 or 633-6005 reach your `_sip._udp` SRV target, or the trunk of the group that bought that number (DID group type `National`). Calls you send through the US vendor to a registered phone ring it for real once it has called in once. Four shared lines; 5-minute call limit.

**Testing.** The customers' desk phones, softphones and PSTN callers are simulated by the course; they behave like real ones.

**Customers.** Once traffic is on (Course Services), simulated businesses (Eastern time) compare your prices, sign up, manage accounts through your API, and make and receive calls. They pay their bills and leave over failed calls, missing audio, API failures, or overcharges. Their traffic measures your throughput, latency, and outages.

## 2. Accounts and pricing

Signup: business name, time zone (fixed after signup; governs billing periods and business hours), admin email and password, and a card. Admins can add users.

Each account has a base plan (recurring fee, some extensions and US minutes included) and can buy:

- **Phone numbers**, local and toll-free: search the provider (country, region or city, area code), buy, route to your trunk. A released number works until its paid period ends; then release it at the provider.
- **Additional extensions.**
- **International calling.** Without it, calls outside the US (including other `+1` countries) are blocked.
- **Call recording** of the account's calls.

You set prices in USD. Show them before purchase, on invoices, and in your API: plan (with included extensions and US minutes), extension, number, add-on, per-minute rate by destination prefix, incoming toll-free per-minute charge, and, if you charge them, a one-time signup fee and your prepaid top-up (§5).

Customers do not buy above these ceilings per billing period: plan $11.50 per included extension; extension $11.50; local number $3.25; toll-free number $3.50; international calling or recording $4.60 each. Per minute: US beyond included minutes and incoming toll-free $0.06; other countries 6× the international vendor's rate (at least $0.06). Signup fee $20 (one time); prepaid top-up $25 per 10 extensions.

## 3. Call handling

- **Extensions.** Number unique in the account (e.g. `101`), name, SIP username and password (returned by your API), voicemail box, and forwarding (always, busy, no answer) to an extension or external number. Any number of phones register (SIP REGISTER, digest auth) at `<group>.cse356.compas.cs.stonybrook.edu`, found via SRV records ([RFC 3263](https://www.rfc-editor.org/rfc/rfc3263)) you publish on the Group tab: `_sip._udp` and `_sips._tcp`. TLS-registered phones use SRTP with SDES ([RFC 4568](https://www.rfc-editor.org/rfc/rfc4568)). A phone may support only one of PCMU, PCMA, G.729, G.723.1 (6.3 kbit/s), or Opus; calls between any two must work. A call rings all of an extension's devices, its softphone, and its listed external numbers at once; the first answer wins and the rest stop. Extensions dial each other by number.
- **IVR menus.** Greeting (customer-uploaded WAV, 16-bit PCM mono 8 kHz); digits route to an extension, ring group, menu, voicemail box, or external number; timeout, invalid-input action, repeat.
- **Ring groups.** Extensions rung all at once or in order (each for a set time); timeout and no-answer destination.
- **Business hours.** Weekly schedule in the account's time zone; open and closed destinations.
- **Number routing.** Each number routes to an extension, ring group, IVR menu, or business-hours schedule.
- **Voicemail.** Callers hear the greeting and leave a message. Play and delete messages on the web or by dialing `*98`, which uses Cisco Unity Connection's [standard conversation](https://www.cisco.com/en/US/docs/voice_ip_comm/connection/2x/user/guide/2xcucug230.html): main menu `1` new messages, `3` `1` saved messages; during playback `1` restart, `2` save, `3` delete, `##` next (unchanged); after playback `1` replay, `2` save, `3` delete, `#` next (unchanged). Changes show in both places.
- **Caller blocklist.** Listed callers are rejected.
- **Hold and transfer** (blind and attended) from desk phones and the softphone.
- **Outgoing calls.** Accept US numbers as 10 digits or `1` + 10 digits, and any number as E.164 (`+`) or with `011`. Route by destination; present one of the account's numbers as caller ID.

**Support tickets.** An account's users can open a support ticket (a subject and a description) through your API and website, list the account's tickets with their status (`open` or `closed`), and close one. Your website must show you, the provider, the open tickets of all accounts as they come in: customers open them when something fails for them, usually well before they leave, and close them when it works again.

## 4. Web interface and softphone

Everything is manageable on your website: signup, login, purchases, call handling, voicemail, recordings, call history, invoices, support tickets.

**Softphone.** WebRTC, any signaling. A logged-in user calls and answers as one of the account's extensions. It must be on the page shown after login. Required [`data-testid`](https://playwright.dev/docs/locators#locate-by-test-id)s:

- Login: `login-email`, `login-password`, `login-submit`.
- Softphone: `softphone-extension` (which extension), `softphone-number` (number to dial or transfer to), `softphone-call`, `softphone-answer`, `softphone-hangup`, `softphone-hold` (toggle), `softphone-transfer-blind`, `softphone-transfer-attended` (holds the call and calls the target), `softphone-transfer-complete`, `softphone-dtmf-0`…`9`, `softphone-dtmf-star`, `softphone-dtmf-hash`, and `softphone-incoming` (visible only while ringing).

**Search.** Call history by phone number (full or partial), time range, direction, extension, and outcome. Newest first, paged, includes just-ended calls, fast with millions of calls.

## 5. Call records and billing

**CDRs.** For every call: account, direction (incoming, outgoing, internal), calling and called numbers, DID and extensions, start, answer, and end times, billable duration, outcome (answered, busy, no answer, failed, blocked), vendor (outgoing), cost (what you pay), and charge (what you bill). Rate by longest matching prefix.

**Usage.** Every leg you place to an external number is charged to the account (dialed, forwarded, simultaneous ring, transferred). US calls use the plan's shared included minutes, then are charged per minute. Other destinations (including other `+1` countries) and incoming toll-free calls are always per minute. Everything else is free. Bill answered time in 30/6 increments. Invoices show included minutes used.

**Billing period.** Seven days from midnight (account time zone) on the signup weekday. Recurring items are paid in advance; items bought mid-period (including the plan at signup) are charged immediately, prorated linearly to period end, together with the signup fee if you charge one. Removed items work until their paid period ends and are not renewed. Within one hour after a period ends, invoice the new period's recurring charges plus the ended period's usage itemized by call, and charge the card; retry failures. Unpaid 24 hours after period end: past due, outgoing calls blocked. When a new card is added, charge overdue invoices immediately and unblock within one minute of payment. Customers see all invoices on the web.

**Prepaid usage (optional).** Instead of invoicing usage after the period, you may sell it in advance. You publish a top-up amount per 10 extensions; an account's top-up is that amount times its extensions divided by 10, rounded up (at least once). Charge it at signup and automatically whenever the account's credit balance drops below a threshold you choose (at most one top-up). Deduct usage from the balance as calls end; unused credit carries over. Never refuse or cut off calls for lack of credit while the card works. The API reports the balance; invoices show credit charged and usage deducted. Your prices say which model you use, and it applies to every account.

## 6. API

Your website must use an HTTP API, which our tools also use as your customers. Publish it as [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.0) at `/openapi.json`, with a description for every operation, parameter, and field; our tools find operations from these. Everything the web interface does must be possible through it (plus Stripe.js calls in the browser). Say in the description wherever a SetupIntent `client_secret` is returned for Stripe.js. The API must report whether an account is active or past due and serve voicemail and recordings as WAV (16-bit PCM mono, 8 kHz). Submit the API on the Course Services tab, and again whenever it changes; the result says whether our tools could adapt to it or what to fix.
