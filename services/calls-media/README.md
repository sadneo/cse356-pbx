# Calls/media

Owns call history, call recordings, voicemail, and greetings. Metadata lives in PostgreSQL (schema
`calls_media`); audio lives in Garage, an S3-compatible object store. The public API is served
under `/api/v1/calls`, `/api/v1/recordings`, `/api/v1/mailboxes`, `/api/v1/voicemail-messages`, and
`/api/v1/audio-assets`. Course requirements are in `doc/requirements/PROJECT.md` sections 3 and 5.

## Data flow

```
Call records
  FreeSWITCH mod_json_cdr ----------------> POST /internal/freeswitch/cdr  (Telephony)
    (undelivered: spool -> uploader) -----^
  Kamailio direct calls -> telephony.kamailio_cdrs -> Telephony importer
    (insert failed: spool -> uploader -> POST /internal/kamailio/cdr) -^
  Telephony: validate, dedupe, receipt + outbox in one transaction
    -> RabbitMQ pbx.events "call.leg.ended", routing key call.leg.ended.{chargeable,free}
         -> calls_media.legs   Calls/media: session upsert + leg insert, one transaction
         -> billing.legs       Billing (chargeable only): rates the leg, publishes "call.leg.rated"
              -> calls_media.ratings   Calls/media: stores the leg if missing, sets cost/charge

Mailboxes
  PBX "extension.upserted" -> calls_media.extensions -> one voicemail mailbox per extension

Audio
  FreeSWITCH record / voicemail -> spool on the SIP host -> Telephony's spool uploader
    -> POST /internal/recordings or /internal/voicemail-messages
    -> WAV check -> pending asset row -> Garage object -> domain row + asset ready
  Browser greeting upload -> POST /api/v1/audio-assets -> same asset path
```

- Telephony acknowledges a call record once its receipt and outbox row commit; delivery to
  Calls/media and Billing happens afterwards.
- Billing consumes `call.leg.ended` itself, so call accounting keeps working while Calls/media is
  down. Either `call.leg.ended` or `call.leg.rated` may arrive first; both store the leg.
- `mayCharge` (`packages/contracts`) picks the routing key: answered external legs and the caller's
  leg of an answered incoming DID call are chargeable. Billing never sees a free leg, so Calls/media
  stores it with zero cost and charge.
- How FreeSWITCH reaches voicemail and stored audio is described in the
  [telephony design](../../doc/telephony/DESIGN.md). The spool and uploader are in `services/telephony/src/spool.ts`.

## Data model

Exact columns, constraints, and indexes are in `src/schema.ts`.

- **Sessions and legs.** A leg is one producer call leg. A session groups the legs of one logical
  call and keeps the earliest start and latest end across them. Sessions are keyed by
  `(business_id, id)`, so two businesses that reuse a correlation ID stay separate. One call with
  forwarding or simultaneous ringing has several legs; charges belong to legs, and A-legs and
  B-legs must never be summed into one call charge.
- **Assets.** Every stored audio file is an `audio_assets` row (`greeting`, `recording`, or
  `voicemail`) with object key `<business_id>/<asset_id>.wav`, or
  `<business_id>/<asset_id>.<uuid>.opus` once a recording is re-encoded. Domain tables reference assets through
  `(business_id, asset_id)` foreign keys, so an asset can only be attached within its business.
- **Recordings and voicemail messages** reference session IDs as plain values, so audio can arrive
  before its call record. Deleting either clears the asset and keeps the row as a tombstone
  (`deleted_at`), so a retried producer upload cannot recreate it.
- **Mailboxes** are a projection of PBX extensions: assigned user, enabled flag, optional
  greeting, and the last applied revision.
- **Voicemail folder and heard state are independent.** A message is in `new` or `saved`, and
  separately heard or unheard, because the `*98` phone menu changes them separately. Playing a
  message leaves `heard` unchanged; `PATCH` sets it, and saving from the phone menu sets it too.

## Guarantees

These hold across the service; changes must preserve them.

- **Events are applied once.** Delivery is at least once. Calls/media deduplicates by inbox event
  ID and by the unique `(source, source_leg_id)` on legs.
- **Ratings are written once.** A rating fills a leg only while its charge is null, so a replayed
  rating cannot overwrite it.
- **Money is exact.** `costCents` and `chargeCents` are PostgreSQL `numeric` and leave the API as
  decimal strings. Null means not yet rated. Never convert them with `Number()`.
- **Billable seconds** in call history come from the same `billableSeconds` function Billing uses
  (`packages/contracts/src/index.ts`), so they match what Billing charges.
- **Stale mailbox events are ignored.** An extension snapshot applies only when its revision is
  newer than the stored one.
- **Producer uploads are idempotent.** Recordings and voicemail carry a producer ID. A retry with
  the same metadata and bytes returns the original ID with 200; a retry with different metadata or
  bytes returns 409.
- **Other businesses' resources return 404**, so their IDs reveal nothing.

## Access

The contract, with every route and its input and output, is `callsApi` in
`packages/contracts/src/api.ts`.

- Every public route requires a paid session (`paidActor`: a valid session plus Billing's
  paid-access check), so the public API depends on Identity and Billing being up. Each service
  reuses a valid session or a paid status for 10 seconds, so a logout or lapse reaches it within
  that time; a new login or first payment takes effect at once.
- Call history and greetings: any member. Deleting a greeting: its uploader or an admin; a greeting
  assigned to a mailbox cannot be deleted (409).
- Voicemail: the mailbox's assigned user or an admin. Other members get 404.
- Recordings: admins only (403 for other members). Session detail lists recordings for admins and
  an empty list for everyone else.
- Internal routes (`/internal/...`) take the business ID as a query parameter and require the
  internal token, as `Bearer <INTERNAL_TOKEN>` or FreeSWITCH's `Basic freeswitch:<INTERNAL_TOKEN>`.
  Telephony uses them to deposit audio and to run the `*98` conversation.
- Uploads must send `Content-Type: audio/wav`. The type forces a CORS preflight, which stands in
  for the JSON-only CSRF check other mutations use.
- New public route prefixes must be published in both Traefik
  (`flake/nixos/platform/services.nix`) and the Vite dev proxy (`apps/web/vite.config.ts`).

## Audio storage

- **Format.** Uploads must be 16-bit PCM, mono, 8 kHz WAV (`src/wav.ts`). The server validates the
  RIFF header; the browser converts its recordings before upload.
- **Opus at rest.** A background worker (`src/transcode.ts`) re-encodes ready call recordings,
  newest first, to 24 kbit/s Ogg Opus with opus-tools, about 15% of the WAV size. Playback decodes
  them back to a canonical 44-byte-header WAV of the original length (`src/opus.ts`). Each attempt
  names the object it is writing in `transcode_key`, so a stopped attempt's object is removed and
  the recording retried after an hour. Greetings and voicemail stay WAV because FreeSWITCH fetches
  them directly. The worker runs only when `OPUS_TOOLS_BIN` is set, which the Nix image does.
- **Write path.** A `pending` asset row is inserted, the object is uploaded, and the asset turns
  `ready` in the same transaction that writes the domain row. Upload bodies are buffered in memory
  up to a per-route size limit (set in `src/main.ts`).
- **Delete path and sweep.** Deletes mark the asset `deleted`. A background sweep (`src/assets.ts`)
  removes objects for deleted assets and for pending assets whose upload never finished, but only
  once no recording, mailbox, or message references them. It then deletes the asset row.
- **Recording retention.** The same background loop deletes call recordings 7 days after they
  start, through the delete path above, so they leave the API at once and their objects follow on
  later sweeps. Voicemail and greetings are kept until a user deletes them. Retention runs in the
  service rather than as a Garage lifecycle rule because every asset shares one key layout and
  expiring objects directly would leave rows pointing at missing audio.
- **Playback** streams through authenticated routes with `cache-control: private, no-store`. The
  bucket is private. Storage reads time out only while waiting for Garage to respond; the body then
  streams until it ends or the client disconnects, since a long recording can take minutes to
  reach a slow client.
- **Missing configuration.** The `S3_*` variables are read on first use (`src/storage.ts`). If any
  is missing, audio routes return 503 while startup, readiness, and call history keep working.
- **Garage bootstrap.** `node main.mjs --configure-storage` configures Garage through its admin API
  (`src/configure-storage.ts`) and exits: on a fresh cluster it applies the layout, then imports
  the key, creates the bucket, and grants read/write. It refuses to change an existing, different
  layout; that needs an operator. Compose runs single-node Garage with a default bucket and needs no
  bootstrap. On k3s, `flake/nixos/platform/garage.nix` runs one Garage node per server and a Job
  that runs the bootstrap.

## Design decisions

1. **Accounting and audio are separate pipelines.** Legs arrive as events; audio arrives as
   uploads. A call can be recorded in history and billed without any audio, and either can arrive
   first.
2. **Calls/media owns voicemail state.** FreeSWITCH runs the caller and `*98` conversations, and
   Telephony calls the internal routes to list, play, save, and delete. Keeping one store means
   the phone and the website always show the same messages.
3. **Billing consumes call records directly** instead of through Calls/media, so Calls/media
   downtime cannot block billing.
4. **Deletes are permanent.** Deleting a recording or voicemail discards its audio; only a
   tombstone row remains, for upload deduplication.
5. **Object storage is private.** All playback goes through authenticated routes, which keeps
   access checks in one place.
6. **The paid recording add-on is enforced at call time.** Telephony decides whether to record
   from Billing's add-on flag; the upload route stores whatever recordings arrive.
7. **Clients upload the required WAV format.** Validating instead of converting on upload keeps
   the write path small and its memory use predictable.
8. **Recordings are stored as Opus and served as WAV.** The API contract is WAV, but a week of
   recordings as WAV outgrows the Garage disks. Decoding on download trades a little CPU per
   playback for about a sixth of the storage.

## Limitations

- **Time filters use a different column than paging.** `GET /calls` filters `from`/`to` on
  `started_at`, while paging and the main index use `ended_at`. Results are correct, but narrow
  time ranges may be slow at millions of rows. Measure before changing it.
- **Answered seconds are only partly checked** against the leg's timestamps.
- **Voicemail deposits need the mailbox projection.** A deposit for an extension whose
  `extension.upserted` event has not arrived returns 404, and a disabled mailbox returns 409. The
  spool uploader retries 404s for a day.
- **No per-business storage quota** exists, and voicemail has no retention limit.
- **Re-encoded recordings are lossy.** A downloaded recording has the original length and format
  but not the original samples. Without opus-tools (Compose by default), recordings stay WAV, and
  serving an already re-encoded one returns 503.
- **Garage replication is not a backup.** There is no backup and restore procedure for audio.
