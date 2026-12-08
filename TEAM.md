# Team process and contributions

Team: Isaac Samsky (`ibsamsky`), Hyeseong Bak (`solidify-d`, commits as `Solidify-C`), and Aidan Le
(`sadneo`).

## Goals

We set four goals in our meetings before go-live:

1. Every feature in the specification working, bugs allowed, by go-live (2026-11-13 04:00 ET) or
   sooner, so the simulated customers could start using the system early.
2. Several nodes and replicas from the start instead of one server, so load could be spread and a
   node could fail without an outage.
3. Everything built with Nix and real SIP tested in VMs before deploying, so a passing local check
   predicts a working deploy.
4. After go-live, support tickets and outages first, since customers leave over failed calls,
   missing audio, and API errors.

## Process

We used Discord for planning, design discussion, incident response, and review requests. Before
go-live we held four meetings to research the stack, divide the work, and check progress. After
go-live we held no meetings and coordinated on Discord as problems came up.

On 2026-11-09 we split the system into services and gave each an owner (table below). Ownership
guided the first week. After go-live it relaxed, and whoever was available fixed whatever was
failing.

Changes went through pull requests. We encouraged having at least one other person look over each
change but did not require it, so incident fixes could ship quickly. CI ran lint, type checks, unit
and integration tests, and NixOS VM tests on every pull request.

Before go-live we tracked progress against the go-live date in meetings and on Discord, without an
issue tracker. After go-live, support tickets and the monitoring dashboards were the task list: each
burst of tickets led to an investigation and usually a pull request.

### Service ownership (2026-11-09)

| Area                | Owner              |
| ------------------- | ------------------ |
| Identity            | Aidan              |
| PBX configuration   | Isaac              |
| Number provisioning | Hyeseong           |
| Billing             | Hyeseong           |
| Telephony runtime   | Isaac              |
| Calls and media     | Aidan              |
| Support tickets     | Hyeseong and Aidan |
| Platform (Nix, k3s) | Isaac and Aidan    |

## Milestones

Go-live was the only milestone with an explicit target date. The other completion dates come from
the commits or merged pull requests that finished them.

| Milestone                                                                | Target             | Completed                                                        |
| ------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------- |
| Research the SIP stack; choose Kamailio + RTPEngine + FreeSWITCH         | -                  | 10-27                                                            |
| Build tooling: Nix flake, FreeSWITCH VM test, CI cache                   | -                  | 11-03                                                            |
| Prototypes: full demo stack, first frontend                              | -                  | 11-04 to 11-08                                                   |
| Service architecture and ownership split                                 | -                  | 11-09                                                            |
| Cluster deploy (k3s on NixOS with Colmena)                               | -                  | 11-11 (#3)                                                       |
| Telephony on the cluster; billing, provisioning, tickets, media services | -                  | 11-13 (#4-#20)                                                   |
| **Go-live: all features working, bugs allowed**                          | **11-13 04:00 ET** | **API working 11-14 ~10:00 ET; first customers 11-15 ~03:30 ET** |
| Replicated SIP edge and Telephony                                        | -                  | 11-19 (#47)                                                      |
| Monitoring: metrics, then logs and SIP capture                           | -                  | 11-20 (#54), 11-25 (#79)                                         |
| Handle the 5x load increase (event batching, media on every node)        | -                  | 11-23 to 11-27                                                   |
| Handle the 3x concurrency increase and 11-30 outage                      | -                  | 11-30 to 12-01                                                   |
| Peak load: connection limits, hold latency, storage capacity             | -                  | 12-02 to 12-04 (#136, #140, #143)                                |
| All nodes at 16 vCPUs, and an eighth node, before Monday traffic         | 12-07              | 12-07 (#144, #145)                                               |
| Final documentation                                                      | 12-07              | 12-07                                                            |

We missed go-live by about a day. The API was working by 11-14 10:00. Customers arrived later
still, at 11-15 03:30, because of a bug in the course's API adapter. It kept using an old version
of our API description instead of the new versions we submitted.

## Contributions

Pull request counts are merged PRs as of 12-07.

### Isaac Samsky

- Responsibilities: SIP and media (Kamailio, RTPEngine, FreeSWITCH), the Telephony and PBX
  services, platform and deployment, production operations.
- Leadership: Researched Kamailio, FreeSWITCH, and Asterisk and proposed the SIP architecture;
  chose the TypeScript stack (Hono, oRPC, Drizzle, React with TanStack). Led incident response and
  most production fixes after go-live.
- Major contributions (100 PRs):
  - Nix flake, build tooling, and NixOS/k3s/Colmena deployment (#3), CI and image publishing.
  - Telephony on the cluster (#6); call features through FreeSWITCH: forwarding, ring groups, IVR
    (#17), DID routing (#24), business hours and blocklists (#26), outbound PSTN calls and transfers
    (#31).
  - Replicated, highly available SIP edge (#47, #85), RTPEngine on every node (#86), kernel
    forwarding (#122), the cluster expansions (#87, #121, #144, #145).
  - The scaling work in [SCALING.md](SCALING.md): event batching (#68, #69, #71), Kamailio memory
    and connection limits (#60, #72), billing renewals and invoices (#113, #115), recording
    storage (#107, #111), database tuning (#82, #126), free-leg routing (#127), Kamailio's TLS connection
    limit (#140), Garage capacity (#143), and a single dialplan request for DID calls (#139).
  - Hold and resume latency: a FreeSWITCH patch removing a 250 ms sleep (#136).
  - Test infrastructure: VM tests, integration-test speedups, property-based tests (#128).

### Hyeseong Bak

- Responsibilities: Billing, number provisioning, database schema.
- Major contributions (16 PRs):
  - The first end-to-end demo stack (11-04 to 11-05): a single working prototype of most of the
    spec, agreed as the team's starting point. Kamailio, RTPEngine, and FreeSWITCH images; call
    features (forwarding, ring groups, IVR, voicemail); rating and billing; Stripe and DIDWW
    clients; an operator dashboard; and SIPp end-to-end tests. The later service split rebuilt it as
    separate services.
  - Billing service: call-leg rating with exact decimals, price list, billing periods, proration
    (#1, #4); recurring payments and paid number provisioning (#12); renewal policy, entitlements,
    and recovery (#19); extension capacity, payment authentication, and retry backoff (#27).
  - Provisioning service with number search (#10).
  - Customer dashboard: billing and phone-number pages, call-log search, a WebRTC softphone, and
    support tickets (#22).
  - OpenAPI descriptions for every field, needed for the grading adapter.
  - Operator flash sales and revenue forecast (#46, #48, restored in #141); concurrent login
    hashing (#62); extension attribution across forwarding and voicemail (#112); external callers
    stored in E.164 (#137).
- Reviews: 19 pull request reviews, the most on the team.

### Aidan Le

- Responsibilities: Calls and media, the website, identity, observability.
- Leadership: Proposed running the system on Kubernetes (k3s); shared the Nix work with Isaac.
- Major contributions (17 PRs):
  - Docker Compose development stack (#2, #16).
  - Website migration to Ant Design (#7).
  - Card onboarding (#11), support tickets and the operator dashboard (#13).
  - Calls/media service: call history, CDR capture, recordings, voicemail, and media pages (#15,
    #20); dedicated Garage volumes (#18).
  - Operator pricing console with competitor comparison (#33); automated operator password updates
    (#34).
  - Observability: VictoriaMetrics and Grafana (#54), dashboards, VictoriaLogs, and Homer SIP capture
    (#79).
  - Three load-balanced FreeSWITCH instances and SIP first-reply metrics (#101), CDR import and
    billing resilience fixes (#97, #98).
  - Self-hosted CI runner and staging environment (#117, #119).

## Reflection

- Kubernetes caused some hiccups initially, but ended up being very useful for scale-out.
  - Isaac: Automatic bin-packing and scheduling across N homogeneous nodes is really nice. Flannel
    and CoreDNS were annoying to debug, especially with high packet loss. I don't think I would
    choose Docker/Ansible for a long-lived cluster ever again.
- Splitting into services early let three people build in parallel during the week before go-live,
  but the go-live target was too tight for integration: the API worked a day late.
  - Isaac: I wanted to have a lot of oversight over what tools/stack the team was using, so the MVP
    came fairly late. We also didn't have much time to iterate between the spec being posted and
    go-live.
- One person built the whole demo as a monolith, which made both the move to microservices and
  sharing the code with the team harder than splitting the work would have been.
  - Hyeseong: Reworking the monolith demo into separate services was complex, and because I had
    built all of it alone, getting the rest of the team to fully understand that code took real
    effort. Next time, even under time pressure, I think dividing the parts across people from the
    demo stage would be better for both speed and the result than having one person own the whole
    demo.
- Collaboration was best when we were all working together and communicating more often.
- We lost customers to failures we could have planned for. After the failures of 11-23 to 11-25,
  businesses placing calls fell from 58 to 19 in a day. The count recovered to 54 by 12-03 once the
  causes were fixed, but adding capacity ahead of the load would have kept those customers.
  - Isaac: Adding more compute than we needed at first probably would have prevented many of our
    outages, but money was fairly tight until we switched to prepaid billing.
- Holding no meetings after go-live and relaxing ownership meant one person carried most incident
  work. A rotation or a shared on-call checklist would have spread that load.
  - Aidan: On-call alerts arrived in a PR way too late into the project's lifetime, to the point
    where it didn't matter.
- Monitoring arrived a week after go-live. Earlier dashboards would have shown the 11-23 load
  increase before customers did.
