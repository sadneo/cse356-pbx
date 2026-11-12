# Provisioning

Owns the phone numbers (DIDs) a business buys from the course DID provider, a DIDWW API v3 clone.
Served at `/api/v1/numbers`.

## Status

| Feature                          | State           |
| -------------------------------- | --------------- |
| Search available numbers         | Implemented     |
| List the business's numbers      | Implemented     |
| Purchase                         | Not implemented |
| Release and scheduled release    | Not implemented |
| Trunk setup and inbound routing  | Not implemented |
| Events (e.g. `number.activated`) | Not implemented |

## API

Both routes require a session.

- `GET /numbers/available?country=US&kind=local&areaCode=631&city=york&limit=20`: numbers that can
  be bought now. `country` defaults to `US`, `kind` to `local` (`local` or `toll_free`), `limit` to
  20 (1-50). `areaCode` and `city` are optional; `city` matches part of the area name,
  case-insensitively. Numbers are not reserved; another buyer may take one first. Prices are in
  `GET /billing/catalog`.
- `GET /numbers`: the business's numbers that are `active` or `release_scheduled`, oldest first.

Contracts live in `packages/contracts/src/api.ts` (`provisioningApi`).

## Data

Schema `provisioning`, role `pbx_provisioning`.

`numbers`: one row per DID bought for a business.

- `status`: `active` -> `release_scheduled` -> `released`. A number the customer releases keeps
  working until its paid billing period ends, and only then is it released at the provider.
- `e164` is unique among unreleased rows only, because the provider may sell a released number
  again.
- `didww_did_id` is the provider's DID id.

## DID provider

`src/didww.ts` is the only code that talks to DIDWW.

- Provider responses are validated with zod at the boundary. A provider error, timeout, or
  unexpected response becomes `502 BAD_GATEWAY`.
- `available_dids` can only be filtered by DID group. A search first finds the matching
  `did_groups` (country, group type, prefix), keeps those whose area name contains `city`, then
  reads their numbers until `limit` is reached.
- Group types offered to customers: `Local` (`local`) and `Toll-free` (`toll_free`). `National`
  numbers are the course's real phones and are not sold.
- Country and group type ids are cached per process. Failed lookups are not cached.
- The course inventory has 3 countries (US, CA, GB) and 15 DID groups. There are no reservations,
  and orders complete synchronously.

## Configuration

| Variable        | Source                                                           |
| --------------- | ---------------------------------------------------------------- |
| `DIDWW_URL`     | Platform option `didwwUrl` (ConfigMap). No trailing slash.       |
| `DIDWW_API_KEY` | Secret `pbx-didww`, key `apiKey`. Only provisioning receives it. |
| `DATABASE_URL`  | Secret `pbx-provisioning-database`.                              |

`scripts/secrets.ts` requires `DIDWW_API_KEY` (the api-key from the Course Services tab) when
generating cluster secrets.

## Local development

```bash
DIDWW_API_KEY=<course api-key> docker compose up
```

Without the key, only provisioning restarts in a loop; the rest of the stack works. After pulling
this service for the first time, run `docker compose down -v` once so postgres creates the
`pbx_provisioning` role.

Never place orders or release numbers against the course provider from tests or scripts: every
number is charged to the team's provider balance every 7 days.

## Tests

- Unit: `services/provisioning/test/didww.test.ts`, against a fake DIDWW.
- Integration: `test/integration.test.ts` checks that the list route requires a session and starts
  empty. It points `DIDWW_URL` at a closed port and never calls the course provider.
