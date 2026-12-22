# AI usage and cost tracker

Multi-tenant tracking of AI API spend, built on Postgres row-level security.
Import usage from Anthropic and OpenAI, price it, cap it weekly per team, and
find out which paid seats nobody is using.

[![CI](https://github.com/platonic-canine-lover/AI-usage-and-cost-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/platonic-canine-lover/AI-usage-and-cost-tracker/actions/workflows/ci.yml)

## Why this exists

Running an AI product, I watched API spend reach about £200 a day and then
brought it down to under £20 a month. None of that came from a single trick.
It came from seeing the numbers per team and per person, pricing every token
honestly (cache reads are not free, cache writes are not cheap), putting a cap
on each week before the invoice arrived, and noticing that most of the seats
we were paying for belonged to people who had not made a call all month.

This repository is that process as code: an internal tool, small, tested,
and safe to point at more than one team's data. It is a reporting foundation,
not a product; the section "What this is and is not" draws the line.

## What it does

| Piece | Where | Proof |
| --- | --- | --- |
| Versioned schema migrations, run from scratch in CI on local Supabase and on plain Postgres 15, 16 and 17 | `supabase/migrations/` | `.github/workflows/ci.yml` |
| Row-level security: a member of team A cannot see, count, sum, write to or infer team B's spend | `20261016000200_row_level_security.sql` | `test/db/rls.team-isolation.test.ts` (10 cases) |
| Cross-user rules inside a team: a plain member reads the team's rows but cannot change them, change who is on the team or raise their own role; an admin's reach stops at their own team and at its owners; only an owner can change an owner, and a team always keeps one; a removed member loses sight at once; a request with no user reads nothing | same migration, plus `20261016001000_owner_protection.sql` | `test/db/rls.cross-user.test.ts` (24 cases) |
| Importers for the Anthropic Admin usage report and the OpenAI completions usage API; idempotent on re-import, one owning team per record, truncated exports rejected | `src/importers/` | `test/unit/importers.test.ts`, `test/db/import-and-reports.test.ts` |
| Pricing per token category (input, cache write, extended cache write, cache read, output) from a config file; exact decimal parsing, BigInt arithmetic; version and content hash stamped on every row, full config kept in `pricing_snapshots` | `src/pricing.ts`, `pricing.example.json` | unit tests |
| Weekly budget cap per team (retrospective), with an `over_cap` flag and a non-zero exit code for pipelines | `weekly_spend` view, `pnpm report weekly` | `test/db/import-and-reports.test.ts` |
| Seat-use report: per provider per month, which seat holders used it, idle seats (holder had no usage), people using it without a seat, attribution coverage, and both full-month and day-prorated seat cost estimates. Every month a seat is paid for appears, with or without usage | `seat_use` view, `pnpm report seats` | same |

## The RLS guarantee

Every tenant table carries `team_id` and has `FORCE ROW LEVEL SECURITY`. The
policies call two `SECURITY DEFINER` helpers, `is_team_member(team_id)` and
`is_team_admin(team_id)`, so the `team_members` policy never recurses into
itself. The report views are `security_invoker`, so they inherit the same
boundary instead of quietly running as the view owner.

The test runs each query exactly as the Supabase API would: inside a
transaction with `SET LOCAL ROLE authenticated` and the user's JWT claims in
`request.jwt.claims`, so `auth.uid()` resolves to a real subject. The cases:

- team A's `SELECT` returns only team A's rows, even with `WHERE team_id = <B>`
- aggregates cannot leak: `SUM` and `COUNT` over everything equal team A's own totals
- the report views show only team A
- `teams`, `team_members` and `budgets` are scoped the same way
- an `INSERT` into team B fails with a row-level security error
- `UPDATE` and `DELETE` against team B affect zero rows, and B's data is untouched
- team A cannot add itself to team B's membership
- a signed-in user with no team sees nothing anywhere
- `service_role` (the importers and reports) sees both teams, as it should

```
pnpm test:db

 ✓ test/db/rls.cross-user.test.ts (18 tests)
 ✓ test/db/rls.team-isolation.test.ts (10 tests)
 ✓ test/db/import-and-reports.test.ts (14 tests)
```

## Import rules

Three rules keep the numbers trustworthy, and each has a test:

1. **One owning team per record.** An imported provider usage line is
   identified by `(provider, external_id)` and belongs to exactly one team.
   Re-importing it for the same team updates in place. Importing it for a
   different team raises `CrossTeamConflictError` and rolls back the whole
   batch, so a shared organisation export cannot be counted twice or quietly
   re-homed. The database enforces it too (a partial unique index over
   imported rows), so a concurrent import racing past the check is refused.
   Only rows the importer wrote count: each row has a `source`, and a trigger
   marks anything a signed-in user writes through the API as `api`. Rows are
   keyed per team, so another team's API rows can neither reveal that a
   record exists nor block its import.
2. **Whole exports only, and they have to say so.** Both provider APIs
   paginate. Every page you pass must carry `has_more`; every non-final page
   must have `has_more: true` and a `next_page` cursor; the final page must
   have `has_more: false` and no cursor. Anything else fails with
   `IncompleteExportError`. `--allow-partial` overrides all of it and the
   summary prints a warning. An incomplete cost report that looks complete is
   worse than no report.
3. **Priced per category, or refused.** Input, short cache writes, extended
   cache writes, cache reads and output are stored and priced separately.
   A known model with tokens in a category that has no rate in the pricing
   file fails the import (`UnpricedCategoryError`): a cache write is never
   silently priced at the input rate. A pricing key matches its exact model
   id or a dated snapshot of it, nothing looser, so `gpt-5` never prices
   `gpt-5-nano`. Unknown models fail unless
   `--allow-unknown-models`, in which case they are imported at $0 and listed.
   Every row records the pricing `version` label and the file's content hash,
   and the full configuration is kept in `pricing_snapshots` keyed by hash,
   so a reused label cannot make a historical figure unreproducible.
4. **Priced by tier and context bucket, not by model alone.** A rate depends
   on the model, the service tier (batch is discounted, priority is a
   premium) and how long the prompt was (Haiku 5.5 charges five times as
   much per token above 100,000). A model entry in the pricing file can carry
   `long_context` (a second rate set and the token count it starts at) and
   `service_tiers` (multipliers). The importer stores the export's
   `service_tier` and `context_window` on each row and prices with them. A
   model priced this way needs the export grouped by both
   (`group_by[]=service_tier&group_by[]=context_window`); an ungrouped export
   fails unless `--allow-ungrouped`, which prices at the base rate and
   standard tier and flags the rows. A tier in the export with no multiplier
   in the file fails the import; "batch" is never priced at full rate because
   nobody wrote down the discount.
5. **Where the export is coarser than the price list, the row says so.**
   Anthropic's usage export buckets context as `0-200k` and `200k-1M`; Haiku
   5.5's price break is at 100k. The `200k-1M` bucket is priced at the
   long-context rates. The `0-200k` bucket cannot be split at 100k from the
   export, so it is priced at the base rate and the row's `pricing_note`
   records that prompts over 100k inside it are under-priced. The import
   summary counts flagged rows; `select ... where pricing_note is not null`
   lists them. A number that might be wrong is labelled, not rounded off.

## Quick start

```bash
pnpm install
cp .env.example .env            # DATABASE_URL
cp pricing.example.json pricing.json   # fill in current prices

# Option A: local Supabase (Docker)
supabase start && supabase db reset

# Option B: any Postgres 15+
pnpm migrate

TEAM=$(pnpm -s cli team create --name Platform --budget 250)   # $250 a week
pnpm cli import anthropic --team $TEAM --file usage.json --pricing pricing.json --principals principals.json
pnpm cli import openai    --team $TEAM --file usage.json --pricing pricing.json --principals principals.json
pnpm report weekly
pnpm report seats
```

`usage.json` is the raw response from
`GET /v1/organizations/usage_report/messages` (Anthropic, grouped by `model`
and `api_key_id`) or `GET /v1/organization/usage/completions` (OpenAI, grouped
by `model` and `api_key_id`). One page or an array of pages both work.
`principals.json` maps provider key or account ids to user uuids so the
seat-use report can tell who was active; unmapped principals are imported with
`user_id` null and listed in the output.

Example output on the committed fixtures:

```
Week        Team                 Spend       Cap         Status
2026-10-05  Platform             $11.81      $10.00      OVER CAP
2025-09-29  Platform             $4.20       $10.00      ok

Month       Team                 Provider   Paid  Active  Idle  Seats (full) Seats (pro)  Usage cost  Per active  Coverage  Note
2026-10-01  Platform             anthropic  3     2       1     $60.00       $60.00       $11.81      $5.91       100%
2025-10-01  Platform             openai     1     1       0     $30.00       $30.00       $4.20       $3.15       50%       $1.05 unattributed
```

The anthropic line is the per-seat vs usage-based question as data: three paid
seats, two people using them, and the active ones generating about six dollars
of usage each. Usage per active seat a fraction of the seat price is the signal
that a usage-based plan would cost less and ration nobody; usage climbing past
the seat price is the signal to look at seats. The report gives you that
signal per team, per provider, per month. It is an input to the decision, not
the decision: plan limits, model availability, rate limits and contract terms
all belong in the same conversation.

The openai line shows the report refusing to flatter you. Half the events had
no user mapping, so the coverage column says 50% and the note says how much
money is unattributed. Idle-seat counts are only as good as the principal
map, and the report says so on every row rather than clamping to zero.

## Would a local model be cheaper?

`pnpm report local --alternatives alternatives.json` takes each team's monthly
token volume per cloud model and asks what the same volume would cost, and
how long it would take, on a local model on a machine you own. The shipped
`alternatives.example.json` describes Qwen3.8-27B at Q4_K_M on a Mac mini M6
with 32 GB, with a source on every figure.

```
2026-10-01  Platform  anthropic/claude-haiku-5-5  →  Qwen3.8-27B (Q4_K_M) on Mac mini M6, 32 GB
  volume      4,000,000 prompt tokens, 1,000,000 output tokens
  cloud cost  $4.50
  local time  3.9 days of 31.0 days available  (13% utilisation)  [throughput estimate: 19 prompt tok/s, 8 gen tok/s]
  local cost  $39.02 dedicated ($2.93 energy + $36.08 hardware/month), $7.45 if shared (hardware prorated by utilisation)
  memory      weights 17 GB + KV cache 4.1 GB at 32768 tokens + overhead 1.5 GB fit in 26 GB [KV figure: estimate]
  human       UK National Living Wage (21+): GBP 12.71/h ≈ $16.52/h [fx estimate] (machine time above excludes this)
    local  30 min review/attempt → $8.26/attempt, $16.52/accepted result (50% accepted, 0.5 retries avg) [recorded, 2 attempts]
    cloud  5 min review/attempt → $1.38/attempt, $1.38/accepted result (100% accepted, 0 retries avg) [recorded, 10 attempts]
    TOTAL  estimated cost per accepted result, machine + human: cloud $1.83 | local $22.83 dedicated, $18.60 shared  [10 cloud task(s) recorded this month, attested as the complete workload; cloud review recorded; local review recorded]
  human       Median UK engineer (user-supplied figure): GBP 17/h ≈ $22.10/h [fx estimate] (machine time above excludes this)
    local  30 min review/attempt → $11.05/attempt, $22.10/accepted result (50% accepted, 0.5 retries avg) [recorded, 2 attempts]
    cloud  5 min review/attempt → $1.84/attempt, $1.84/accepted result (100% accepted, 0 retries avg) [recorded, 10 attempts]
    TOTAL  estimated cost per accepted result, machine + human: cloud $2.29 | local $28.41 dedicated, $24.17 shared  [10 cloud task(s) recorded this month, attested as the complete workload; cloud review recorded; local review recorded]
  benchmarks  (local score / cloud score, both as published; not a probability)
    SWE-bench Pro                          61.7     vs cloud score not supplied
```

Three rules shape it:

- **Completed months only, by default.** Month-to-date cloud usage is never
  set against a full month of local running cost. `--include-current` adds
  the current month, labelled MONTH-TO-DATE, with available hours, idle
  energy and the hardware share all scaled to the elapsed days.
- **Human time is a separate line, never folded into machine time, and it
  is priced at every rate you list.** `human.rates` takes named hourly rates
  in USD, GBP or EUR (with a sourced `fx_usd_per` for anything not in
  dollars); the example lists the UK National Living Wage (£12.71 from April
  2026, per GOV.UK) and a £17/h engineer figure, so the same month is shown
  at both. Record outcomes with `pnpm cli task record` (review minutes,
  retries, accepted or rejected) for both the cloud model and the local one.
  The report then shows review cost per attempt and per accepted result for
  each, marked `recorded`; with no outcomes it shows `assumed` if you set a
  default, otherwise "not recorded". A local model that is cheap per token
  and expensive per finished task shows up as exactly that, and whether the
  gap matters depends on whose hour is being spent, which is why both rates
  are there.
- **The TOTAL line adds it up, but only when it can be fair.** Estimated cost
  per accepted result, machine plus human, for the cloud model and for the
  local one (dedicated and shared hardware), is computed only when (1) the
  month's cloud tasks were recorded, (2) someone has run
  `pnpm cli task attest --month YYYY-MM --complete` to state that those
  records are the whole workload the month's spend paid for (a sample of
  five tasks does not license dividing the month's bill by five), and (3)
  both sides have review data. The local machine share is
  rescaled by the local retry rate. Every assumption that went into the
  figure is printed beside it; a missing acceptance rate makes that side
  `n/a` rather than a guess.
- **The memory check says what it checked.** Weights alone give "weights fit;
  full-context feasibility unverified". Supply `kv_cache_gb_per_1k_tokens`
  (from llama.cpp's startup log, or 2 × layers × KV heads × head dim × bytes)
  and `working_context_tokens` and it adds the cache and runtime overhead and
  can fail. The example file's KV figure is a labelled placeholder.

How it is worked out, and what it will not do:

- Prompt tokens are everything the model has to read (uncached input plus
  cache writes and cache reads: a local run gets no cache discount), output
  tokens are generated. Time is prompt ÷ prompt tok/s plus output ÷ generation
  tok/s, divided by the machine's concurrency. Utilisation above 100% is
  printed as CANNOT KEEP UP.
- Local cost is energy (active watts while busy, idle watts the rest of the
  month, at your tariff) plus hardware amortised over the months you choose,
  shown both as a dedicated machine and prorated by utilisation.
- Every throughput, power and size figure in the alternatives file carries a
  `basis` of `measured`, `estimate` or `spec` and a source URL. The report
  prints the basis and warns when anything is not measured, because time and
  cost scale directly with it. The example file's throughput for the M6 mini
  is an estimate (nobody had published a measurement for that pairing when it
  was written): a bandwidth ceiling of 170 GB/s ÷ 17 GB ≈ 10 tok/s generation,
  taken at about 80%, and prompt processing scaled by GPU-core count from the
  one published Mac measurement. Replace both with `llama-bench` output from
  the actual machine before believing a single number.
- "Likelihood of success" is not a number this tool will give you. It prints
  the local model's published benchmark scores next to the cloud model's on
  the same benchmark, where you have supplied the cloud score, and the ratio.
  Published scores are vendor-reported, on different harnesses, on tasks that
  are not yours. The example file leaves the cloud scores empty rather than
  copy figures the comparison articles assert but do not print. The way to
  find out whether the local model can do your work is to run your work
  through it and judge the output, which is what the cross-model judging tool
  is for.

## What this is and is not

| Capability | Status |
| --- | --- |
| Import Anthropic and OpenAI usage exports | Implemented |
| Per-category pricing with exact decimal parsing, integer money, content-hashed audit snapshots | Implemented; not reconciled against a provider invoice |
| Pricing by service tier (batch, priority) and context bucket (long-context rates), with rows flagged where the export is coarser than the price break | Implemented; the 100k-to-200k gap for Haiku 5.5 cannot be closed from the usage export |
| Weekly cap report, exit code for pipelines | Implemented, **retrospective** |
| Seat-use report with attribution coverage and full-month / prorated seat cost estimates | Implemented; estimates, not invoice figures |
| Team-scoped row-level security | Implemented and tested; not yet adversarially reviewed by a third party |
| Fetching from the provider APIs on a schedule | Not implemented: you pass the JSON you fetched |
| Live spend enforcement (blocking calls at the cap) | Not implemented, and out of scope here; it needs a check in the request path, not a report |
| Local-model comparison (time, energy, amortised hardware, human review time, memory, benchmark parity) | Implemented; throughput and KV-cache figures must be measured by you, and human time only counts once you record outcomes |
| Alerts, notifications, dashboard, onboarding | Not implemented |

The weekly cap flags a team after the spend is imported. If you need calls
refused at the cap, that is a separate mechanism that sits in front of the
provider; this repository can supply the numbers it consults.

## Design notes

- Money is `bigint` micro-USD. Provider prices run to fractions of a cent per
  token, and summing floats across a month's events drifts. Integers do not.
- Cost maths has no floating-point step. Prices are parsed from their decimal
  text (strings preferred; JSON numbers go through their shortest decimal
  form) into integer pico-USD per token, which is exact for up to 6 decimal
  places of USD per million tokens; more is rejected. Cost is tokens × rate
  summed in BigInt and rounded half-up to micro-USD once per line. There is no
  safe-integer ceiling.
- Prices are not hard-coded. They change, and a stale constant silently wrongs
  every report. Reconciling the pricing file against a real invoice for each
  model, service tier and cache tier is a step you own: this repository has
  not been reconciled against a provider bill, and does not claim billing
  accuracy. The `pricing_hash` column and `pricing_snapshots` table tell you
  exactly which rows a correction would need to re-price, and with what.
- Not priced: Anthropic server-side tool use (web search requests) and
  OpenAI audio or image sub-totals, which are either per-request charges or
  folded into the token totals at the text rate. The parsers document this.
- Seat costs are estimates from the `seats` table, never invoice figures.
  `seat_cost_full_month` charges every seat active at any point in the month
  its full monthly price; `seat_cost_prorated` scales by active days. Pick
  whichever matches how your provider bills; neither replaces the invoice.
- Imports are idempotent on `(team_id, provider, external_id)`, where the id
  is a hash of the bucket and every group-by dimension. Re-running
  yesterday's export updates rather than double-counts, and only for the team
  that owns it.
- Weeks are ISO (Monday start) in UTC, matching how both providers bucket.
- The CLI is a server-side tool and runs as the connection's role
  (`service_role` on Supabase), which bypasses RLS. RLS protects the API that
  team members talk to; it is not a substitute for keeping the service key off
  the client. The CLI validates the team exists and owns the records before
  writing, and validates UUIDs, budgets and report windows, but anyone holding
  the service connection string can import into any team: that is an
  operational boundary, not an RLS one.
- `scripts/migrate.ts` exists so the identical migration files can be applied
  to any Postgres, with a `schema_migrations` table and a refusal to skip or
  re-run a version. Supabase applies the same files itself. The CI matrix
  proves both paths from an empty database.

## Layout

```
supabase/migrations/   versioned SQL, applied in order (seven; 000400 onwards are review follow-ups applied incrementally)
scripts/               migrate.ts (plain Postgres runner), reset.ts, auth-shim.sql
src/importers/         anthropic.ts, openai.ts, index.ts (upsert)
src/pricing.ts         pricing table, micro-dollar maths
src/reports/           weekly cap, seat-use and local-alternative queries and renderers
src/alternatives.ts    local model / machine schema and the time-and-cost estimate
src/cli.ts             commander CLI
test/db/               harness.ts, RLS isolation (between teams, and between users), import and reports
test/unit/             parsers and pricing
test/fixtures/         synthetic provider exports, test pricing, principal map
```

## How it was built

One day, eight commits, five rounds of independent code review in between.
`docs/review-log.md` lists each finding and the commit that answered it,
including the ones that were real defects (a cross-team upsert, cache
writes priced at the input rate, a pagination check that accepted
incomplete exports).

## Licence

MIT.
