# Calls/media handoff

Last updated: 2026-11-13.

This covers the Calls/media service (`services/calls-media/`) and the parts of Telephony
(`services/telephony/`) that feed it. Read the root `HANDOFF.md` first for workspace conventions,
messaging, migrations, and deployment. Read `doc/requirements/PROJECT.md` sections 3 and 5 for the
course requirements this service must meet. Paths are relative to the repository root.

## 1. Summary

Calls/media owns call history, recordings, voicemail, and audio assets. The backend for all four
exists and is integration-tested against real PostgreSQL, RabbitMQ, and Garage. Garage runs in
Compose and on k3s. No telephone system sends CDRs, recordings, or voicemail yet.

| Area                              | State                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------- |
| Call sessions/legs persistence    | Implemented, integration-tested with simulated CDRs                           |
| Call history search API           | Implemented (`GET /api/v1/calls`), returns legs, not sessions                 |
| Session detail API                | Implemented (`GET /api/v1/calls/{sessionId}`), legs plus recordings           |
| Rated cost/charge on history rows | Written from Billing's `call.leg.rated` events                                |
| Object storage                    | Garage in Compose (one node) and k3s (`garageReplicas` nodes)                 |
| Greeting uploads                  | Implemented (`/api/v1/audio-assets`)                                          |
| Call recordings                   | API and internal upload route implemented; no producer                        |
| Voicemail                         | Mailboxes, messages, folders, and `*98` internal routes implemented; no flows |
| Web pages                         | Call history only; no greeting, voicemail, or recording pages                 |
| Real CDR producers                | Missing (no Kamailio accounting; FreeSWITCH writes CSV CDRs only)             |

## 2. Code map

| Path                                                  | Contents                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| `services/calls-media/src/main.ts`                    | Startup, event consumers, call history/session handlers, limits   |
| `services/calls-media/src/schema.ts`                  | Drizzle schema for `calls_media`                                  |
| `services/calls-media/src/storage.ts`                 | S3 object store (`@aws-sdk/client-s3`) configured from `S3_*` env |
| `services/calls-media/src/configure-storage.ts`       | Idempotent Garage layout, key, and bucket bootstrap               |
| `services/calls-media/src/wav.ts`                     | RIFF/WAV validation (16-bit PCM, mono, 8 kHz)                     |
| `services/calls-media/src/assets.ts`                  | Shared asset store/stream helpers, greeting API, orphan sweep     |
| `services/calls-media/src/recordings.ts`              | Recording API and producer upload route                           |
| `services/calls-media/src/voicemail.ts`               | Mailbox projection, message API, and `*98` internal routes        |
| `services/calls-media/drizzle/`                       | Checked-in migrations; never regenerate applied history           |
| `services/calls-media/test/`                          | Unit tests for WAV parsing, storage config, and Garage bootstrap  |
| `packages/contracts/src/api.ts`                       | `callsApi` and media schemas (public contract)                    |
| `packages/contracts/src/index.ts`                     | Event envelope, `CallLegEnded`, and `ExtensionSnapshot` payloads  |
| `packages/runtime/src/http.ts`                        | Per-path upload limits and the `audio/wav` upload content check   |
| `services/telephony/src/cdr.ts`                       | FreeSWITCH CDR normalization (the `pbx_*` variable contract)      |
| `test/integration.test.ts`                            | Media tests run against a real Garage container                   |
| `apps/web/src/client/routes/_authenticated.calls.tsx` | Call history page                                                 |
| `flake/nixos/platform/garage.nix`                     | Garage StatefulSet, discovery CRD/Role, and bootstrap Job         |
| `flake/images/freeswitch/`                            | FreeSWITCH image; directory via Telephony, no CDR posting         |

## 3. Data flow

```
FreeSWITCH (not connected)
  -> POST /internal/freeswitch/cdr      Telephony: validate, dedupe, receipt + outbox in one tx
  -> RabbitMQ pbx.events "call.leg.ended"
       -> calls_media.legs   Calls/media: inbox + session upsert + leg insert in one tx
       -> billing.legs       Billing: rates the leg, publishes "call.leg.rated"
            -> calls_media.ratings   Calls/media: stores the leg if missing, sets cost/charge once

PBX "extension.upserted" -> calls_media.extensions -> voicemail_mailboxes (one per extension)

Producer (not built) -> POST /internal/recordings or /internal/voicemail-messages
  -> WAV validation -> audio_assets row (pending) -> Garage object -> domain row + asset ready
```

- Telephony returns HTTP 202 once the receipt and outbox row are committed. It does not wait for
  delivery to Calls/media or Billing.
- Event delivery is at least once. Calls/media deduplicates by inbox event ID and by the unique
  `(source, source_leg_id)` pair on `call_legs`.
- Mailbox upserts apply only when the snapshot revision is newer, so stale events cannot undo an
  assignment.
- Calls/media does not run an outbox publisher. Its `outbox` table exists from the shared factory
  and is unused.

## 4. Schema (`calls_media`)

See `services/calls-media/src/schema.ts` for exact columns.

- `call_sessions`: keyed by `(business_id, id)`, so two businesses that reuse a correlation ID get
  separate sessions. Holds the earliest start / latest end seen across its legs.
- `call_legs`: one row per producer leg, with a composite foreign key to its session. Extension and
  DID are references to other services (no foreign keys).
  - `cost_cents` and `charge_cents` are `numeric` and come out of the API as exact decimal strings.
    Never convert them with `Number()`. Null means unrated, not free. A rating only fills
    legs whose `charge_cents` is still null, so a replayed rating cannot overwrite it.
  - Indexes: `(business_id, ended_at desc, id desc)` for newest-first pages, `(business_id,
session_id)`, and trigram GIN indexes on `caller`/`callee` for substring search. `pg_trgm` is
    installed by `dev/postgres.sql` and the platform bootstrap.
- `audio_assets`: one row per stored WAV. `kind` is `greeting`, `recording`, or `voicemail`;
  `status` moves `pending` -> `ready` -> `deleted`. Object keys are `<business_id>/<asset_id>.wav`.
- `call_recordings`: asset, session ID, optional source/leg identity, and a unique
  `producer_recording_id`. Session and leg IDs are plain values, so a recording can arrive before
  its CDR. Deleting a recording keeps the row as a tombstone (`deleted_at`, null asset) so a
  retried upload cannot recreate it.
- `voicemail_mailboxes`: projected from PBX extensions. Holds the assigned user, enabled flag,
  optional greeting asset, and the last applied revision.
- `voicemail_messages`: mailbox, asset, caller, optional session ID, a unique
  `producer_message_id`, a folder (`new` | `saved` | `deleted`), and a separate `heard_at`. Folder
  and heard state are independent because the `*98` conversation changes them independently.
- `inbox`, `outbox`: messaging tables owned by this schema.

All domain tables reference assets through `(business_id, asset_id)` foreign keys, so an asset
cannot be attached to another business's mailbox or recording.

## 5. API

Public routes are under `/api/v1`, defined in `packages/contracts/src/api.ts`, and require
`paidActor` (valid session plus Billing's paid-access check). So every route depends on Identity
and Billing being up.

| Method | Path                               | Access                 | Purpose                                     |
| ------ | ---------------------------------- | ---------------------- | ------------------------------------------- |
| GET    | `/calls`                           | Any member             | Search legs                                 |
| GET    | `/calls/{sessionId}`               | Any member             | Session, legs, and recordings (admins only) |
| POST   | `/audio-assets`                    | Any member             | Upload a greeting (max 10 MiB)              |
| GET    | `/audio-assets`                    | Any member             | List ready greetings                        |
| GET    | `/audio-assets/{id}`               | Any member             | Greeting metadata                           |
| GET    | `/audio-assets/{id}/content`       | Any member             | Stream greeting WAV                         |
| DELETE | `/audio-assets/{id}`               | Uploader or admin      | Delete; 409 if a mailbox uses it            |
| GET    | `/mailboxes`                       | Assigned user or admin | Mailboxes with new/saved counts             |
| PATCH  | `/mailboxes/{id}`                  | Assigned user or admin | Set or clear the greeting                   |
| GET    | `/mailboxes/{id}/messages`         | Assigned user or admin | Messages by folder, newest first            |
| GET    | `/voicemail-messages/{id}/content` | Assigned user or admin | Stream message WAV (404 once deleted)       |
| PATCH  | `/voicemail-messages/{id}`         | Assigned user or admin | Change folder and/or heard state            |
| DELETE | `/voicemail-messages/{id}`         | Assigned user or admin | Move to `deleted`                           |
| GET    | `/recordings`                      | Admin                  | List recordings                             |
| GET    | `/recordings/{id}/content`         | Admin                  | Stream recording WAV                        |
| DELETE | `/recordings/{id}`                 | Admin                  | Delete, keeping a tombstone                 |

Notes:

- `GET /calls` filters: `q` (literal substring of caller or callee, with `%`, `_`, `\` escaped),
  `direction`, `outcome`, `extensionId`, `from`/`to` (inclusive bounds on `started_at`). It returns
  legs, not sessions. One logical call with forwarding or simultaneous ringing shows up as several
  rows. Never sum A-legs and B-legs into one charge.
- All lists use keyset paging with an opaque base64url cursor. Default page size 50, max 100.
- Resources in another business or another user's mailbox return 404, so their IDs leak nothing.
  Recording routes return 403 to members who are not admins.
- Uploads must send `Content-Type: audio/wav`. The type forces a CORS preflight, which stands in
  for the JSON-only CSRF check other mutations use. The body is checked by parsing the RIFF header;
  anything other than 16-bit PCM mono 8 kHz is rejected. There is no transcoding.

Internal routes need the `INTERNAL_TOKEN` Bearer header and take the business ID as a query
parameter:

| Method | Path                                        | Purpose                                |
| ------ | ------------------------------------------- | -------------------------------------- |
| POST   | `/internal/recordings`                      | Producer recording upload (max 32 MiB) |
| POST   | `/internal/voicemail-messages`              | Voicemail deposit (max 16 MiB)         |
| GET    | `/internal/mailboxes/{id}/messages`         | `*98` message list, oldest first       |
| GET    | `/internal/mailboxes/{id}/greeting`         | Stream the mailbox greeting            |
| GET    | `/internal/voicemail-messages/{id}/content` | Play a message                         |
| PATCH  | `/internal/voicemail-messages/{id}`         | Change folder and/or heard state       |
| DELETE | `/internal/voicemail-messages/{id}`         | Move to `deleted`                      |

Producer uploads are idempotent by producer ID. A retry with the same metadata and bytes returns
the original ID with HTTP 200; a retry with different metadata or bytes returns 409.

The public route prefixes are published through Traefik (`flake/nixos/platform/services.nix`)
and the Vite dev proxy (`apps/web/vite.config.ts`). A new public route prefix must be added in both
places.

## 6. Object storage

- `storage.ts` reads `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and
  `S3_SECRET_ACCESS_KEY` on first use. If any is missing, audio routes return 503 while startup,
  readiness, and call history keep working.
- `node main.mjs --configure-storage` bootstraps Garage through its v2 admin API
  (`GARAGE_ADMIN_URL`, `GARAGE_ADMIN_TOKEN`, `GARAGE_LAYOUT`) and then exits. It applies the layout
  only on a fresh cluster, imports the key, creates the bucket, and grants read/write without owner
  rights. It refuses to touch an unexpected or already-different layout; that needs an operator.
- Compose runs single-node Garage with `--default-bucket` and fixed development keys, so it needs
  no bootstrap step. On k3s, `flake/nixos/platform/garage.nix` runs one node per server (pod
  anti-affinity), a Job that runs `--configure-storage`, and Kubernetes peer discovery through a
  shipped `GarageNode` CRD. Credentials come from the `pbx-garage` Secret (`scripts/secrets.ts`).
- Writes insert a `pending` asset row first, upload the object, then mark the row `ready` in the
  same transaction as the domain row. Deletes mark the row `deleted` first.
- A sweep runs at startup and every 60 seconds. Indexed queries fetch up to 20 `deleted` assets
  and 20 `pending` assets older than 15 minutes; the oldest 20 across both batches are processed.
  Objects are removed only when no recording, mailbox, or message still references them. Each
  locked candidate's `updated_at` is refreshed so failed or referenced assets move behind older
  work. Failed pending assets wait another 15 minutes before retrying.
- Upload bodies are buffered in memory up to the per-path limit. The pod memory limit is 384 MiB.

## 7. Upstream: Telephony state

### 7.1 Implemented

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

### 7.2 Missing

- **No Kamailio accounting.** Kamailio and RTPEngine carry same-business calls directly (see
  `doc/telephony/DESIGN.md`), so those calls produce no CDR at all. The contract already allows
  `source: "kamailio"`, but nothing produces it.
- **FreeSWITCH does not post CDRs.** `flake/images/freeswitch/` loads `mod_cdr_csv`, not
  `mod_json_cdr`, and nothing sets `pbx_session_id`, `pbx_direction`, `pbx_external`, or
  `pbx_vendor` on bridged legs. Its `mod_xml_curl` directory lookups already reach Telephony.
- **CDR auth mismatch.** `/internal/freeswitch/xml` accepts Basic `freeswitch:<INTERNAL_TOKEN>`,
  which `mod_xml_curl` can send. `/internal/freeswitch/cdr` still requires Bearer, which
  `mod_json_cdr` cannot send. Accept the same Basic credentials there; do not remove auth.

## 8. Known issues

- **The time filter and the index use different columns.** `from`/`to` filter on `started_at`,
  while pagination and the main index use `ended_at`. This is correct, but it may be slow for
  narrow time ranges at millions of rows. Measure before changing anything.
- **Answered seconds are only partly checked against timestamps** (for example, `billsec` is not
  compared with `end - answer`).
- **Deleted voicemail keeps its audio.** Moving a message to `deleted` hides its content but never
  discards the asset, because no retention period is defined. Recording deletes do discard audio.
- **Recording uploads do not check the paid add-on.** The internal route accepts any business; the
  entitlement check belongs at call time and does not exist.
- **Voicemail deposits need the mailbox projection.** A deposit for an extension whose
  `extension.upserted` event has not arrived returns 404, and a disabled mailbox returns 409. The
  producer must retry on 404.

## 9. Requirements still to meet

From `doc/requirements/PROJECT.md`:

- History includes just-ended calls and stays fast with millions of rows.
- Voicemail: callers hear a greeting and leave a message. Messages can be played and deleted on
  the web and via `*98` (Cisco Unity conversation, keys listed in section 3 of the spec). The
  shared state exists; the caller flow, the `*98` conversation, and the web page do not.
- Call recording is a paid add-on. Recordings must be manageable on the website (API exists, page
  does not).
- IVR greetings are customer-uploaded WAVs. PBX configuration owns the IVR and should reference a
  Calls/media greeting asset.

## 10. Design decisions

1. **Accounting and audio are separate pipelines.** Legs/sessions arrive as events; audio bytes
   live in Garage with metadata in PostgreSQL. A call can be completed and billed without any
   audio, and either pipeline can arrive first.
2. **Calls/media owns voicemail state.** FreeSWITCH should run the caller and `*98` conversations
   and call the internal routes to list, play, save, and delete. `mod_voicemail`'s own store is
   not the source of truth, because the web and phone views would drift apart.
   `mod_voicemail_ivr` is worth evaluating, since it hands storage operations to configurable
   backends.
3. **Billing keeps consuming `call.leg.ended` directly**, so Calls/media downtime cannot block
   billing.
4. **Object storage is private.** Playback streams through authenticated routes. Presigned URLs are
   a later optimization.
5. **Mailbox access is the assigned user or an admin; recordings are admin only.** Members who are
   not admins see an empty `recordings` list on session detail.
6. **Clients must upload the required WAV format.** The server validates and never transcodes, so
   the browser must convert WebM/Opus recordings before upload.

## 11. How producers will deliver data

- **FreeSWITCH CDRs:** load `mod_json_cdr`, point it at `/internal/freeswitch/cdr` with retries
  and disk fallback, and export the `pbx_*` variables onto every bridged leg from the dialplan.
- **Kamailio CDRs:** use `acc` with the `dialog` module to write CDR rows to SQL. A Telephony
  importer turns them into the same `CallLegEnded` payload and outbox event. This reuses all the
  existing deduplication and consumers.
- **Recordings:** FreeSWITCH `record_session` handles calls that pass through it. Same-business
  calls that bypass FreeSWITCH need RTPEngine recording (its recording daemon writes the files).
  Both should write to a durable local spool. An uploader sends each file to
  `POST /internal/recordings` and deletes the local copy only after a 200 or 201.
- **Voicemail deposit:** the FreeSWITCH voicemail flow plays `/internal/mailboxes/{id}/greeting`
  (or a default prompt on 404), records to the spool, and uploads to
  `POST /internal/voicemail-messages` the same way.

Placement of the remaining telephony producers follows `doc/telephony/DESIGN.md`.

## 12. Remaining work

**A. Web pages**

- Greeting upload/list/delete, voicemail list with play/delete, and an admin recordings list.
  Browser recording must produce the required WAV format client-side.

**B. Telephony integration** (shared with the telephony runtime owner)

- FreeSWITCH `mod_json_cdr` + variables + auth; Kamailio `acc` importer; recording spool and
  uploader; voicemail deposit and `*98` calling the internal routes.
- Acceptance: one real same-business call and one through FreeSWITCH both show up in
  `GET /calls` with correct tenant, direction, and legs; a recorded call plays in the browser;
  replayed CDRs and uploads do not duplicate.

**C. Garage on the three-node cluster**

- The VM test covers one node only. Verify that three nodes discover each other, the bootstrap Job
  completes, and memory fits on the 4 GB nodes.
- Acceptance: losing one node keeps reads and writes working; a backup and restore procedure
  exists, since replication is not a backup.

## 13. Open questions

- How long are recordings and deleted voicemails kept? Is there a size quota per business?
- Is recording on for all calls once the add-on is bought, or chosen per extension?
- Where is the entitlement check for recording done at call time? (It needs a runtime projection
  from Billing.)
