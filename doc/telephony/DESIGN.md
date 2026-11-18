# Telephony design

## Roles

- **Kamailio:** SIP authentication, registration, tenant-scoped destination lookup, direct internal
  calls, transfers, PSTN vendor routing, and accounting for the calls it carries.
- **FreeSWITCH:** feature calls: prompts, DTMF, bridging, recording, voicemail, and the bridge for
  outbound PSTN calls, plus accounting for its own legs. Device and carrier signaling still passes
  through Kamailio.
- **RTPEngine:** media anchoring and WebRTC/RTP interworking.
- **Telephony** (`services/telephony`): consumer-owned projections of PBX, Provisioning, and Billing
  data; FreeSWITCH XML rendering; call authorization; and the accounting adapters that turn call
  records into durable `call.leg.ended` events. PBX owns customer configuration, Calls/media owns
  history and audio, and Billing owns financial policy and rating.

All businesses share one SIP realm with globally unique SIP usernames. The business comes from the
authenticated directory entry, and short numbers resolve inside it. Same-business calls go directly
through Kamailio without FreeSWITCH, as required by the
[specification addenda](../requirements/AGENTS.md).

## SIP edge

The SIP edge is one k3s `hostNetwork` pod pinned to `cluster-1`, the floating-IP owner, holding
Kamailio, RTPEngine, FreeSWITCH, and Telephony's spool uploader. Its headless Service is
`kamailio-1.pbx.svc.cluster.local`; pod DNS uses `ClusterFirstWithHostNet`. Recovery depends on
restoring that host: there is no public-IP failover or redundant call processing.
[The platform module](../../flake/nixos/platform/sip-edge.nix) sets placement, addresses, resource
limits, Secret mounts, and host firewall ports.

- **Authentication.** Kamailio's digest auth reads `telephony.kamailio_subscriber`, a view of
  enabled extensions that casts fields to `varchar` for the native module. Disabled extensions
  disappear from it. Contacts live in shared memory with `usrloc db_mode=2` and reach Kamailio's own
  schema from a 10-second timer, so registering and ringing a phone never wait on PostgreSQL. A
  restart reloads them from the table, losing at most one interval of changes, which phones replace
  when they re-register; live TCP/TLS/WSS connections do not survive, and clients reconnect. Only
  one Kamailio may serve the location table, which the single SIP edge pod guarantees. REGISTER
  binds both From and To usernames; caller-supplied `X-PBX-*` headers are stripped.
- **Direct calls.** `telephony.kamailio_dial` resolves a dialed short number to an extension.
  Kamailio rings every registered contact at once, each branch with its own RTPEngine offer for its
  transport; the first to answer wins and the others are canceled.
- **Caller ID.** After authenticating a phone, Kamailio presents its business-local extension number
  in the SIP From URI. The UAC module maintains the original SIP identity on the caller's side of
  the dialog. Calls from FreeSWITCH and the DID provider retain their supplied caller identity.
- **Codecs.** RTPEngine transcodes, so a phone may support a single codec. Offers toward a phone or
  vendor add PCMU, PCMA, G.729, G.723.1 (6.3 kbit/s), and Opus as transcodable options; offers
  toward FreeSWITCH are limited to PCMU/PCMA and telephone-event, so FreeSWITCH loads no codec
  modules and in-band DTMF reaches its IVRs as RFC 4733 events. The flags are `FS_CODECS` and
  `PEER_CODECS` in [kamailio.cfg](../../flake/images/kamailio/kamailio.cfg). G.723.1 uses FFmpeg's
  encoder and G.729 uses bcg729. [A local patch](../../flake/packages/rtpengine/g723-format-params.patch)
  makes RTPEngine ignore G.723.1 format parameters, as it already does for the other codecs, so a
  phone answering `annexa=no` still matches the offered G.723.1; Annex A only toggles silence
  suppression.
- **Hold/resume.** In-dialog offers use RTPEngine's `static-codecs` flag to preserve the receiving
  endpoint's negotiated codecs and RTP payload numbers. Each endpoint can keep its own codec while
  RTPEngine transcodes between them.
- **TLS phone media.** Phones on TLS get SDES-SRTP limited to `AES_CM_128_HMAC_SHA1_80`, the suite
  RFC 4568 requires of every endpoint. Some desk phones answer with crypto tag 1 whatever tag their
  chosen suite had, and RTPEngine rejects an answer whose tag mismatches the offer, leaving the call
  without audio; with one suite offered, its tag is 1.
- **Retransmissions.** Kamailio asks Telephony how to route an external call before relaying it, and
  FreeSWITCH retransmits its INVITE after 500 ms. Kamailio 6.1.5 released a transaction that had
  not been relayed yet when a retransmission's processing ended, so a slow routing answer lost the
  call. [Two upstream fixes](../../flake/packages/kamailio/package.nix), applied as patches until a
  6.1 release includes them, keep the transaction.
- **Transfers.** Kamailio relays REFER and NOTIFY inside dialogs and routes an INVITE with Replaces
  to the consultation dialog's other party, within the same business.
- **Accounting.** Kamailio writes one `telephony.kamailio_cdrs` row per finished dialog (spooling
  lines it could not insert); Telephony imports them. FreeSWITCH posts its legs with
  `mod_json_cdr`. Telephony stores each `(source, source_leg_id)` receipt once and publishes the leg
  in the same transaction. Each leg FreeSWITCH places names the number it dials and, for an
  extension, the extension, so ring group and forwarding legs record whom they rang. Kamailio names
  the authenticated extension on every call it hands to FreeSWITCH, so a phone's feature calls
  record the calling extension too. An unanswered caller's leg takes the outcome of its bridge
  rather than its own normal hangup.

## Feature calls

FreeSWITCH listens on `127.0.0.1:5080` in the sip-edge pod. Kamailio sends it a call only for an
incoming DID call, `*98`, an external destination, forward-always, a business with the recording
add-on, or a busy, offline, or unanswered (20 s) extension. Other extension calls stay direct. If
FreeSWITCH does not answer within 2 s, a diverted call gets its original busy or offline reply.

- **Trust.** Kamailio adds trusted `X-PBX-Business`, `X-PBX-Reason`, and (for `*98`)
  `X-PBX-Caller` headers. It trusts requests from FreeSWITCH only on its loopback listener;
  FreeSWITCH skips digest auth only for loopback.
- **Dialplan.** FreeSWITCH fetches each step from Telephony ([xml.ts](../../services/telephony/src/xml.ts)).
  Call state lives in channel variables, so any Telephony replica can answer. Extension legs return
  through Kamailio. Unknown routes fall back to the static `public` context, which rejects them.
- **Incoming DID calls.** The DID provider sends INVITEs from `KAM_DID_IP` without authentication,
  and Kamailio passes the dialed number as `+<E.164>`. Telephony resolves it from its projection of
  Provisioning's numbers, skipping released numbers and routes left by a previous owner, and
  transfers to the number's route. A number with no route or owner is rejected. A caller on the
  business's blocklist is rejected and recorded as `blocked`; caller IDs are normalized to E.164
  with libphonenumber-js.
- **Destinations** are extension numbers, voicemail boxes (`vm:<number>`), feature ids, or external
  E.164 numbers. Deleting an extension or feature clears whatever routed to it. Forwarded and ring
  group legs never forward again; a diverted call with no forward target, or at the end of a
  forwarding chain, reaches the extension's voicemail. Transfer chains stop after 20 hops.
- **Business hours** route by the call's time on the business's local clock, using the time zone
  in Billing's account snapshot.
- **Outbound PSTN.** An extension's external call goes to FreeSWITCH, which bridges it back through
  Kamailio. Before every PSTN leg, Kamailio asks Telephony (`/internal/calls/outbound`), which
  accepts the course dialing forms, picks the vendor by the longest prefix in the shared rate decks
  (`packages/contracts/src/rates`), applies the past-due and international add-on checks, and
  presents the business's lowest live number as caller ID. Kamailio answers the vendor's digest
  challenge. A refused leg is recorded as `blocked`.
- **Stored audio.** FreeSWITCH plays greetings and messages from signed Telephony URLs that proxy
  Calls/media ([media.ts](../../services/telephony/src/media.ts)). Its `http://` reader can send
  credentials only in the URL, which FreeSWITCH logs, so each signature grants one file.
- **Voicemail.** `*98` runs the Unity conversation through `mod_httapi`. Each step posts to
  Telephony, which keeps conversation state in httapi params and calls Calls/media's idempotent
  voicemail routes ([voicemail.ts](../../services/telephony/src/voicemail.ts)). Calls/media owns
  message state, so the phone and the website always agree.
- **Recording.** A recording business's calls pass through FreeSWITCH, which bridges back to the
  extension and records the whole call; busy and no-answer outcomes divert like Kamailio's.
- **Spool.** Messages, recordings, and undelivered CDRs are written to `/var/spool/pbx` on the SIP
  host. Telephony's `--upload-spool` sidecar delivers them and deletes each file once accepted
  ([spool.ts](../../services/telephony/src/spool.ts)). File names carry the upload metadata and must
  fit in 255 bytes, so recordings omit their source leg and voicemail omits its session.
  FreeSWITCH writes audio only while media flows and sets the WAV length when it closes the file, so
  the uploader waits for that length, for up to a day, instead of judging by the file's age alone.

## Configuration

Kamailio routing and FreeSWITCH's static XML are baked into their Nix-built images
([flake/images/](../../flake/images/README.md)); deployment addresses, service URLs, and secrets
arrive at runtime. Replacing a container activates baked configuration.

Kamailio receives `SIP_REALM`, `PUBLIC_ORIGIN`, `KAM_SIP_IP`, `KAM_PUBLIC_IP`, `KAM_DID_IP`, a
password-free `KAM_DATABASE_URL`, and PSTN vendor hosts. Its `PGPASSWORD` comes from
`pbx-kamailio-database` and vendor credentials from `pbx-pstn`. TLS files are mounted at
`/secrets/tls/`. Keep debug and config dumps disabled because the directory contains HA1 values.
The image's `--migrate` command initializes Kamailio's tables from upstream SQL under an advisory
lock; Kamailio checks their versions at startup. Telephony's `--configure-kamailio` grants Kamailio
schema usage, SELECT on its two views, and INSERT on `kamailio_cdrs`. A missing view, grant, or
credential fails closed.

RTPEngine shares Kamailio's network namespace. Its control listeners bind to loopback; media binds
to the private address and advertises the public one, over the UDP range in the platform module.
Forwarding and transcoding run in userspace. FreeSWITCH uses plain RTP toward RTPEngine on loopback.

The `Recreate` rollout releases fixed host ports before starting a replacement and interrupts SIP
connections. Kamailio loads its certificate at startup, so a renewed certificate needs a restart.

## Verification

- [Kamailio VM suite](../../flake/tests/kamailio/default.nix): registration (multiple contacts,
  invalid credentials, identity mismatch, disable propagation, restricted grants, contacts retained
  across process replacement), tenant-local calls, busy, cancel, hangup, unknown/offline/disabled
  destinations, spoofing, forged hangups, relay failure, two-way PCMU audio, a G.723.1-only
  caller reaching a PCMU-only callee, a G.723.1 `annexa=no` callee, and two-way audio with a TLS
  callee that answers SRTP with tag 1. It also checks presented extension caller IDs, PCMU audio after
  hold/resume with plain RTP and an SRTP callee, and Opus SDP codec/payload preservation across
  hold/resume with both callee transports. The Opus cases check signaling rather than decoded audio.
- [Feature-call VM suite](../../flake/tests/features/default.nix): real SIPp calls through Kamailio,
  FreeSWITCH, RTPEngine, Telephony, Calls/media, and Garage covering forwarding, ring groups, DID
  routing to an IVR, diversion, voicemail deposit and `*98`, CDR delivery, recording, transfers, and
  vendor calls.
- `pnpm test:cluster`: SIP.js clients over trusted WSS with two-way decoded audio, hold/resume,
  hangup, blind and attended transfers, relay cleanup, and persistence across a VM restart.

## Remaining work

- Browser-to-desk-phone interworking is unverified, as are
  decoded audio and RFC 4733 DTMF for each ordered pair of PCMU, PCMA, G.729, G.723.1, and Opus,
  direct and through FreeSWITCH.
- Public SIP/RTP reachability through the cloud firewall and NAT needs live verification.
- Failover: public entry-point failover, multiple Kamailio and FreeSWITCH instances with dispatcher
  health checks and dialog affinity, call-aware draining, and tests of node, database, and relay
  loss. Shared database contacts do not move live TCP/TLS/WSS connections.
- Feature execution reads current configuration at each step; pinning a call to the configuration
  revision it started with is not implemented.
- Automatic certificate reload, RTPEngine kernel forwarding, and capacity sizing from load tests, including
  transcoding CPU per call.

## References

- [Kamailio usrloc database modes](https://www.kamailio.org/docs/modules/stable/modules/usrloc.html#usrloc.p.db_mode)
- [Kamailio dispatcher](https://www.kamailio.org/docs/modules/stable/modules/dispatcher.html)
