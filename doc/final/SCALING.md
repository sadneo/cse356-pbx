# Scaling and load handling

The course's simulated customers started calling on 2026-11-15. Over the next two weeks call volume
grew more than a hundredfold, and nearly every part of the system became the bottleneck at some
point. This document describes the load, how we found each bottleneck, what we changed, and how the
parts of the system interact under load. PR numbers refer to this repository's pull requests,
where the full measurements are recorded.

## The load

Daily figures in US Eastern time. Calls, signups, and tickets come from the production database;
CPU comes from VictoriaMetrics, which keeps 14 days and was installed on 11-20.

| Day   |   Calls | Businesses with calls | Support tickets | Peak busy cores / total | Database size |
| ----- | ------: | --------------------: | --------------: | ----------------------: | ------------: |
| 11-15 |   1,917 |                     7 |               4 |                       - |             - |
| 11-16 |  15,667 |                     4 |              16 |                       - |             - |
| 11-18 |   4,958 |                    17 |              22 |                       - |             - |
| 11-20 |   8,540 |                    30 |              13 |                  7 / 16 |        0.5 GB |
| 11-22 |  23,131 |                    48 |              21 |                  8 / 16 |        0.7 GB |
| 11-23 | 120,015 |                    51 |             105 |                 12 / 16 |        1.2 GB |
| 11-24 | 208,352 |                    52 |             121 |                 17 / 24 |        2.1 GB |
| 11-25 | 172,911 |                    58 |              97 |                 26 / 40 |        1.9 GB |
| 11-26 | 182,820 |                    19 |              69 |                 32 / 40 |        2.5 GB |
| 11-27 |  99,760 |                    24 |              47 |                 32 / 40 |        3.1 GB |
| 11-28 |  26,325 |                    23 |              22 |                 19 / 40 |        3.2 GB |
| 11-29 | 104,503 |                    28 |              33 |                 26 / 40 |        3.7 GB |
| 11-30 | 251,481 |                    28 |              98 |                 55 / 72 |        4.7 GB |
| 12-01 | 255,628 |                    35 |              63 |                 52 / 72 |        5.5 GB |
| 12-02 | 282,392 |                    52 |              47 |                 56 / 80 |        6.2 GB |
| 12-03 | 282,399 |                    54 |              22 |                 58 / 80 |        6.8 GB |
| 12-04 | 234,719 |                    76 |              49 |                 53 / 80 |        7.3 GB |
| 12-05 |  76,932 |                    65 |               6 |                 28 / 80 |        7.9 GB |
| 12-06 | 110,347 |                    93 |              15 |                 33 / 80 |        8.1 GB |

```mermaid
xychart-beta
  title "Calls per day (thousands, US Eastern)"
  x-axis ["11-15", "11-16", "11-17", "11-18", "11-19", "11-20", "11-21", "11-22", "11-23", "11-24", "11-25", "11-26", "11-27", "11-28", "11-29", "11-30", "12-01", "12-02", "12-03", "12-04", "12-05", "12-06"]
  y-axis "Calls (k)" 0 --> 300
  bar [1.9, 15.7, 10.0, 5.0, 6.1, 8.5, 14.3, 23.1, 120.0, 208.4, 172.9, 182.8, 99.8, 26.3, 104.5, 251.5, 255.6, 282.4, 282.4, 234.7, 76.9, 110.3]
```

Two jumps shaped the work: about 5x on 11-23, when the first per-call bottlenecks appeared, and about
3x in concurrent calls on 11-30 (from roughly 680 to 1,750-2,300 active dialogs), which saturated
CPU across the cluster. On 12-02 and 12-03 the cluster carried up to about 2,950 concurrent calls on
80 vCPUs, peaking near 70% CPU.

The businesses column shows what failures cost. After the outages and high failure rates of
11-23 to 11-25, the number of businesses placing calls fell from 58 to 19 on 11-26 as customers
left. Once the fixes below landed, it recovered to 54 by 12-03 and 93 by 12-06, while daily tickets fell to 6-15 on 12-05 and 12-06.

## How we found bottlenecks

Support tickets were the first signal. The simulated customers open a ticket about a minute after
something fails for them, with a category such as "no audio", "voicemail missing", or "call history
is wrong". A burst of one category told us which path to look at. We then used:

- **Metrics** (VictoriaMetrics, Grafana): per-node CPU and CPU pressure, pod restarts and OOM kills,
  Kamailio dialog, transaction, and shared-memory counters, PostgreSQL transaction duration and
  lock waits, RabbitMQ queue depths, database size.
- **SIP and RTCP capture** (Homer): the full message ladder for a Call-ID, to tell a lost packet from
  a wrong reply.
- **Logs** (VictoriaLogs): Kamailio errors, RTPEngine's per-call packet statistics.
- **Profiling**: `perf` on media and FreeSWITCH nodes; sampling `pg_stat_activity` and diffing
  `pg_stat_user_tables` for hot queries.
- **Queue and backlog counts**: unpublished outbox rows, spool directories on FreeSWITCH nodes, the
  gap between a call's start and its recording or history row appearing.

## Bottlenecks and changes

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

Most simulated phones support only one codec (PCMU, PCMA, G.729, G.723.1, or Opus), so most calls
between two phones must be transcoded, and transcoding costs CPU per call.

| Evidence                                                                                                                            | Change                                                                                                                                            | Effect                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| All media went through the one node holding the SIP virtual IP; it sat at ~98% CPU with RTPEngine using ~6 cores for ~960 sessions. | RTPEngine on every node with its own floating IP; Kamailio picks one by a hash of the Call-ID (#86). Added cluster-5 and resized two nodes (#87). | Cluster CPU went from ~75% to ~30% busy at the same load. |
| `perf` on four media nodes: Opus encoding 7-15% of RTPEngine CPU at libopus's default complexity 10, for 8 kHz audio.               | Opus complexity 1 (#91).                                                                                                                          | ~37% less CPU in an Opus transcoding benchmark.           |
| Profile at ~10k packets/s: 42% of RTPEngine CPU in the kernel; 52% of packets on sessions needing no transcoding.                   | Forward untranscoded streams in the kernel with RTPEngine's nftables module (#122).                                                               | Estimated 20-25% less RTPEngine CPU; not yet measured.    |
| 11-30: 3x concurrent calls; five 8-vCPU nodes pinned at 35-37 of 40 cores.                                                          | Two 16-vCPU nodes; RTPEngine selection weighted by node size (#121).                                                                              | 12-01 peak at 62% CPU with headroom.                      |
| 12-02: cluster-4, an 8-vCPU node running the standby edge, RTPEngine, and FreeSWITCH, hit 91% CPU with load average 550.            | Moved FreeSWITCH to the 16-vCPU nodes; resized cluster-5 to 16 vCPUs.                                                                             | cluster-4 fell to 55%.                                    |

### Feature calls (FreeSWITCH)

| Evidence                                                                                                                      | Change                                                                                                                   | Effect                                          |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| One FreeSWITCH process was OOM-killed at 2 GiB and hit its 1,000-session cap. Every deploy dropped all DID and feature calls. | 4 GiB, 1,500 sessions (#86); then three instances on separate nodes, least-loaded selection, draining on rollout (#101). | Capacity tripled; deploys no longer drop calls. |
| Every dialplan step resolved Telephony through CoreDNS on another node, over a network losing ~1% of packets.                 | NodeLocal DNSCache on every node (#43); immutable media cached for a day (#108).                                         | Fewer dialplan stalls and failed greetings.     |

### Event pipeline (outbox, RabbitMQ, consumers)

Every call produces several legs, and each leg is an event that Calls/media and Billing consume.
At 23k legs/hour on 11-23, this path fell behind first.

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

## How the parts affect each other

The components share CPU, disks, the network, and one database, so a slowdown in one moves
elsewhere:

- **Media CPU slows signaling.** Kamailio blocks a worker while it waits for RTPEngine. When
  transcoding saturated a node, SIP packets queued behind it and phones saw timeouts and
  retransmissions, which added more SIP load (#78). Separating media from the signaling node and
  spreading it across nodes fixed both.
- **Late media creates API load.** When recordings arrived late, the grader paged through every
  page of recordings looking for new ones. That traffic competed with uploads and event consumers
  for the same five database connections, which made uploads even later (#107).
- **Billing's design pushed load to billing time.** Itemizing every call on the invoice is required,
  so per-call volume turned into long transactions at renewal (#115), large responses (#113), and
  database growth (#127). Each fix kept the required output and moved the work out of a lock or into
  pages.
- **Storage stalls fill disks.** On 11-30, CPU starvation stalled Garage; FreeSWITCH spooled
  recordings locally (4,100 files, 13 GB on one node), which filled the 32 GB root disks. Kubernetes
  then evicted FreeSWITCH and the PostgreSQL primary, and every service crash-looped until Postgres
  failed over. We grew the disks to 64 GB, added two nodes, and later gave Garage enough memory
  (#121, #129).
- **Event volume drives database size.** Each leg was written to the outbox, two inboxes, call
  history, and billing. Batching cut the commit rate, and routing free legs past Billing cut the
  rows written per leg.
- **A database failover stalls every service.** On 12-02 a node reboot moved the Postgres primary,
  and CloudNativePG promoted a replica in about 20 s. Every service kept its pooled connections to
  the old address and hung until the kernel gave up on them about 15.5 minutes later; their
  readiness probes kept passing. Calls fell from ~120 legs/min to ~5 for 16 minutes, because
  Telephony could not authorize calls or accept call records.
- **Billing stays off the call path.** Telephony authorizes calls from a local projection of
  Billing's policy, so Billing's outages caused API errors but never dropped calls.

## Remaining limits and tradeoffs

- **CPU efficiency.** On 12-01 FreeSWITCH handled ~110-130 calls per core, spending ~60% of its CPU
  in the kernel relaying packets, and calls bridged through it are transcoded twice. RTPEngine
  handled ~120 sessions per core. The node running both FreeSWITCH and RTPEngine (cluster-3) was the
  hotspot at 88% busy.
- **Network loss.** About 0.4-1% of packets between VMs are lost. Retries hide most of it, but a call
  pinned to a node still depends on that node's path.
- **Failover.** A node holding the SIP virtual IP that fails loses dialogs set up in the last 5 s,
  and calls with media on a failed node lose audio.
- **Dead database connections.** Services do not detect pooled connections to a failed Postgres
  primary, so a 20 s failover becomes a ~16-minute outage. A query timeout that drops the
  connection, or a readiness check that queries the database with a timeout, would fix it.
- **Post-dial delay through FreeSWITCH.** A direct extension call rings in ~15 ms; a call through
  FreeSWITCH takes ~100 ms at p50 and up to ~260 ms at p95, mostly in dialplan requests to Telephony.
  #139 answers a DID call with one dialplan request instead of three; its effect is not yet measured.
- **Recording backlog.** After a storage outage, recordings drain only about twice as fast as they
  arrive, and we have not found the limit.
- **Database growth.** After the free-leg change the database still grew ~0.5-0.7 GB/day on busy
  days (12-01 to 12-05), above the ~0.4 GB/day we expected. It reached 8.1 GB on 10 GiB volumes on
  12-06.
- **Consistency.** At-least-once events mean call history and charges can lag a call by seconds to
  minutes under load. Kamailio writes dialogs to the database every 5 s instead of synchronously,
  because synchronous writes added ~165 ms to every answer (#85).
