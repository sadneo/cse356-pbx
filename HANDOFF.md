# Handoff: move Garage onto Cinder CSI volumes

Remove this file before merging.

## Goal

Garage's three replicas run on hand-attached Cinder volumes (`/dev/vdb`, mounted at `/srv/garage`
by `garage-disk.nix`) exposed as `local` PersistentVolumes pinned to cluster-1..3. This branch hands
the same three volumes to the Cinder CSI driver as static PersistentVolumes, so Garage can
reschedule onto any node. No data is copied. Each replica's identity (`meta/node_key`) and data stay
on its volume, so the layout doesn't change.

Branch changes:

- `garage.nix`: one PV per volume (`csi.volumeHandle` = Cinder ID, `Retain`, pre-bound to the
  claim `storage-garage-N`), plus the `garage-cinder` StorageClass (no provisioner, expansion
  allowed). One mount at `/var/lib/garage`. `updateStrategy: OnDelete`.
  `fsGroupChangePolicy: OnRootMismatch`. Soft anti-affinity away from FreeSWITCH pods.
- `garageNodes` is replaced by `garageVolumes` (Cinder IDs).
- `garageDisk`, `garage-disk.nix`, and its VM test are removed.
- The Garage section of `doc/deploy/README.md` is rewritten.

## Decisions

- **Reuse the volumes instead of copying through a Garage layout change:** there's no 90G-per-node
  resync, and rollback is a reattach.
- **Snapshot each volume just before its cutover:** this guards against operator mistakes, which
  replication doesn't cover. Delete the snapshots about a day after.
- **`OnDelete`:** the cutover is driven one pod at a time. It stays afterwards, because two replicas
  restarting together stops writes.
- **Cut over at low load:** after the 2026-12-01 recordings backlog has drained and grader load
  drops (after about 23:00 UTC).

## Mapping

| Pod      | Cinder volume                                 | Node (now) | Garage node ID   |
| -------- | --------------------------------------------- | ---------- | ---------------- |
| garage-0 | garage-1 ac8ea111-9a92-49fd-8c3c-cfafdd1248e5 | cluster-1  | fcf102a3e3d9a3d6 |
| garage-1 | garage-2 cfaf1444-478f-44c7-b954-1aeb265860d0 | cluster-2  | 35c5ca340c72027f |
| garage-2 | garage-3 9fcff15b-6d00-4764-8b3d-16ab79b4a953 | cluster-3  | 767d0de0c367fe14 |

## Hazards

- **Don't restart k3s on cluster-1 or run any colmena deploy until phase 4.** k3s reapplies the old
  `25-pbx-garage` manifest on restart. A deploy from another checkout does the same.
- **Don't reboot cluster-1..3 between a node's cutover and phase 4.** `srv-garage.mount` is
  `requiredBy local-fs.target`, and the runtime mask is gone after a reboot, so the node would hang
  in emergency mode looking for the `garage` label.
- **A Garage node stalling while another is mid-cutover stops writes.** Uploads fail into the spool,
  and no data is lost. Check that all nodes are healthy before each step.
- **Volume expansion through the claim (no-provisioner class plus a CSI PV) is unverified.** Test it
  the next time the disks grow; the fallback is `openstack volume set --size` plus `resize2fs` from
  inside the CSI mount.

## Access

- kubectl: `ssh cluster-2 'k3s kubectl ...'`. cluster-1 resets bursts of ssh sessions.
- openstack:
  `OS=$(nix build --inputs-from . nixpkgs#openstackclient --no-link --print-out-paths)/bin/openstack; set -a; . ./.env.local; set +a`.
  Never print `.env.local`.
- garage: `ssh cluster-2 'k3s kubectl exec -n pbx garage-0 -- /garage status'`. Use `stats` for
  resync queues.

## Phase 0: prep (no impact)

1. Run `nix flake check` and get the PR reviewed. Don't merge yet.
2. Set each volume root so the kubelet skips the recursive fsGroup walk. It needs group 1000 and
   setgid plus group rwx. Garage only uses `meta/` and `data/`, so this is safe live:
   `for n in 1 2 3; do ssh cluster-$n 'sudo chgrp 1000 /srv/garage && sudo chmod 2770 /srv/garage && stat -c "%a %g" /srv/garage'; done`
   (expect `2770 1000`).
3. Save the live objects for rollback:
   `ssh cluster-2 'k3s kubectl get sts garage -n pbx -o yaml' > garage-sts-old.yaml` and
   `ssh cluster-2 'k3s kubectl get pv garage-meta-0 garage-meta-1 garage-meta-2 garage-data-0 garage-data-1 garage-data-2 -o yaml' > garage-pv-old.yaml`.
   Keep them in the session scratchpad.
4. Render the new objects from this branch:
   `nix eval --json '.#nixosConfigurations.cluster-1.config.services.k3s.manifests."25-pbx-garage".content' | jq '{apiVersion:"v1",kind:"List",items:[.[] | select(.kind=="StorageClass" or .kind=="PersistentVolume" or .kind=="StatefulSet")]}' > garage-new.json`

## Phase 1: swap the StatefulSet (no restarts)

1. `ssh cluster-2 'k3s kubectl delete sts garage -n pbx --cascade=orphan'`. The pods keep running.
2. `ssh cluster-2 'k3s kubectl apply -f -' < garage-new.json`
3. Check that the new StatefulSet adopted the pods and restarted nothing:
   `k3s kubectl get pod -n pbx -l app=garage -o custom-columns=N:.metadata.name,OWNER:.metadata.ownerReferences[0].name,AGE:.status.startTime`.
   Also check that the PVs `garage-0..2` show `Available`.

## Phase 2: cut over one replica at a time (garage-2, then garage-1, then garage-0)

For pod `garage-N` on node `cluster-K` with Cinder volume `garage-K` (K = N+1):

1. **Preflight:** all three pods Ready, `garage status` shows three healthy nodes, and calls-media
   isn't logging `Audio storage unavailable`.
2. **Snapshot:**
   `$OS volume snapshot create --force --volume garage-K garage-K-pre-csi`, then wait until
   `$OS volume snapshot show garage-K-pre-csi -c status` reports `available`.
3. **Stop the replica:** `ssh cluster-2 'k3s kubectl delete pod garage-N -n pbx --wait=true'`. The
   StatefulSet recreates it at once. The new pod stays Pending or ContainerCreating with
   `FailedAttachVolume` until step 5, which is expected.
4. **Release the mount:**
   `ssh cluster-K 'sudo systemctl stop srv-garage.mount && sudo systemctl mask --runtime srv-garage.mount && ! findmnt /srv/garage'`.
   If it's busy, look with `sudo fuser -vm /srv/garage`. The old pod's kubelet bind mounts should
   already be gone.
5. **Detach:** `$OS server remove volume cluster-K garage-K`, then wait for
   `$OS volume show garage-K -c status` to report `available`.
6. **Wait for CSI:** watch `k3s kubectl get pod garage-N -n pbx -o wide -w` and
   `k3s kubectl get volumeattachment | grep <volume id>`. The attacher retries with backoff, so allow a
   few minutes. The pod may land on another node; it prefers nodes without FreeSWITCH.
7. **Verify:**
   - the pod is Ready;
   - `garage status` lists the same node ID (table above) at the new pod IP, and all three nodes are
     healthy;
   - `garage stats` resync queue is shrinking or steady;
   - `k3s kubectl exec garage-N -- ls /var/lib/garage` shows `meta data lost+found`;
   - calls-media logs no storage errors for a few minutes.
8. Move on to the next replica.

**Rollback for one replica** if it won't come up:

1. Delete the pod. It's recreated, so do this together with the next step.
2. Run `kubectl delete sts garage --cascade=orphan`, then delete the pod again.
3. Wait for the VolumeAttachment to go and the volume to show `available`.
4. `$OS server add volume cluster-K garage-K`.
5. `ssh cluster-K 'sudo systemctl unmask --runtime srv-garage.mount && sudo systemctl start srv-garage.mount'`.
6. Edit `garage-sts-old.yaml`: drop `status`, `metadata.resourceVersion`, and `metadata.uid`, and set
   `spec.updateStrategy` to `{type: OnDelete}` so already-migrated pods are left alone. Then apply it.
   The pod comes back on its old local PVCs on cluster-K.

## Phase 3: snapshots

Keep `garage-K-pre-csi` for about a day, then
`$OS volume snapshot delete garage-1-pre-csi garage-2-pre-csi garage-3-pre-csi`.

## Phase 4: make it durable (right after phase 2)

1. Merge the PR, then deploy cluster-1, cluster-2, and cluster-3 from an up-to-date main checkout
   (`just deploy-services cluster-1,cluster-2,cluster-3`). This removes the garage-disk units and
   installs the same Garage manifest. Confirm the checkout and branch before deploying.
2. On cluster-1, check `sudo journalctl -u k3s --since -10min | grep -i garage` for apply errors.
3. Remove the old objects. They're local PVs, so deleting them never touches a disk:
   `k3s kubectl delete pvc -n pbx meta-garage-0 meta-garage-1 meta-garage-2 data-garage-0 data-garage-1 data-garage-2`,
   then delete any leftover `garage-meta-*`, `garage-data-*` PVs and the `garage-local`
   StorageClass if k3s didn't prune them.
4. On cluster-1..3, `ls -la /srv/garage` should show empty `meta`/`data` directories on the root
   disk. Remove them if empty.
5. Update the `garage-capacity` memory (growth is now a PVC patch) and delete this file from the
   branch.

## Status

- [x] Branch written and rendered (`nix eval` of the manifest checked)
- [ ] `nix flake check`
- [ ] Phase 0
- [ ] Phase 1
- [ ] Phase 2: garage-2 / garage-1 / garage-0
- [ ] Phase 4
- [ ] Phase 3 (snapshots deleted)
