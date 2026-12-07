# Team process and contributions

Team: Isaac Samsky (`ibsamsky`), Hyeseong Bak (`solidify-d`, commits as `Solidify-C`), and Aidan Le
(`sadneo`).

## Goals

[TODO: confirm how and when these were set; the draft assumes the meetings before go-live.] We
set four goals in our meetings before go-live:

1. **Feature-complete by go-live.** Every feature in the specification working, bugs allowed, by
   2026-11-13 04:00 ET, so the simulated customers could start using the system as early as
   possible.
2. **High availability and horizontal scale from the start.** Design for several nodes and replicas
   instead of one server, so load could be spread and a node could fail without an outage.
3. **Reproducible, tested deploys.** Build everything with Nix and test real SIP in VMs before
   deploying, so a passing check locally predicts a working deploy.
4. **Keep customers.** After go-live, treat support tickets and outages as the top priority, since
   customers leave over failed calls, missing audio, and API errors.

## How we worked

- **Communication.** Discord was the main channel for planning, design discussion, incident
  response, and review requests. We held at least four meetings before go-live to research the
  stack, divide the work, and check progress, and none after; from then on coordination happened
  on Discord as problems came up.
- **Dividing work.** On 2026-11-09 we split the system into services and assigned each an owner
  (below). Ownership guided the first week; after go-live it relaxed, and whoever was available
  fixed whatever was failing.
- **Code review.** Changes went through pull requests. Review was encouraged, with at least one other
  person looking over a change, but not required, so fixes during incidents could ship quickly. CI
  ran lint, type checks, unit and integration tests, and NixOS VM tests on every pull request.
- **Tracking progress.** We tracked progress against the go-live date in meetings and on Discord
  rather than in an issue tracker. After go-live, support tickets and the monitoring dashboards
  served as the task list: each burst of tickets became an investigation and usually a pull request.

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

The team set one explicit target date, go-live. The other milestones below are reconstructed from
the Git history; their completion dates are the dates of the commits or merged pull requests that
finished them.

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
| Final documentation                                                      | 12-07              | 12-07                                                            |

We missed go-live by about a day: the API was working by 11-14 10:00. Customers arrived later
still, at 11-15 03:30, because of a bug in the course's API adapter: it kept using an old version
of our API description instead of the new versions we submitted.

## Contributions

Pull request counts are merged PRs as of 12-07.

### Isaac Samsky

- **Responsibilities:** SIP and media (Kamailio, RTPEngine, FreeSWITCH), the Telephony and PBX
  services, platform and deployment, production operations.
- **Leadership:** Researched Kamailio, FreeSWITCH, and Asterisk and proposed the SIP architecture;
  chose the TypeScript stack (Hono, oRPC, Drizzle, React with TanStack). Led incident response and
  most production fixes after go-live.
- **Major contributions (94 PRs):**
  - Nix flake, build tooling, and NixOS/k3s/Colmena deployment (#3), CI and image publishing.
  - Telephony on the cluster (#6); call features through FreeSWITCH: forwarding, ring groups, IVR
    (#17), DID routing (#24), business hours and blocklists (#26), outbound PSTN calls and transfers
    (#31).
  - Replicated, highly available SIP edge (#47, #85), RTPEngine on every node (#86), kernel
    forwarding (#122), the cluster expansions (#87, #121).
  - The scaling work in [SCALING.md](SCALING.md): event batching (#68, #69, #71), Kamailio memory
    and connection limits (#60, #72), billing renewals and invoices (#113, #115), recording
    storage (#107, #111), database tuning (#82, #126), free-leg routing (#127), Kamailio's TLS connection
    limit (#140), and Garage capacity (#143), and a single dialplan request for DID calls (#139).
  - Hold and resume latency: a FreeSWITCH patch removing a 250 ms sleep (#136).
  - Test infrastructure: VM tests, integration-test speedups, property-based tests (#128).

### Hyeseong Bak

- **Responsibilities:** Billing, number provisioning, database schema.
- **Major contributions (16 PRs):**
  - The first end-to-end prototype (11-04): Kamailio, RTPEngine, and FreeSWITCH images, SIPp tests,
    a dashboard, Stripe and DIDWW clients.
  - Billing service: call-leg rating with exact decimals, price list, billing periods, proration
    (#1, #4); recurring payments and paid number provisioning (#12); renewal policy, entitlements,
    and recovery (#19); extension capacity, payment authentication, and retry backoff (#27).
  - Provisioning service with number search (#10).
  - Website billing and phone-number pages (#22).
  - OpenAPI descriptions for every field, needed for the grading adapter.
  - Operator flash sales and revenue forecast (#46, #48, restored in #141); concurrent login
    hashing (#62); extension attribution across forwarding and voicemail (#112); external callers
    stored in E.164 (#137).
- **Reviews:** reviewed more pull requests than anyone else (19 reviews).

### Aidan Le

- **Responsibilities:** Calls and media, the website, identity, observability.
- **Leadership:** Proposed running the system on Kubernetes (k3s); shared the Nix work with Isaac.
- **Major contributions (17 PRs):**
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

[TODO: each member adds a few sentences on what went well and what they would change. Draft
points from the history:]

- Splitting into services early let three people build in parallel during the week before go-live,
  but the go-live target was too tight for integration: the API worked a day late.
- Collaboration was best when we were all working together and communicating more often.
- Reliability decided whether customers stayed. After the failures of 11-23 to 11-25, the number of
  businesses placing calls fell from 58 to 19 in a day. Fixing the causes brought it back to 54
  by 12-03, but earlier capacity planning would have avoided the loss.
- Holding no meetings after go-live and relaxing ownership meant one person carried most incident
  work. A rotation or a shared on-call checklist would have spread that load.
- On-call alerts arrived in a PR way too late into the project's lifetime, to the point where it
  didn't matter.
- Monitoring arrived a week after go-live. Earlier dashboards would have shown the 11-23 load
  increase before customers did.
