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

The SIP edge is a k3s `hostNetwork` DaemonSet (`sip-edge`) on two nodes, each running Kamailio and
Telephony's spool uploader. Both bind a virtual address that keepalived moves with VRRP; the
floating IP points at it, so only the node holding it receives SIP. keepalived moves the address
when Kamailio's health listener stops answering. The preferred node (`sipEdge.preferredNode`) takes
it back after a minute of health. The DaemonSet restarts one node at a time, so deploys and single-node
failures interrupt new calls and registrations for seconds. Calls in progress through the failed
node lose their media.
[The platform module](../../flake/nixos/platform/sip-edge.nix) sets placement, addresses, keepalived,
resource limits, Secret mounts, and host firewall ports.

- **Replication.** Kamailio nodes replicate registrations (`dmq_usrloc`) over DMQ on UDP 5090 from
  their node addresses. The headless Service `sip-edge-dmq` publishes every edge node, ready or not,
  so a starting node finds its peer and copies its registrations before it is ready. Either node can
  then ring the other's registered phones.

- **Dialog takeover.** Dialogs live in `kamailio.dialog` and `kamailio.dialog_vars`, so a node that
  takes over the virtual address can route in-dialog requests for calls the other set up and record
  those calls when they end. A node loads an unknown dialog by Call-ID on its first in-dialog
  request and never loads the whole table. `KAM_DIALOG_DB_MODE` 2 (the default) writes changed
  dialogs every 5 s, so a node that fails loses calls set up in that window; mode 1 writes during
  SIP processing, which added about 165 ms to each answer in production. Dialog ids are numbered
  apart by the low 16 bits of `KAM_NODE_IP`, and a timer clears expired answered dialogs a failed
  node left behind. Dialog DMQ replication is unused because it carries only profile data.

- **Authentication.** Kamailio's digest auth reads `telephony.kamailio_subscriber`, a view of
  enabled extensions that casts fields to `varchar` for the native module. Disabled extensions
  disappear from it. Contacts live in shared memory with `usrloc db_mode=2` and reach Kamailio's own
  schema from a 60-second timer, so registering and ringing a phone never wait on PostgreSQL. Both
  nodes write the replicated contacts, upserting on the contact's unique `ruid`. The table only
  matters when every edge node restarts at once: they reload it, losing at most one interval of
  changes, which phones replace when they re-register. Live TCP/TLS/WSS connections stay on the
  node that accepted them, and clients reconnect after a failover. A connection with no traffic for
  one registration interval closes, which frees connections a phone leaves behind when it
  reconnects from a new port. Each open TLS connection holds its state in Kamailio's shared memory,
  sized by `-m` in the [image](../../flake/images/kamailio/default.nix). REGISTER binds both From
  and To usernames; caller-supplied `X-PBX-*` headers are stripped.
- **Direct calls.** `telephony.kamailio_dial` resolves a dialed short number to an extension.
  Kamailio rings every registered contact at once, each branch with its own RTPEngine offer for its
  transport; the first to answer wins and the others are canceled.
- **Caller ID.** After authenticating a phone, Kamailio presents its business-local extension number
  in the SIP From URI. The UAC module maintains the original SIP identity on the caller's side of
  the dialog. Calls from FreeSWITCH and the DID provider retain their supplied caller identity.
- **Codecs.** RTPEngine transcodes, so a phone may support a single codec. Offers toward a phone or
  vendor add PCMU, PCMA, G.729, G.723.1 (6.3 kbit/s), and Opus as transcodable options; offers
  toward FreeSWITCH are limited to PCMU/PCMA and telephone-event, so FreeSWITCH loads no codec
  modules and in-band DTMF reaches its IVRs as RFC 4733 events. A G.711 codec the phone offers stays
  ahead of the added ones, so FreeSWITCH answers with it and that media passes through
  untranscoded. The flags are `FS_CODECS` and `PEER_CODECS` in
  [kamailio.cfg](../../flake/images/kamailio/kamailio.cfg). G.723.1 uses FFmpeg's
  encoder and G.729 uses bcg729. [A local patch](../../flake/packages/rtpengine/g723-format-params.patch)
  makes RTPEngine ignore G.723.1 format parameters, as it already does for the other codecs, so a
  phone answering `annexa=no` still matches the offered G.723.1; Annex A only toggles silence
  suppression. Opus encodes at complexity 1 instead of libopus's 10: its input is always 8 kHz
  audio from another codec, and the lower setting cuts RTPEngine's CPU per transcoded Opus stream by
  about a third.
- **Hold/resume.** In-dialog offers use RTPEngine's `static-codecs` flag to preserve the receiving
  endpoint's negotiated codecs and RTP payload numbers. Each endpoint can keep its own codec while
  RTPEngine transcodes between them. FreeSWITCH answers a hold itself and plays hold music to the
  other party. Stock FreeSWITCH sleeps 250 ms before answering each hold and resume, so that a
  resume never tries to stop music that has not started yet. [A local
  patch](../../flake/packages/freeswitch-custom/hold-without-sleep.patch) waits only while that
  music is still starting, so both are answered in tens of milliseconds.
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
  to the consultation dialog's other party, within the same business. The INVITE is addressed to
  that party's own contact, since phones sharing an address tell their calls apart by request URI.
- **Accounting.** Kamailio writes one `telephony.kamailio_cdrs` row per finished dialog (spooling
  lines it could not insert); Telephony imports them. FreeSWITCH posts its legs with
  `mod_json_cdr`. Telephony stores each `(source, source_leg_id)` receipt once and publishes the leg
  in the same transaction. Each leg FreeSWITCH places names the number it dials and, for an
  extension, the extension, so ring group and forwarding legs record whom they rang. Kamailio names
  the authenticated extension on every call it hands to FreeSWITCH, so a phone's feature calls
  record the calling extension too. An extension that answers is also named on the calling leg,
  so an incoming call records who took it. Each leg lists every extension it involves (calling,
  rung, answering), and call history searches by extension against that list. Kamailio records
  only the calling extension of a direct call; Telephony adds the callee by looking up the dialed
  number in its SIP directory on import. An unanswered caller's leg takes the outcome of its
  bridge rather than its own normal hangup.

## Feature calls

FreeSWITCH is its own Deployment on the host network, so edge restarts leave its calls alone. It
runs `sipEdge.freeswitchReplicas` instances, each on its own node from `sipEdge.freeswitchNodes`,
listening on that node's address, port 5080. Pod networking would not work: pod traffic to the virtual address is masqueraded to arbitrary ports, which breaks Kamailio's
per-dialog source checks. Kamailio's `dispatcher` lists every allowed node and probes each with
OPTIONS every 2 s. Each new feature call goes to the answering instance with the fewest calls
Kamailio has sent it (dispatcher algorithm 10, counted until BYE or failure); a call's in-dialog
requests follow its dialog to the instance that took it. The counts live in each edge node's
memory, so after an edge takeover they stay high on the old node until `ds_hash_expire`. Kamailio sends FreeSWITCH a call
only for an incoming DID call, `*98`, an external destination, forward-always, a business with the
recording add-on, or a busy, offline, or unanswered (20 s) extension on a direct call. Other
extension calls stay direct.

- **Failover.** An instance that sends no reply within 2 s, or refuses a call before its dialplan
  runs (503 while paused, at `max-sessions`, or overloaded), passes the call to the next active
  instance and leaves the rotation until a probe finds it answering again. FreeSWITCH also refuses
  probes while paused or full. If no instance takes the call, a diverted call gets its original
  busy or offline reply.
- **Rollouts.** A stopping instance runs `freeswitch-drain`
  ([drain.sh](../../flake/images/freeswitch/drain.sh)): it pauses new calls and waits up to 10
  minutes for its calls to end, then the remaining calls are dropped. A replacement starts first on a spare node when one exists. An attended
  transfer whose consultation call is on a draining instance fails, since the completing INVITE
  must reach that instance.
- **Capacity.** Each instance accepts up to `max-sessions` (1,500) channels, about 750 bridged
  calls ([switch.conf.xml](../../flake/images/freeswitch/conf/autoload_configs/switch.conf.xml)).

- **Trust.** Kamailio and FreeSWITCH exchange calls over Kamailio's unadvertised UDP 5070 listener
  on the virtual address; the host firewalls admit only each other. Kamailio adds trusted
  `X-PBX-Business`, `X-PBX-Reason`, and (for `*98`) `X-PBX-Caller` headers. It accepts business
  context from FreeSWITCH only on that listener, from an allowed node's address and port 5080, with an
  `X-PBX-Trunk` header matching a shared token (the `pbx-freeswitch` event socket password).
  FreeSWITCH skips digest auth only for the virtual address (its `kamailio` ACL).
- **Dialplan.** FreeSWITCH fetches each step from Telephony ([xml.ts](../../services/telephony/src/xml.ts)).
  Call state lives in channel variables, so any Telephony replica can answer. Extension legs return
  through Kamailio (the FreeSWITCH global `pbx_kamailio`). Unknown routes fall back to the static `public` context, which rejects them.
  FreeSWITCH rings each extension it dials for 20 s and handles busy, offline, and no-answer
  outcomes itself, marking its legs forwarded so Kamailio never diverts them. The call then keeps
  its channel and session through any forward, so the caller's record names the extension that
  finally took it.
  Each extension or voicemail hop appends its extension to `pbx_target_extension_ids` before
  dialing or answering. The call record lists every routed extension, so a forwarded or unanswered
  call is found under each of them, and names the last one when no phone answered.
- **Incoming DID calls.** The DID provider sends INVITEs from any address in `KAM_DID_IPS` without authentication,
  and Kamailio passes the dialed number as `+<E.164>`. Telephony resolves it from its projection of
  Provisioning's numbers, skipping released numbers and routes left by a previous owner, and
  answers with the number's route in the same response, so FreeSWITCH makes one dialplan request
  before ringing. A number with no route or owner is rejected. A caller on the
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
  accepts the course dialing forms and normalizes them to E.164 (dropping a trunk `0` dialed after
  the country code), picks the vendor by the longest prefix in the shared rate decks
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
- **Spool.** Messages, recordings, and undelivered CDRs are written to `/var/spool/pbx`, a host
  directory: `/var/lib/pbx-freeswitch/spool` on each node FreeSWITCH may run on and
  `/var/lib/pbx-sip-edge/spool` on each edge node for Kamailio's call records. One Telephony
  `--upload-spool` process per directory (a sidecar in `sip-edge`, the `freeswitch-spool`
  DaemonSet for FreeSWITCH, which also drains files left after FreeSWITCH moved) delivers them and
  deletes each file once accepted
  ([spool.ts](../../services/telephony/src/spool.ts)). Each route drains in its own loop, so a
  recordings backlog never delays voicemail or CDRs. No response, 404, 408, 429, and 5xx are
  retried for a day; other rejections move the file to `failed/<route>/`. File names carry the upload metadata and must
  fit in 255 bytes, so recordings omit their source leg and voicemail omits its session.
  FreeSWITCH writes audio only while media flows and sets the WAV length when it closes the file, so
  the uploader waits for that length, for up to a day, instead of judging by the file's age alone.

## Configuration

Kamailio routing and FreeSWITCH's static XML are baked into their Nix-built images
([flake/images/](../../flake/images/README.md)); deployment addresses, service URLs, and secrets
arrive at runtime. Replacing a container activates baked configuration.

Kamailio receives `SIP_REALM`, `PUBLIC_ORIGIN`, `KAM_SIP_IP` (the virtual address), `KAM_PUBLIC_IP`,
`KAM_DID_IPS`, `KAM_FREESWITCH_IPS`, and `KAM_RTPENGINE_IPS` (comma-separated; the last defaults to
`127.0.0.1`), `KAM_NODE_IP` (for health checks, DMQ, and dialog ids), `KAM_DMQ_NOTIFY`, an optional
`KAM_DIALOG_DB_MODE`, a
password-free `KAM_DATABASE_URL`, and PSTN vendor hosts. A single node without `KAM_NODE_IP` and
`KAM_DMQ_NOTIFY` uses `KAM_SIP_IP` and replicates to no one. Its `PGPASSWORD` comes from
`pbx-kamailio-database` and vendor credentials from `pbx-pstn`. TLS files are mounted at
`/secrets/tls/`. Keep debug and config dumps disabled because the directory contains HA1 values.
The image's `--migrate` command initializes Kamailio's tables from upstream SQL under an advisory
lock; Kamailio checks their versions at startup. Telephony's `--configure-kamailio` grants Kamailio
schema usage, SELECT on its two views, and INSERT on `kamailio_cdrs`. A missing view, grant, or
credential fails closed.

RTPEngine runs on every node in `sipEdge.mediaNodes`, as one `hostNetwork` DaemonSet per node
(`rtpengine-<node>`), because each node advertises its own floating IP. Transcoding needs most of a
node's CPU at peak, so one relay cannot carry every call. Kamailio sends RTPEngine's control
protocol to each node's address on port 2223, open only to the edge nodes and the virtual address,
and picks an instance by a hash of the Call-ID over the instances that answer. Both edge nodes
therefore pick the same instance for a call, and a failed instance is skipped for new calls. Each
instance has two interfaces: `pub` on the node's address, advertising its floating IP over the UDP
range in the platform module, and `priv` on the node's address for legs to FreeSWITCH. Kamailio
picks them with `direction=` flags in `route[MEDIA_POLICY]`. FreeSWITCH uses plain RTP toward
RTPEngine on 16384-19999, open only to the media nodes.

Streams that need no transcoding, about half of all packets under grader load, are forwarded in the
kernel by RTPEngine's `nft_rtpengine` module, which each media node loads at boot. Transcoded
streams run in userspace. RTPEngine installs its forwarding rule in its own `inet filter` nftables
table, apart from the `ip filter` table that iptables-nft manages for the NixOS firewall and
kube-proxy, so its container runs as root with only `NET_ADMIN`. Without the module it relays
everything in userspace; its log shows "Kernelizing media stream" for each stream the kernel takes.

The standby binds the virtual address before holding it (`net.ipv4.ip_nonlocal_bind`). FreeSWITCH
uses `Recreate`, which interrupts its calls. Kamailio loads its certificate at startup, so a
renewed certificate needs an edge restart.

## Verification

- [Kamailio VM suite](../../flake/tests/kamailio/default.nix): registration (multiple contacts,
  invalid credentials, identity mismatch, disable propagation, restricted grants, contacts retained
  across process replacement, contacts shared between two edge nodes over DMQ), a call in progress taken over by a second edge
  node after the first is killed, tenant-local calls, busy, cancel, hangup, unknown/offline/disabled
  destinations, spoofing, forged hangups, relay failure, two-way PCMU audio, a G.723.1-only
  caller reaching a PCMU-only callee, a G.723.1 `annexa=no` callee, and two-way audio with a TLS
  callee that answers SRTP with tag 1. It also checks presented extension caller IDs, PCMU audio after
  hold/resume with plain RTP and an SRTP callee, and Opus SDP codec/payload preservation across
  hold/resume with both callee transports. The Opus cases check signaling rather than decoded audio.
- [Feature-call VM suite](../../flake/tests/features/default.nix): real SIPp calls through Kamailio,
  FreeSWITCH, RTPEngine, Telephony, Calls/media, and Garage covering forwarding, ring groups, DID
  routing to an IVR, diversion, voicemail deposit and `*98`, CDR delivery, recording, transfers,
  vendor calls, and hold/resume timing and hold music through FreeSWITCH, with an unreachable FreeSWITCH node listed ahead of the live one.

## Remaining work

- Browser-to-desk-phone interworking is unverified, as are
  decoded audio and RFC 4733 DTMF for each ordered pair of PCMU, PCMA, G.729, G.723.1, and Opus,
  direct and through FreeSWITCH.
- Public SIP/RTP reachability through the cloud firewall and NAT needs live verification.
- Failover: a second active FreeSWITCH, drained before each restart so feature and outbound PSTN
  calls survive its deploys; and tests of node, database, and relay loss.
  Live TCP/TLS/WSS connections do not move between edge nodes.
- Calls relayed by a node whose RTPEngine restarts lose their media, because RTPEngine sessions
  live only in that process. Keeping them requires RTPEngine's Redis replication, plus a Redis or
  Valkey instance for it.
- Feature execution reads current configuration at each step; pinning a call to the configuration
  revision it started with is not implemented.
- Automatic certificate reload and capacity sizing from load tests, including transcoding CPU per
  call.

## References

- [Kamailio DMQ](https://www.kamailio.org/docs/modules/stable/modules/dmq.html) and
  [dmq_usrloc](https://www.kamailio.org/docs/modules/stable/modules/dmq_usrloc.html)
- [Kamailio dialog database storage](https://www.kamailio.org/docs/modules/stable/modules/dialog.html#dialog.p.db_mode)
- [Kamailio usrloc database modes](https://www.kamailio.org/docs/modules/stable/modules/usrloc.html#usrloc.p.db_mode)
- [Kamailio dispatcher](https://www.kamailio.org/docs/modules/stable/modules/dispatcher.html)
