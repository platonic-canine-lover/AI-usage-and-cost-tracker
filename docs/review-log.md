# Review log

This repository was built in one day, 16 October 2026, as a series of
commits, each one a response to an independent code review of the previous
state. The reviewer inspected the code and tests but could not run them;
every commit below was verified locally (typecheck, lint, 73 tests against
Postgres 16) before it was handed back. The log is here because the
corrections say more about the engineering than the first draft does.

## Commit 1: first build

Schema with forced row-level security per team and `security_invoker`
views; a ten-case isolation test run as the `authenticated` role with JWT
claims the way PostgREST does it; importers for the Anthropic and OpenAI
usage APIs; pricing from a config file; weekly cap and seat-use reports;
CI on local Supabase and plain Postgres 15/16/17.

## Review 1 → commit 2

| Finding | Severity | Fix |
| --- | --- | --- |
| Upsert key `(provider, external_id)` crossed team boundaries: a second team importing the same record silently updated the first team's row | High | A record belongs to exactly one team. Pre-check raises `CrossTeamConflictError` and rolls back; the upsert carries `WHERE usage_events.team_id = excluded.team_id` so a concurrent import cannot re-home a row. Both tested, including a simulated race. |
| Importers accepted a page with `has_more: true`, so a partial export looked complete | High | Rejected unless `--allow-partial`. |
| Pricing used float arithmetic before storing integers; no provenance | High | BigInt arithmetic; `pricing_version` stamped on every row (migration 000400). |
| Seat report clamped idle seats to zero and hid unmapped users | Medium | Attribution coverage, unattributed spend and `over_subscribed` added. |
| No validation of team ids, budgets, windows; reports implied live control | Medium | Validated; README states reports are retrospective and has a "what this is and is not" table. |

## Review 2 → commit 3

| Finding | Severity | Fix |
| --- | --- | --- |
| Anthropic cache-write tokens were folded into input and priced at the input rate, understating cost | High | Five token categories stored and priced separately (migration 000500). A category with tokens but no configured rate fails the import. A test shows the understatement the reviewer predicted ($9.75 vs $6.00 on 2M cache-write tokens). |
| Pagination check accepted a final page with `has_more` omitted | Medium | `has_more` required on every page; non-final pages need `true` plus a cursor; the final page needs `false` and no cursor. |
| "Integer-only" pricing still parsed prices through JavaScript numbers | Medium | Prices parse from decimal text into integer pico-USD per token; six decimal places supported, more rejected; tests at the smallest increment and the half-up boundary. |
| Monthly seat cost counted a seat active for one day at full price | Medium | Both full-month and day-prorated figures, documented as estimates. |
| A reused version label could make a historical cost unreproducible | Low | Content hash stamped on rows; `pricing_snapshots` keeps every configuration. |

## Commit 4: local-model comparison

`report local` compares a month's cloud token volume with running the same
volume on a local model on a machine you own: wall-clock time, utilisation,
energy, amortised hardware, memory fit, benchmark parity. Every figure in
the alternatives file carries a basis (`measured`, `estimate`, `spec`) and a
source; the report prints the basis and warns when anything is unmeasured.

## Review 3 → commit 5

| Finding | Fix |
| --- | --- |
| No human time: a local model can be cheap per token and expensive per finished task | `task_outcomes` table and `cli task record` (review minutes, retries, accepted/rejected) for cloud and local models; the report prices review time per attempt and per accepted result, local beside cloud, marked recorded / assumed / none, never folded into machine time. |
| Memory check compared weights alone against RAM | KV cache sized for the working context plus runtime overhead when figures are supplied; otherwise "weights fit; full-context feasibility unverified". |
| Current, incomplete month compared against full-month local costs; "3 months" returned 4 | Completed months only by default; `--include-current` labels the current month MONTH-TO-DATE and scales hours, idle energy and hardware share to elapsed days. |

## Review 4 → commits 6 and 7

| Finding | Fix |
| --- | --- |
| One hourly rate is not a universal value for human time | `human.rates`: named rates in USD, GBP or EUR with a sourced FX figure. Example carries the UK National Living Wage (£12.71 from April 2026, GOV.UK) and a user-supplied £17/h engineer figure flagged as unverified. |
| Machine and human costs were shown separately, leaving the reader to add them | `TOTAL` line: estimated cost per accepted result, machine plus human, cloud vs local (dedicated and shared), computed only when the month's cloud tasks were recorded and both sides have review data, with every assumption listed beside the figure. |

## Review 5 → commit 8

| Finding | Fix |
| --- | --- |
| `combinedCost()` divided the month's cloud spend by the task outcomes recorded that month, which is only valid if those records are the whole workload; five representative tasks do not license dividing the bill by five | `workload_attestations` table (migration 000700) and `cli task attest --month --complete`: an explicit, per team/provider/model/month statement that the recorded outcomes cover the full workload. Without it the TOTAL is suppressed and the report lists what is missing; the attestation text appears in the figure's basis. Withdrawable with `--incomplete`. |

## Review 6 → commit 9

| Finding | Change |
| --- | --- |
| The pricing file had one rate per model, but Anthropic's usage export carries `service_tier` and `context_window`, and the importer only used them to build the row id. Haiku 5.5 charges five times as much per token above 100,000 tokens and batch requests are half price, so long prompts were priced at a fifth of their cost and batch at double. | Pricing is now a function of (model, context bucket, service tier). A model entry may carry `long_context` (a second rate set from a token threshold) and `service_tiers` (multipliers). Rows store `service_tier`, `context_window` and a `pricing_note` (migration 000800). An export not grouped by those fields is refused for a tiered model unless `--allow-ungrouped`, which prices at the base rate and flags the rows. A tier with no multiplier fails the import, so batch is never silently priced at full rate. |
| The export's context buckets (`0-200k`, `200k-1M`) do not line up with Haiku 5.5's 100k price break. | `200k-1M` gets the long-context rates. `0-200k` is priced at the base rate and the row's `pricing_note` says prompts over 100k inside it are under-priced. The import summary counts flagged rows. The gap cannot be closed from the usage export, and the README says so rather than rounding it off. |

The reviewer also raised the model id `claude-haiku-5-5`. It is current; the
reviewer's model list was out of date. The pricing example still names it.

## Review 7 (independent code scan) → commits 10 to 12

| Finding | Change |
| --- | --- |
| `idle_seats` was paid seats minus everyone with usage, seat or no seat. Two seat holders who never used the provider plus two people without seats who did reported 0 idle seats. | Migration 000900 counts per seat: a seat is idle when its holder generated no usage that month. New columns `active_seat_holders` and `active_users_without_seat`; `over_subscribed` now means someone used the provider without a seat. A test reproduces the two-holders, two-users case. |
| A month appeared only if it had usage or a seat started in it, so a seat paid for since July with no later usage vanished from August on, hiding exactly the waste the report is for. | Every month a seat is active, up to the current month, gets a row. A test checks July to September all appear and October does not once the seat ends. |
| The DB test harness truncated an existing schema without applying new migrations, so a local run could test a stale view and pass. CI always starts empty, so CI was unaffected. | The harness applies pending migrations whenever this project's runner owns the schema; a Supabase-applied schema is left to Supabase. |

| Model prices matched by prefix, so an unlisted `gpt-5-nano` was priced as `gpt-5` and `claude-opus-5-5-fast` as Opus, defeating the "unknown model fails" rule. | `findPrice` accepts an exact id, or a listed id plus a date suffix (`-20260601`, `-2026-06-01`) and nothing else; an exact key wins over a family key. Tests cover the sibling cases and that the import refuses them. |

| (found while checking CI for the above) The Supabase job installed CLI `latest`, which moved to 3.0.0 and rejects the `[inbucket]` config section, so the job failed on code that had not changed. | Config uses `[local_smtp]` (accepted by v2 and v3, checked locally against both); the CLI is pinned to 2.122.1 and is bumped deliberately. |

The shared fixture was itself the bug case: the one OpenAI seat is Alice's
but Carol did the work. The old test asserted "not over-subscribed"; it is
now one idle seat and one user without a seat.

## What was not done, on purpose

- No reconciliation against a real provider invoice. The README says so.
- No scheduled provider sync, live spend enforcement, alerts or dashboard.
  It is an internal reporting tool.
- The Mac mini throughput, KV-cache size and GBP/USD figures in the example
  are labelled placeholders until measured on the actual machine.

After commit 8 the reviewer's advice was to verify, measure and stop adding
features. That is the plan.

## Monthly health check (12 December 2026)

| Finding | Change |
| --- | --- |
| Two seat-report DB tests failed from 1 December with no code change. `seatUseReport` counted its window back from `now()`, so October 2026 fell out of a one-month window; three more tests would have followed in January. | `seatUseReport` takes an optional `asOf`; the window runs from `months` back to asOf's month inclusive. The tests pin asOf to 31 October 2026 and a new test checks both ends of the window. |
| Dev-only advisories: cross-spawn 7.0.6 through eslint (one critical, two high, Windows-only), and vitest 2 with vite 5 (three critical plus @vitest/mocker and vite/launch-editor advisories). | cross-spawn 7.1.2 (lockfile only); vitest 4.1.12 with vite 6.4.6 as a direct dev dependency, the lowest releases that clear them and keep Node 20 support. No test changes needed. |

## Monthly health check (21 December 2026)

| Finding | Change |
| --- | --- |
| Dev-only moderate advisory: semver 7.8.5 (through `typescript-eslint` > `@typescript-eslint/typescript-estree`) has a ReDoS in range parsing (GHSA-rfgr-cjwv-66j6), fixed in 7.8.6. | semver 7.8.6, inside typescript-estree's `^7.7.3` range, so only the lockfile changes. Typecheck, lint, 55 unit and 50 DB tests pass. |
| The minimatch advisory in todo.md item 3 no longer flags eslint's minimatch 3.1.5 (affected range now starts at 7.0.0). | todo.md updated; still open through `typescript-eslint`. |

## zod 4 upgrade (21 December 2026)

Asked for after the December health check: fix the high-rated items.

| Finding | Change |
| --- | --- |
| Runtime high advisory: zod 3.25.76 can exhaust memory while validating oversized constrained collections (GHSA-mrhx-c7xc-m3w5), fixed only in zod >= 4.6.6. The importers validate provider exports with zod, so a hostile or corrupt export file was the exposure. | zod 4.6.7. Single-argument `z.record(X)` became `z.record(z.string(), X)`. |
| zod 4 makes `z.record(enum, X)` require every enum key, so `fx_usd_per` would have demanded USD, GBP and EUR. | `z.partialRecord`, which keeps the old "only the currencies you use" rule. The existing GBP-only test covers it. |
| zod 4's `.default({})` no longer runs inner defaults, so an Anthropic result without `cache_creation` would have produced `undefined` cache-write tokens instead of 0. | `.prefault({})`. A new test fails on `.default` and passes on `.prefault`. |
| zod 4's `uuid()` only accepts RFC variant ids, so a principal map value like `00000000-0000-0000-0000-000000000001`, which Postgres accepts and zod 3 allowed, would have been refused. | `z.guid()`, zod 4's equivalent of the old check. |

Typecheck, lint, 56 unit and 50 DB tests pass on a fresh database; the
example pricing and alternatives files still load. `pnpm audit --prod` now
lists only csv-parse (todo.md item 2).

## Owner protection (21 December 2026)

Fixes todo.md item 4, found while writing the cross-user security test.

| Finding | Change |
| --- | --- |
| `is_team_admin` was true for owners and admins alike and the membership policies checked nothing else, so an admin could demote the owner, delete the owner's membership or make themselves owner. The owner role carried no protection that admin lacked. | Migration 001000 adds `is_team_owner`. The membership policies now let an admin insert, change or delete only non-owner rows, and never set the owner role; an owner can do all of it. |
| The last owner could leave or be removed, leaving a team nobody owned. | A `before update or delete` trigger refuses any change that would leave a team with no owner, whoever makes it, service_role included. It locks the team row so two owners cannot demote each other at once. Deleting the team still cascades. |

Six new cases in `test/db/rls.cross-user.test.ts`. Four fail without the
migration (admin against the owner, admin promoting, last owner, hand-over);
two check nothing else changed (an admin still manages members, deleting a
team still removes its memberships).

Not changed: `teams_delete` still lets an admin delete the whole team, which
removes the owner along with it. Whether that should be owner-only is a
product decision, left open.

## Team-scoped usage key (21 December 2026)

Fixes todo.md item 1, from the independent code scan of 3 November 2026.
Jonathan chose to keep import rule 1 ("one owning team per record") rather
than drop the cross-team check as todo.md first proposed, since dropping it
would let a shared organisation export be counted in two teams.

| Finding | Change |
| --- | --- |
| `usage_events` was unique on `(provider, external_id)` across teams. Any signed-up user can create a team and insert usage rows as its admin; inserting another team's `external_id` raised a unique violation, which revealed the row existed. | Migration 001100 keys rows on `(team_id, provider, external_id)`. Another team's insert is now a separate row in its own team and reveals nothing. |
| The planted row made the victim team's next import fail with `CrossTeamConflictError`. | New column `source` (`import` or `api`); a trigger forces `api` on any insert or update made as `authenticated` or `anon`, so the API cannot pose as the importer. The importer's cross-team check counts only `import` rows. |
| Rule 1 was enforced by a pre-check plus `WHERE usage_events.team_id = excluded.team_id` on the upsert. | A partial unique index, `(provider, external_id) where source = 'import'`, enforces it in the database. An import that loses a race now gets `CrossTeamConflictError` from the index, mapped in `upsertUsage`. |

Four DB tests: a planted row reveals and blocks nothing, the API cannot claim
`source = 'import'`, the index refuses a second team's import, and a real
two-connection race ends in `CrossTeamConflictError` with nothing left
behind. Three fail on the old schema; the race test fails if the error
mapping is removed. Existing rows default to `import`, as nothing recorded
who wrote them. The provider organisation was not added to `stableId`: it
would change every existing id, so the next import would duplicate history.
