# Calls/media handoff

Last updated: 2026-11-12.

This covers the Calls/media service (`services/calls-media/`) and the parts of Telephony
(`services/telephony/`) that feed it. Read the root `HANDOFF.md` first for workspace conventions,
messaging, migrations, and deployment. Read `doc/requirements/PROJECT.md` sections 3 and 5 for the
course requirements this service must meet. Paths are relative to the repository root.

## 1. Summary

Calls/media owns call history, recordings, voicemail, and audio assets. Today only call history
exists. It works end to end with simulated CDRs. No real telephone system produces data for it
yet, and there is no audio storage of any kind.

| Area                              | State                                                          |
| --------------------------------- | -------------------------------------------------------------- |
| Call sessions/legs persistence    | Implemented, integration-tested with simulated CDRs            |
| Call history search API           | Implemented (`GET /api/v1/calls`), returns legs, not sessions  |
| Session detail API                | Missing                                                        |
| Rated cost/charge on history rows | Columns exist, always null; nothing writes them                |
| Audio assets / object storage     | Missing (no Garage, no S3 client, no tables)                   |
| Call recordings                   | Missing                                                        |
| Voicemail (web and `*98`)         | Missing                                                        |
| Real CDR producers                | Missing (no Kamailio; FreeSWITCH config targets a removed API) |

## 2. Code map

| Path                                                  | Contents                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| `services/calls-media/src/main.ts`                    | Startup, `call.leg.ended` consumer, `calls.list` handler         |
| `services/calls-media/src/schema.ts`                  | Drizzle schema for `calls_media`                                 |
| `services/calls-media/drizzle/`                       | Checked-in migrations; never regenerate applied history          |
| `packages/contracts/src/api.ts`                       | `callLegSchema`, `callVendor`, `callsApi` (public contract)      |
| `packages/contracts/src/index.ts`                     | Event envelope and `CallLegEnded` payload type                   |
| `packages/runtime/src/messaging.ts`                   | `consume`, `startOutbox`, inbox/outbox table factory             |
| `services/telephony/src/main.ts`                      | Directory XML and CDR HTTP adapters                              |
| `services/telephony/src/cdr.ts`                       | FreeSWITCH CDR normalization (the `pbx_*` variable contract)     |
| `services/telephony/test/cdr.test.ts`                 | Unit tests for CDR validation and directory XML                  |
| `test/integration.test.ts`                            | Accounting pipeline test (search for `/internal/freeswitch/cdr`) |
| `apps/web/src/client/routes/_authenticated.calls.tsx` | Call history page                                                |
| `flake/nixos/roles/telephony/freeswitch/`             | FreeSWITCH config for the old backend; not wired to this one     |

`main.ts` holds startup and handlers together, the same as the other services. Split it only when
a new feature makes that simpler.

## 3. Data flow today

```
FreeSWITCH (not connected)
  -> POST /internal/freeswitch/cdr      Telephony: validate, dedupe, receipt + outbox in one tx
  -> RabbitMQ pbx.events "call.leg.ended"
       -> calls_media.legs   Calls/media: inbox + session upsert + leg insert in one tx
       -> billing.legs       Billing: stores billable legs in billing.usage_legs
```

- Telephony returns HTTP 202 once the receipt and outbox row are committed. It does not wait for
  delivery to Calls/media or Billing.
- Delivery is at least once. Calls/media deduplicates by inbox event ID and by the unique
  `(source, source_leg_id)` pair on `call_legs`.
- Calls/media does not run an outbox publisher. Its `outbox` table exists from the shared factory
  and is unused.

## 4. Schema (`calls_media`)

See `services/calls-media/src/schema.ts` for exact columns.

- `call_sessions`: one row per correlation ID (`sessionId` from the event). It holds the business
  ID and the earliest start / latest end seen across its legs, updated with `LEAST`/`GREATEST`.
- `call_legs`: one row per producer leg. It references `call_sessions` locally. Business,
  extension, and DID are references to other services (no foreign keys).
  - `cost_cents` and `charge_cents` are `numeric` and come out of the API as exact decimal strings.
    Never convert them with `Number()`. Null means unrated, not free.
  - Indexes: `(business_id, ended_at desc, id desc)` for newest-first pages, `session_id`, and
    trigram GIN indexes on `caller`/`callee` for substring search. `pg_trgm` is installed by
    `dev/bootstrap.sql` and the platform bootstrap.
- `inbox`, `outbox`: messaging tables owned by this schema.

## 5. Public API

`GET /api/v1/calls` (contract `callsApi.calls.list`):

- Auth: `paidActor`. The caller needs a valid session, and their business must pass Billing's
  paid-access check. So call history depends on both Identity and Billing being up.
- Filters: `q` (literal substring of caller or callee, with `%`, `_`, `\` escaped), `direction`,
  `outcome`, `extensionId`, `from`/`to` (inclusive bounds on `started_at`).
- Paging: keyset on `(ended_at, id)` descending. Default page size 50, max 100. The cursor is
  opaque (base64url JSON) and is validated before use.
- It returns legs, not sessions. One logical call with forwarding or simultaneous ringing shows up
  as several rows. Never sum A-legs and B-legs into one charge.

The route is published through Traefik (`flake/nixos/roles/platform/services.nix`) and the Vite
dev proxy (`apps/web/vite.config.ts`). A new public route prefix must be added in both places.

## 6. Upstream: Telephony state

### 6.1 Implemented

- `POST /internal/freeswitch/cdr` accepts JSON, or a form body with a `cdr` field holding JSON.
  This matches the shapes `mod_json_cdr` sends. It needs the `INTERNAL_TOKEN` Bearer header.
- `parseFreeSwitchCdr` requires these values on the channel (exact rules in `src/cdr.ts`):
  - `variables.uuid` (UUID): becomes `sourceLegId`.
  - `pbx_business_id` (UUID) and `pbx_direction` (`incoming` | `outgoing` | `internal`).
  - `start_epoch` (or `created_epoch`) and `end_epoch`, with optional `answer_epoch`. Their order
    is validated.
  - `billsec`: a non-negative integer.
  - `pbx_external` is the literal `"true"` for placed external legs. Those also need `pbx_vendor`
    set to `us` or `intl`.
  - Optional: `pbx_session_id` (falls back to the channel UUID), `pbx_caller`, `pbx_callee`,
    `pbx_extension_id`, `pbx_did`, `pbx_outcome=blocked`.
- Outcome comes from `answer_epoch` and `hangup_cause` (see `src/cdr.ts`).
- Directory XML puts `pbx_business_id` and `pbx_extension_id` on registered users. Those are
  channel variables only for calls that pass through FreeSWITCH.

### 6.2 Missing

- **No Kamailio, RTPEngine, or new-path FreeSWITCH deployment.** No real REGISTER, call, or RTP
  has gone through this stack.
- **The FreeSWITCH config does not match this API.** `flake/nixos/roles/telephony/freeswitch/`
  loads `mod_cdr_csv`, not `mod_json_cdr`. Its `xml_curl` points at
  `http://127.0.0.1:8080/fs/xml`, the removed Rust backend, without the Bearer token. Nothing
  sets `pbx_session_id`, `pbx_direction`, `pbx_external`, or `pbx_vendor` on bridged legs.
- **No Kamailio accounting.** Same-business extension calls are meant to go through Kamailio
  directly, without FreeSWITCH, so they would produce no CDR at all. The contract already allows
  `source: "kamailio"`, but nothing produces it.
- **Auth mismatch.** `mod_json_cdr` and `mod_xml_curl` authenticate with libcurl schemes such as
  Basic. The adapters require Bearer. Fix this with a supported mechanism (a header option if the
  module offers one, Basic accepted on the internal route, or mTLS). Do not remove auth.

## 7. Known issues in the existing code

- **Cross-tenant session collision.** If a leg arrives with a `sessionId` that already belongs to
  another business, the session upsert's `WHERE` skips the update, but the leg is still inserted
  under that session. History stays tenant-scoped, because it filters on the leg's
  `business_id`, but the session row now mixes tenants. Decide whether to reject/quarantine such
  legs, or key sessions by `(business_id, id)`. This only matters once producers exist, and the
  real fix is making sure session IDs come from trusted producers.
- **Rating is never written back.** Billing stores usage legs but publishes no rated-leg event,
  and nothing updates `cost_cents`/`charge_cents`. Wiring this needs a Billing event and a
  consumer here.
- **The time filter and the index use different columns.** `from`/`to` filter on `started_at`,
  while pagination and the main index use `ended_at`. This is correct, but it may be slow for
  narrow time ranges at millions of rows. Measure before changing anything.
- **Answered seconds are only partly checked against timestamps** (for example, `billsec` is not
  compared with `end - answer`).

## 8. Requirements still to meet

From `doc/requirements/PROJECT.md`:

- History includes just-ended calls and stays fast with millions of rows.
- Voicemail: callers hear a greeting and leave a message. Messages can be played and deleted on
  the web and via `*98` (Cisco Unity conversation, keys listed in section 3 of the spec). Changes
  must show up in both places.
- Call recording is a paid add-on. Recordings must be manageable on the website.
- The API serves voicemail and recordings as WAV: 16-bit PCM, mono, 8 kHz.
- IVR greetings are customer-uploaded WAVs in the same format. PBX configuration owns the IVR.
  Calls/media is expected to own the audio asset.
- Everything on the web must be possible through the public OpenAPI, with descriptions on every
  operation, parameter, and field.

## 9. Agreed design for the missing parts

These decisions are agreed. The reason for each follows it.

1. **Accounting and audio are separate pipelines.** Legs/sessions live in PostgreSQL and arrive
   as events. Audio bytes live in S3-compatible object storage (Garage), and their metadata lives
   in PostgreSQL. A call can be completed and billed without any audio.
2. **Either pipeline can arrive first.** A recording can be stored before its CDR and vice versa.
   Recording and voicemail rows store the session/leg IDs as plain values. Do not use foreign keys
   to `call_legs`, and do not require the leg to exist.
3. **One shared asset layer with separate domain tables on top:**
   - `audio_assets`: business ID, kind, object key, content type, byte size, duration, checksum,
     status (`pending` -> `ready` -> `deleted`), timestamps.
   - `call_recordings`: asset reference, session/leg IDs, producer recording ID (unique, for
     idempotent retries).
   - `voicemail_mailboxes`: business ID, extension reference, greeting asset, settings.
   - `voicemail_messages`: mailbox, asset, caller, received time, optional session ID, a folder
     (`new` | `saved` | `deleted`), and a separate heard/read state. Folder and read state stay
     separate because the `*98` conversation moves messages between folders independently of
     whether they were played.
4. **Calls/media owns voicemail state.** FreeSWITCH runs the caller and `*98` conversations and
   calls this service to list, fetch, save, and delete. `mod_voicemail`'s own SQLite/filesystem
   store is not used as the source of truth, because the web and phone views would drift apart.
   `mod_voicemail_ivr` is worth evaluating, since it hands storage operations to configurable
   backends.
5. **Billing keeps consuming `call.leg.ended` directly.** It does not depend on a Calls/media API
   for rating, so Calls/media downtime cannot block billing. An internal leg-lookup endpoint is
   only justified for reconciliation or backfill.
6. **Object storage is private.** Object keys use UUIDs (for example
   `<business_id>/<asset_id>.wav`), never filenames or phone numbers. Playback streams through an
   authenticated endpoint that checks business and mailbox/recording permissions. Presigned URLs
   are a later optimization.
7. **Assets are only listed or playable once `ready`.** The object is uploaded first and the
   metadata committed second. Deleting marks the row first and removes the object afterwards, so
   a crash leaves an orphan object rather than a dangling reference. Orphans need a sweep.

## 10. Proposed public API

None of these routes exist yet. All are under `/api/v1`, defined in `packages/contracts/src/api.ts`.

| Method | Path                               | Purpose                                        |
| ------ | ---------------------------------- | ---------------------------------------------- |
| GET    | `/calls/{sessionId}`               | Session with its legs and recording references |
| POST   | `/audio-assets`                    | Upload a WAV; validate format; return asset    |
| GET    | `/audio-assets/{id}`               | Metadata                                       |
| GET    | `/audio-assets/{id}/content`       | Stream WAV (authorized)                        |
| DELETE | `/audio-assets/{id}`               | Delete when no live reference uses it          |
| GET    | `/recordings`                      | List the business's recordings                 |
| GET    | `/recordings/{id}/content`         | Stream WAV                                     |
| GET    | `/mailboxes/{id}/messages`         | List messages by folder                        |
| GET    | `/voicemail-messages/{id}/content` | Stream WAV                                     |
| PATCH  | `/voicemail-messages/{id}`         | Change folder / read state                     |

Notes:

- The shared HTTP body limit is 1 MiB (see `packages/runtime/src/http.ts`). That is about 65
  seconds of 8 kHz 16-bit mono audio, so the upload route needs its own limit.
- Uploads go through a JSON-only CSRF check on public mutations. A binary or multipart upload
  route needs an equivalent protection (an Origin check is already enforced).
- Browsers record WebM/Opus. Either convert on the server or reject anything that is not 8 kHz
  mono 16-bit PCM WAV. Validate the actual RIFF header, not the `Content-Type`.
- Telephony producers (recording uploader, voicemail deposit) need internal routes protected by
  `INTERNAL_TOKEN`, keyed by a stable producer ID so retries are idempotent.

## 11. How producers will deliver data

- **FreeSWITCH CDRs:** load `mod_json_cdr`, point it at `/internal/freeswitch/cdr` with retries
  and disk fallback, and export the `pbx_*` variables onto every bridged leg from the dialplan.
- **Kamailio CDRs:** use `acc` with the `dialog` module to write CDR rows to SQL. A Telephony
  importer turns them into the same `CallLegEnded` payload and outbox event. This reuses all the
  existing deduplication and consumers.
- **Recordings:** FreeSWITCH `record_session` handles calls that pass through it. Same-business
  calls that bypass FreeSWITCH need RTPEngine recording (its recording daemon writes the files).
  Both should write to a durable local spool. An uploader sends each file to the internal
  Calls/media route and deletes the local copy only after a success response.
- **Voicemail deposit:** the FreeSWITCH voicemail flow records to the spool and then uploads the
  same way, with mailbox and caller metadata.

Which machine runs these, and whether SIP/media run on hosts or in k3s, is still open (root
`HANDOFF.md` section 14, milestone A).

## 12. Milestones

Garage goes first because it can be built and tested without any telephony. Telephony integration
can be mixed in once storage works.

**A. Storage foundation**

- Single-node Garage in `compose.yaml` (replication factor 1, persistent volume, one private
  bucket, created by a setup step). Add S3 endpoint/credential env vars to the Calls/media service.
- Pick an S3 client library. Compare `@aws-sdk/client-s3` with lighter options before adding one,
  and use the latest version.
- `audio_assets` migration, upload/metadata/content/delete routes, and WAV validation.
- Acceptance: upload, fetch, and delete through the public API; restart persistence; wrong-format
  and oversize uploads rejected; another business gets 404; integration test against real Garage.

**B. Media features**

- Recording and voicemail tables, state transitions, list/play/delete APIs, and the web pages
  (recordings list, voicemail list with play/delete).
- Acceptance: folder/read transitions match the `*98` key map; retried producer uploads do not
  create duplicates; a recording stored before its leg still links once the leg arrives.

**C. Telephony integration** (shared with the telephony runtime owner)

- FreeSWITCH `mod_json_cdr` + variables + auth; Kamailio `acc` importer; recording spool and
  uploader; voicemail deposit and `*98` calling the Calls/media API.
- Acceptance: one real same-business call and one through FreeSWITCH both show up in
  `GET /calls` with correct tenant, direction, and legs; a recorded call plays in the browser;
  replayed CDRs and uploads do not duplicate.

**D. Garage on k3s**

- One Garage node per server with node-local persistent volumes and stable identity, replication
  factor 3, and secrets for credentials. Check memory headroom on the 4 GB nodes first.
- Acceptance: losing one node keeps reads and writes working; a backup and restore procedure
  exists, since replication is not a backup.

## 13. Open questions

- How should the session/tenant collision in section 7 be handled?
- Who may play a mailbox: only the assigned user, admins, or both? Who may play recordings?
- How long are recordings and deleted voicemails kept? Is there a size quota per business?
- Is recording on for all calls once the add-on is bought, or chosen per extension?
- Where is the entitlement check for recording done at call time? (It needs a runtime projection
  from Billing.)
- Transcode on the server, or require clients to upload in the correct format?
