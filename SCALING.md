# Scaling and load handling

The course's simulated customers started calling on 2026-11-15. Daily calls went from about 2,000
that day to 282,000 on 12-02. Numbers in parentheses such as (#68) are pull requests in this
repository; each one records the measurements behind the change.

## The load

Daily figures in US Eastern time. Calls, businesses, and tickets come from the production database.
CPU comes from VictoriaMetrics, which keeps 14 days and was installed on 11-20.

| Day              |   Calls | Businesses with calls | Support tickets | Peak busy cores / total | Database size |
| ---------------- | ------: | --------------------: | --------------: | ----------------------: | ------------: |
| 11-15            |   1,917 |                     7 |               4 |                       - |             - |
| 11-16            |  15,667 |                     4 |              16 |                       - |             - |
| 11-18            |   4,958 |                    17 |              22 |                       - |             - |
| 11-20            |   8,540 |                    30 |              13 |                  7 / 16 |        0.5 GB |
| 11-22            |  23,131 |                    48 |              21 |                  8 / 16 |        0.7 GB |
| 11-23            | 120,015 |                    51 |             105 |                 12 / 16 |        1.2 GB |
| 11-24            | 208,352 |                    52 |             121 |                 17 / 24 |        2.1 GB |
| 11-25            | 172,911 |                    58 |              97 |                 26 / 40 |        1.9 GB |
| 11-26            | 182,820 |                    19 |              69 |                 32 / 40 |        2.5 GB |
| 11-27            |  99,760 |                    24 |              47 |                 32 / 40 |        3.1 GB |
| 11-28            |  26,325 |                    23 |              22 |                 19 / 40 |        3.2 GB |
| 11-29            | 104,503 |                    28 |              33 |                 26 / 40 |        3.7 GB |
| 11-30            | 251,481 |                    28 |              98 |                 55 / 72 |        4.7 GB |
| 12-01            | 255,628 |                    35 |              63 |                 52 / 72 |        5.5 GB |
| 12-02            | 282,392 |                    52 |              47 |                 56 / 80 |        6.2 GB |
| 12-03            | 282,399 |                    54 |              22 |                 58 / 80 |        6.8 GB |
| 12-04            | 234,719 |                    76 |              49 |                 53 / 80 |        7.3 GB |
| 12-05            |  76,932 |                    65 |               6 |                 28 / 80 |        7.9 GB |
| 12-06            | 110,366 |                    93 |              15 |                 33 / 80 |        8.1 GB |
| 12-07 (to 12:30) | 153,508 |                   108 |             109 |                78 / 128 |        8.3 GB |

```mermaid
xychart-beta
  title "Calls per day (thousands, US Eastern)"
  x-axis ["11-15", "11-16", "11-17", "11-18", "11-19", "11-20", "11-21", "11-22", "11-23", "11-24", "11-25", "11-26", "11-27", "11-28", "11-29", "11-30", "12-01", "12-02", "12-03", "12-04", "12-05", "12-06"]
  y-axis "Calls (k)" 0 --> 300
  bar [1.9, 15.7, 10.0, 5.0, 6.1, 8.5, 14.3, 23.1, 120.0, 208.4, 172.9, 182.8, 99.8, 26.3, 104.5, 251.5, 255.6, 282.4, 282.4, 234.7, 76.9, 110.3]
```

Daily calls rose about 5x on 11-23, and the event pipeline fell behind first. On 11-30
concurrent calls tripled, from about 680 to 1,750-2,300 active dialogs, and CPU saturated on every
node. On 12-02 and 12-03 the cluster carried up to about 2,950 concurrent calls on 80 vCPUs at up to
70% CPU. On the morning of 12-07 it carried 3,190 concurrent calls on 112 vCPUs, also at 70% CPU, and
an eighth node brought the cluster to 128 vCPUs.

Customers left over failures. After the outages and high failure rates of 11-23 to 11-25, the
number of businesses placing calls fell from 58 to 19 on 11-26. It recovered to 54 by 12-03, 93
by 12-06, and 108 on 12-07. Daily tickets fell to 6 and 15 on 12-05 and 12-06, then rose to 109 by
midday on 12-07, mostly from the shared-memory incident described below.

## Evidence sources

Simulated customers open a support ticket about a minute after something fails for them, with a
subject such as "No audio or wrong audio on calls" or "Voicemail missing on the website". A burst of
tickets with one subject told us which path to investigate, and these sources located the cause:

- Metrics in VictoriaMetrics and Grafana: per-node CPU and CPU pressure, pod restarts and OOM kills,
  Kamailio dialog, transaction, and shared-memory counters, PostgreSQL transaction duration and
  lock waits, RabbitMQ queue depths, database size.
- SIP and RTCP captures in Homer, which show every message of a call, so a lost packet can be told
  apart from a wrong reply.
- Logs in VictoriaLogs: Kamailio errors and RTPEngine's per-call packet statistics.
- `perf` profiles of RTPEngine and FreeSWITCH, and samples of `pg_stat_activity` and
  `pg_stat_user_tables` to find hot queries.
- Backlog counts: unpublished outbox rows, files in each FreeSWITCH node's spool, and the delay
  between a call starting and its recording or history row appearing.

## Bottlenecks and fixes

### SIP signaling (Kamailio)

| Evidence                                                                                                                                                                                                     | Change                                                                                                                          | Effect                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Calls stuck and new calls failing; logs showed "could not allocate shared memory". The 32 MiB pool was full, so Kamailio dropped requests, including BYEs, and FreeSWITCH held the orphaned calls for hours. | Shared memory 32 -> 128 MiB; dialogs expire at 6 h; FreeSWITCH hangs up legs after 2 min without RTP (#60).                     | Stuck calls stopped.                                       |
| Edge held ~670 TLS connections, only 379 belonging to live registrations; shared memory full again, TLS handshakes failing.                                                                                  | Close idle connections after one registration interval (660 s instead of 3,605 s), cap TLS buffers, 512 MiB pool (#72).         | Shared-memory errors stopped.                              |
| 65% of new INVITEs got their first reply after more than 1 s; the 5060 socket dropped ~260k packets in 40 min. Both UDP workers were blocked waiting on a CPU-starved RTPEngine (~130 ms average replies).   | 8 UDP workers on 5060; keep the virtual IP off the FreeSWITCH node (#78). Then move media off the edge entirely (next section). | SIP stopped waiting on media CPU.                          |
| Bursts of failed holds and 480s, each after one "timeout waiting reply from RTPEngine". A capture showed ~0.4% of control packets lost between VMs; two losses in a row disabled an RTPEngine for 60 s.      | Retry every 300 ms up to 5 times; recheck a disabled instance after 10 s (#103).                                                | One lost packet no longer fails every call on that node.   |
| "No audio" tickets traced in Homer to lost 200 OK or ACK packets whose retransmissions Kamailio silently dropped (1 of ~60 relayed in a 40 s window).                                                        | Relay 2xx retransmissions (#109).                                                                                               | Calls survive a single lost 200 OK.                        |
| Homer timing: holds and resumes took ~270-300 ms at p50 against ~16 ms for other re-INVITEs. FreeSWITCH sleeps 250 ms in its hold code, a 2008 workaround for hold music starting late.                      | Patch out the sleep and wait for the music to start instead; a VM test requires answers within 200 ms (#136).                   | Hold and resume latency no longer includes a fixed 250 ms. |
| 12-02: TLS phones refused with "maximum number of connections exceeded: 1024/1024"; every TLS phone holds its own connection.                                                                                | Limit 2048 (shared memory used ~150 MiB of 512 MiB at 1024), and make it changeable without a restart (#140).                   | TLS registrations accepted again.                          |

### Media (RTPEngine)

Most simulated phones support one codec each (PCMU, PCMA, G.729, G.723.1, or Opus), so most calls
between two phones are transcoded, and every transcoded call costs RTPEngine CPU for its whole
duration.

| Evidence                                                                                                                            | Change                                                                                                                                            | Effect                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| All media went through the one node holding the SIP virtual IP; it sat at ~98% CPU with RTPEngine using ~6 cores for ~960 sessions. | RTPEngine on every node with its own floating IP; Kamailio picks one by a hash of the Call-ID (#86). Added cluster-5 and resized two nodes (#87). | Cluster CPU went from ~75% to ~30% busy at the same load.                             |
| `perf` on four media nodes: Opus encoding 7-15% of RTPEngine CPU at libopus's default complexity 10, for 8 kHz audio.               | Opus complexity 1 (#91).                                                                                                                          | ~37% less CPU in an Opus transcoding benchmark.                                       |
| Profile at ~10k packets/s: 42% of RTPEngine CPU in the kernel; 52% of packets on sessions needing no transcoding.                   | Forward untranscoded streams in the kernel with RTPEngine's nftables module (#122).                                                               | Estimated 20-25% less RTPEngine CPU; not yet measured.                                |
| 11-30: 3x concurrent calls; five 8-vCPU nodes pinned at 35-37 of 40 cores.                                                          | Two 16-vCPU nodes; RTPEngine selection weighted by node size (#121).                                                                              | 12-01 peak at 62% CPU with headroom.                                                  |
| 12-02: cluster-4, an 8-vCPU node running the standby edge, RTPEngine, and FreeSWITCH, hit 91% CPU with load average 550.            | Moved FreeSWITCH to the 16-vCPU nodes; resized cluster-5 to 16 vCPUs.                                                                             | cluster-4 fell to 55%.                                                                |
| 12-07: a traffic increase expected on Monday 12-07.                                                                                 | Resized cluster-1 to cluster-4 to 16 vCPUs one node at a time, and gave every RTPEngine an equal share (#144).                                    | 112 vCPUs in total. The 12-07 morning peak of 3,190 concurrent calls used 78 of them. |

### Feature calls (FreeSWITCH)

| Evidence                                                                                                                      | Change                                                                                                                   | Effect                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| One FreeSWITCH process was OOM-killed at 2 GiB and hit its 1,000-session cap. Every deploy dropped all DID and feature calls. | 4 GiB, 1,500 sessions (#86); then three instances on separate nodes, least-loaded selection, draining on rollout (#101). | Capacity tripled; deploys no longer drop calls.                                                                                           |
| 12-07: FreeSWITCH nodes at 75-82% CPU as load stepped up each hour; one instance reached its 1,500-session cap.               | Added cluster-8 as an agent, media, and FreeSWITCH node; four FreeSWITCH instances (#145).                               | 128 vCPUs. By 12:00 ET cluster-8 and the nodes without FreeSWITCH peaked at 50-64% CPU, but cluster-2 and cluster-3 still reached 93-94%. |
| Every dialplan step resolved Telephony through CoreDNS on another node, over a network losing ~1% of packets.                 | NodeLocal DNSCache on every node (#43); immutable media cached for a day (#108).                                         | Fewer dialplan stalls and failed greetings.                                                                                               |

### Event pipeline (outbox, RabbitMQ, consumers)

Every call produces several legs, and Calls/media and Billing each consume an event per leg. This
path fell behind first, at 23k legs/hour on 11-23.

| Evidence                                                                                                                                        | Change                                                                                                                            | Effect                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 41k unpublished `call.leg.ended` rows, oldest 2 hours, growing 330/min. The publisher sent one row per transaction and waited for each confirm. | Publish up to 100 rows per batch and await confirms together (#68).                                                               | Backlog cleared (throughput not recorded).                   |
| Consumers 52k and 67k messages behind, draining at 12-16/s. Each event paid for its own replicated commit.                                      | Consume up to 100 events per transaction, prefetch 200 (#71); skip the inbox where consumers deduplicate by their own keys (#69). | Queues drained (rate not recorded).                          |
| Outbox and inbox tables held ~1.9M rows (~850 MB, about 45% of a 1.9 GB database).                                                              | Keep published rows 10 min and inbox IDs 1 day (#82).                                                                             | Outbox ~914k -> ~13k rows.                                   |
| 11-30: billing rated ~850 legs/min, about peak traffic; after the outage it fell 78k messages behind and stopped pricing calls for 2 hours.     | Three billing replicas (#125).                                                                                                    | ~1,700 legs/min, about twice peak.                           |
| 84% of billing's usage rows were free legs (internal, unanswered); the database grew ~1 GB/day.                                                 | Route free legs past Billing (#127).                                                                                              | Leg messages per leg 3 -> ~1.6; expected growth ~0.4 GB/day. |

### Database (PostgreSQL)

| Evidence                                                                                                                                                                 | Change                                                                          | Effect                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------ |
| List queries (call history, recordings, voicemail, tickets) sorted every row of a business: `DESC NULLS LAST` indexes did not match `ORDER BY ... DESC`.                 | Ascending indexes Postgres can scan backward (#82).                             | Lists read one page from the index instead of sorting. |
| Nightly renewals for accounts with 174k-238k legs held the account lock ~280-400 s while itemizing; requests piled up in the 5-connection pool and Billing went unready. | Short close plus chunked itemization outside the lock; 2 s lock timeout (#115). | Renewals stopped blocking the API.                     |
| Billing OOM-killed four times in a day loading 238k-line invoices.                                                                                                       | Page invoice lines, 100 at a time (#113).                                       | Memory stays flat.                                     |
| After a failover, ~1,800 read IOPS on the primary and timeouts on call authorization: 128 MB shared buffers and a 1 GiB limit for a 4 GB database.                       | 1 GB shared buffers, 4 GiB limit (#126).                                        | Read IOPS ~0; timeouts stopped.                        |

### Media storage (spool, Calls/media, Garage)

| Evidence                                                                                                                                                                                                                                 | Change                                                                                                                                                                         | Effect                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Recordings arrived 40-45 min late: each FreeSWITCH node uploaded one at a time (~7/min vs ~17/min arriving), and uploads held a database connection for the whole transfer.                                                              | 6 uploads at a time per node; stream before the transaction; pool 20, two replicas (#107).                                                                                     | Upload lag cleared.                           |
| A week of WAV recordings (~21 GB/day) would outgrow the 150 GB volumes.                                                                                                                                                                  | Store as Opus at ~15% of the size, serve as WAV (#111).                                                                                                                        | Storage fits retention.                       |
| 12-01: Garage at 256 MiB could not cache its metadata; its volume hit the ~770 IOPS cap and uploads stopped for ~5 hours.                                                                                                                | 1 GiB request, 4 GiB limit (#129).                                                                                                                                             | Uploads resumed.                              |
| Voicemail reached the website ~4.5 h late because it waited behind the recordings backlog.                                                                                                                                               | Each spool route drains independently; retry timeouts (#124, #130).                                                                                                            | Voicemail no longer waits on recordings.      |
| 12-02 to 12-04: Garage volumes 95-97% full, and the cloud refused to grow them further. 68k recordings (234 GB as WAV) had never been re-encoded, and the sweeper deleted at most 1,200 expired objects an hour against 2,000+ expiring. | Volumes grown to 200 GiB (#140); Calls/media scaled to 5 replicas to run more encoders; Opus at complexity 0, ~55% less CPU per recording; sweep until nothing is left (#143). | Garage fell from 96-97% to 67% full by 12-07. |

### API

| Evidence                                                                           | Change                                             | Effect                                 |
| ---------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------- |
| Logins rejected with 429: only two argon2 hashes could run at once, with no queue. | Hash up to one per core and queue up to 100 (#62). | Concurrent logins succeed.             |
| Each request called Identity and Billing for session and payment checks.           | Cache successful checks for 10 s (#41).            | Fewer cross-service calls per request. |

## Interactions between components

The components share CPU, disks, the network, and one database, so a slowdown in one component
often shows up as a failure in another.

- **Media and signaling.** Kamailio blocks a worker while it waits for RTPEngine. When transcoding
  saturated a node, SIP packets queued behind those workers, and phones timed out and retransmitted,
  which added SIP load (#78). Moving media off the signaling node and across all nodes fixed both.
- **Recording uploads and the API.** When recordings arrived late, the grader paged through every
  page of recordings looking for new ones. Those requests used the same five database connections
  as uploads and event consumers, so uploads fell further behind (#107).
- **Per-call invoices.** The specification requires every call on the invoice. Per-call volume
  therefore became long transactions at renewal (#115), large invoice responses (#113), and database
  growth (#127). Each fix kept the per-call lines and moved the work out of a lock or into pages.
- **Storage and disks.** On 11-30, CPU starvation stalled Garage, and FreeSWITCH spooled recordings
  to local disk (4,100 files, 13 GB on one node) until the 32 GB root disks filled. Kubernetes then
  evicted FreeSWITCH and the PostgreSQL primary, and every service crash-looped until Postgres failed
  over. We grew the disks to 64 GB, added two nodes, and later gave Garage enough memory (#121,
  #129).
- **Event volume and database size.** Each leg was written to the outbox, two inboxes, call
  history, and billing. Batching cut the number of commits, and routing free legs past Billing cut
  the rows written per leg.
- **Database failover.** On 12-02 a node reboot moved the Postgres primary, and CloudNativePG
  promoted a replica in about 20 s. Every service kept its pooled connections to the old address and
  hung for about 15.5 minutes until the kernel closed them, while their readiness probes kept
  passing. Calls fell from about 120 legs/min to 5 for 16 minutes because Telephony could not
  authorize calls or accept call records.
- **Edge shared memory.** On 12-07 at 11:34 ET, Kamailio's requests to Telephony and Postgres
  started timing out. TLS work queued behind them and filled Kamailio's 512 MiB of shared memory, so
  it could not create transactions or reach RTPEngine. Active calls fell from 2,900 to 460 in two
  minutes, and both Telephony pods ran out of heap at the same time. We doubled shared memory and
  raised Telephony's memory limit (#147). The Postgres slowdown that started it is not yet explained;
  its volume is 60-88% busy at all times.
- **Billing outages.** Telephony authorizes calls from a local copy of Billing's account policy, so
  Billing outages caused API errors and never dropped calls.

## Remaining limits and tradeoffs

- **CPU efficiency.** On 12-01 FreeSWITCH handled ~110-130 calls per core, spending ~60% of its CPU
  in the kernel relaying packets, and calls bridged through it are transcoded twice. RTPEngine
  handled ~120 sessions per core. The node running both FreeSWITCH and RTPEngine (cluster-3) was the
  hotspot at 88% busy.
- **Network loss.** About 0.4-1% of packets between VMs are lost. Retries cover most of it, but a
  call's media still depends on the path to the node it was assigned to.
- **Edge failover.** When the node holding the SIP virtual IP fails, calls set up in the last 5 s
  are lost, and calls whose media ran through that node lose audio.
- **Dead database connections.** Services do not detect pooled connections to a failed Postgres
  primary, so a 20 s failover becomes a ~16-minute outage. A query timeout that drops the
  connection, or a readiness check that queries the database with a timeout, would fix it.
- **Post-dial delay through FreeSWITCH.** A direct extension call rings in ~15 ms; a call through
  FreeSWITCH takes ~100 ms at p50 and up to ~260 ms at p95, mostly in dialplan requests to Telephony.
  #139 answers a DID call with one dialplan request instead of three. At the edge, DID calls from
  07:00 to 08:00 UTC went from 89 ms p50 / 103 ms p95 on 12-06 to 72 ms / 87 ms on 12-07; the
  grader's p95 fell from ~200 ms to ~180 ms.
- **Recording backlog.** After a storage outage, recordings drain only about twice as fast as they
  arrive, and we have not found what limits the rate.
- **Database growth.** After the free-leg change the database still grew ~0.5-0.7 GB/day on busy
  days (12-01 to 12-05), above the ~0.4 GB/day we expected. At 8.1 GB on 12-06 it was close to its
  10 GiB volumes, which we grew online to 12 GiB on 12-07 (#144).
- **Consistency.** At-least-once events mean call history and charges can lag a call by seconds to
  minutes under load. Kamailio writes dialogs to the database every 5 s instead of synchronously,
  because synchronous writes added ~165 ms to every answer (#85).
