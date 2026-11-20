# Runbook: merge PBX into Telephony

Temporary. Delete this file once the merge is deployed and cleaned up.

Telephony migration `0003_merge_configuration` turns Telephony's copies of extensions, call
features, number routes, and caller blocklists into the real tables, and seeds
`telephony.departures` from deleted extensions. It reads only Telephony's own schema, so the copies
must be complete before it runs. The `pbx` schema stays in place until the last step, which makes
it the reference for checking the result.

Impact:

- Configuration API (extensions, call features, number routes, blocklist, softphone): unavailable
  from step 3 until the deploy in step 5 finishes.
- Calls: when a Telephony pod starts, it migrates before old pods stop. Old pods still query
  `telephony.sip_directory` until the rollout replaces them, so FreeSWITCH feature calls (forwarding,
  menus, voicemail, PSTN) can fail for that short window. Registration and direct calls go through
  Kamailio's views and keep working. Deploy at low traffic.
- No automatic rollback: old images cannot run on the migrated schema. Step 2 takes a dump.

## 0. Prerequisites

The merge commit is on `main` and its CI release succeeded. Promote it and commit
`flake/release.json` as in [the deployment guide](README.md#publish-promote-and-deploy), but do not deploy
yet.

Set up helpers in your shell:

```sh
PRIMARY=$(ssh cluster-2 "k3s kubectl get clusters.postgresql.cnpg.io postgres -n pbx -o jsonpath='{.status.currentPrimary}'")
echo "$PRIMARY"
pbxsql() { ssh cluster-2 "k3s kubectl exec -i -n pbx $PRIMARY -c postgres -- psql -X -v ON_ERROR_STOP=1 -d pbx"; }
queues() { ssh cluster-2 'k3s kubectl exec -n pbx rabbitmq-server-0 -c rabbitmq -- rabbitmqctl list_queues -q name messages_ready messages_unacknowledged'; }
```

## 1. Check that the copies are current

The PBX side and Telephony's copy must match before anything changes. Every count must be 0:

```sh
pbxsql <<'SQL'
SELECT 'extensions' AS t, count(*) FROM pbx.extensions p
  FULL JOIN (SELECT * FROM telephony.sip_directory WHERE NOT deleted) c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'call_features', count(*) FROM pbx.call_features p
  FULL JOIN (SELECT * FROM telephony.call_features WHERE NOT deleted) c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'number_routes', count(*) FROM pbx.number_routes p
  FULL JOIN telephony.number_routes c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'caller_blocklists', count(*) FROM pbx.caller_blocklists p
  FULL JOIN telephony.caller_blocklists c USING (business_id)
  WHERE p.business_id IS NULL OR c.business_id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'departures missing', count(*) FROM (
  SELECT DISTINCT payload->>'businessId' FROM pbx.outbox
    WHERE type = 'extension.upserted' AND (payload->>'deleted')::boolean
  EXCEPT SELECT business_id::text FROM telephony.sip_directory WHERE deleted) d;
SQL
```

Nonzero counts while PBX is running can be events still in flight; run it again. If a count stays
nonzero, look for messages in `telephony.*.failed` (`queues`) and stop. Do not deploy until it is
explained.

## 2. Back up the affected schemas

```sh
ssh cluster-2 "k3s kubectl exec -n pbx $PRIMARY -c postgres -- pg_dump -d pbx -n pbx -n telephony -n calls_media" \
  > "pbx-merge-$(date +%Y%m%d-%H%M%S).sql"
ls -lh pbx-merge-*.sql
```

## 3. Stop configuration writes and drain

```sh
ssh cluster-2 'k3s kubectl scale deployment/pbx -n pbx --replicas=0'
ssh cluster-2 'k3s kubectl wait --for=delete pod -l app=pbx -n pbx --timeout=2m'
echo "SELECT count(*) AS unpublished FROM pbx.outbox WHERE NOT published;" | pbxsql
queues | grep -E '^telephony\.(extensions|call_features|number_routes|caller_blocklists)'
```

`unpublished` must be 0. If it is not, PBX stopped before publishing: scale it back to 1, wait a
few seconds, and repeat this step. Every listed queue must show `0 0`. Then run step 1 again; it
must be all zeros.

## 4. Deploy

```sh
nix fmt
nix flake check
just deploy-services '@cluster'
ssh cluster-2 'k3s kubectl rollout status deployment/telephony -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl logs -n pbx deployment/telephony -c migrate --tail=50'
```

## 5. Verify

The migrated tables must match PBX's. Every count must be 0:

```sh
pbxsql <<'SQL'
SELECT 'extensions' AS t, count(*) FROM pbx.extensions p FULL JOIN telephony.extensions c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'call_features', count(*) FROM pbx.call_features p
  FULL JOIN telephony.call_features c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'number_routes', count(*) FROM pbx.number_routes p
  FULL JOIN telephony.number_routes c USING (id)
  WHERE p.id IS NULL OR c.id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'caller_blocklists', count(*) FROM pbx.caller_blocklists p
  FULL JOIN telephony.caller_blocklists c USING (business_id)
  WHERE p.business_id IS NULL OR c.business_id IS NULL OR p.revision <> c.revision
UNION ALL SELECT 'departures missing', count(*) FROM (
  SELECT DISTINCT payload->>'businessId' FROM pbx.outbox
    WHERE type = 'extension.upserted' AND (payload->>'deleted')::boolean
  EXCEPT SELECT business_id::text FROM telephony.departures) d;
SQL
```

The PBX Deployment must be gone and the API must answer from Telephony:

```sh
ssh cluster-2 'k3s kubectl get deployment,service,pdb -n pbx' | grep -w pbx || echo "pbx objects gone"
curl --fail https://cattle-not-pets.cse356.compas.cs.stonybrook.edu/openapi.json -o /dev/null
curl -s -o /dev/null -w '%{http_code}\n' https://cattle-not-pets.cse356.compas.cs.stonybrook.edu/api/v1/extensions
```

The last command must print `401` (Telephony answering without a session), not `503`. If the PBX
objects are still listed, delete them:

```sh
ssh cluster-2 'k3s kubectl delete deployment/pbx service/pbx -n pbx --ignore-not-found'
```

Then place a test call through a feature (forwarding, menu, or `*98`) and watch the support-ticket
queue for new failures.

## 6. Clean up RabbitMQ

Telephony still publishes `extension.upserted`, so `telephony.extensions` keeps filling until it is
deleted. The other retired queues are idle.

```sh
for q in extensions call_features number_routes caller_blocklists; do
  for suffix in "" .failed; do
    ssh cluster-2 "k3s kubectl exec -n pbx rabbitmq-server-0 -c rabbitmq -- rabbitmqctl delete_queue telephony.$q$suffix"
  done
done
queues | grep -E '^telephony\.'
```

Only `telephony.numbers`, `telephony.billing`, and their `.failed` queues may remain.

## 7. Remove the PBX schema and role

Wait until the deploy has run cleanly for a while; the schema is the last copy of the old source of
truth outside the dump.

```sh
pbxsql <<'SQL'
DROP SCHEMA pbx CASCADE;
DROP ROLE pbx_configuration;
SQL
ssh cluster-2 'k3s kubectl delete secret pbx-pbx-database -n pbx --ignore-not-found'
```

Then delete this runbook.
