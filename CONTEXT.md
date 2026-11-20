# Renewal pricing context

## Goal

Subscription renewals use prices effective when the new billing period starts. Mid-period
purchases use purchase-time prices, and usage uses event-time prices. Price changes apply
to existing customers from their next renewal.

## Branch and delivery

- Branch: `fix/renewal-period-pricing`, based on `origin/main`.
- Implementation commit: `fe7b8db`, pushed to `origin/fix/renewal-period-pricing`.
- Keep this file untracked and out of the commit for handoff.
- Do not deploy or change live billing data.
- Tests and `nix flake check` are deferred to CI at the user's request.
- `.github/workflows/ci.yaml` runs on main pushes, pull requests, or manual dispatch.
  A branch push alone does not trigger CI. Manual dispatch on this branch skips image publishing.

## Implementation

- `services/billing/src/cycles.ts` selects the historical regular price list at
  `nextBillingAt`, charges each renewing product at that price, and updates the item's
  stored unit price for its new coverage period. Late workers use boundary-time prices.
- Issued invoices and their retries keep their amounts. Existing paid periods and historical
  invoices remain unchanged; no migration or bulk repricing is needed.
- `services/billing/src/forecast.ts` caches historical price lookups by boundary inside its
  read-only snapshot and shares the renewal price lookup. Future boundaries use the latest
  known prices; existing overdue boundaries use historical prices. SQL timestamp comparisons
  preserve sub-millisecond ordering at the boundary.
- Purchase-time pricing, signup invoice price versions, and call event-time pricing already
  use the required timing rules and retain their existing implementations.
- Customer-facing pricing text, API field descriptions, operator sale text, and the billing
  README describe repricing at renewal.

## Scope decision

Flash sales retain their advertised first-period-only subscription discount. Renewals use
the regular price effective at the boundary, including boundaries inside a sale window.
Plan included extensions and minutes retain their existing behavior; the change concerns prices.
Future review should confirm this promotion scope against course policy if necessary.

## Regression coverage

`services/billing/test/policy.integration.test.ts` includes coverage for all six recurring
products, quantities, price increases and decreases, exact-boundary and sub-millisecond selection, delayed
workers, forecast/invoice agreement, an active sale at renewal, unchanged historical invoices,
and a declined payment retry retaining its original invoice amount. The small-balance forecast
fixture changes the catalog price rather than relying on a saved subscription price.

## Validation

`nix fmt` and `git diff --check` completed. Local tests and flake checks remain deferred.
CI was manually dispatched for the branch:
https://github.com/sadneo/cse356-pbx/actions/runs/44388557679
Its result has not been checked.
Review the pushed branch's CI results before merging. Live-cluster forecasts remain based on
deployed code until a separate deployment.
