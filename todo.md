# Tech debt

Known issues, not yet fixed. Items 1 to 3 come from the independent code scan
of 3 November 2026; items 4 to 6 from reading the access policies while
writing the cross-user security test on 12 November 2026. Each entry says
what is wrong, how it shows up, and the intended fix. The scan's other
findings were fixed at the time and are recorded in `docs/review-log.md`.

## 1. Fixed: usage rows were unique per provider, not per team

Fixed on 21 December 2026 by migration
`20261016001100_usage_events_team_scoped_key.sql`, keeping the "one owning
team per record" import rule; see `docs/review-log.md`. Not done, on
purpose: adding the provider organisation to `stableId`, which would change
every existing `external_id` and make the next import duplicate old rows.

## 2. Runtime dependency advisory: csv-parse

**Severity:** low (moderate advisory). **Where:** `package.json`.

- **csv-parse 5.6.0**: moderate advisory (prototype replacement). Nothing in
  the repository imports it. Remove it from `dependencies`.

**Fix.** Remove csv-parse. Confirm with `pnpm audit --prod`, which should
then report nothing.

The high zod advisory once listed here (memory exhaustion while validating
oversized constrained collections) was cleared on 21 December 2026 by
upgrading to zod 4.6.7; see `docs/review-log.md`. The dev-only vitest 2 and
vite advisories were cleared on 13 December 2026 by upgrading to vitest
4.1.12 and vite 6.4.6.

## 3. Dev-only minimatch advisory through eslint 9

**Severity:** low (moderate advisory, dev-only). **Where:** `package.json`,
`eslint` 9.39.5 in `devDependencies`.

**Problem.** eslint 9 and `@eslint/config-array` pull in minimatch 3.1.5,
which has a moderate advisory (denial of service through globparts
amplification, fixed in minimatch >= 11.0.1). It is reachable only while
eslint matches file patterns in this repository, so the exposure is a slow
or hung lint run, not anything in the shipped code. Found by the monthly
health check of 3 November 2026. The vitest upgrade in item 2 does not
clear it.

The health check of 12 December 2026 found a second moderate advisory
(GHSA-c859-jr93-m5j4, `minimatch.escape()` output, fixed in >= 11.0.8), and
`pnpm audit` now reports both through `typescript-eslint` >
`@typescript-eslint/typescript-estree` as well as through eslint.

The health check of 21 December 2026 found the first advisory's affected
range narrowed to minimatch >= 7.0.0, so eslint's minimatch 3.1.5 is no
longer flagged; both advisories now reach the repository only through
`typescript-eslint` (minimatch 10.2.6). Severity unchanged.

**Fix.** Upgrade eslint to 10 (a major version; check `eslint.config.*` and
`typescript-eslint` compatibility) and `typescript-eslint` to a release
whose minimatch is >= 11.0.8, then confirm `pnpm lint` passes and
`pnpm audit` no longer lists minimatch.

## 4. An admin can demote or remove the team's owner

**Severity:** medium. **Where:** `supabase/migrations/20261016000200_row_level_security.sql`,
`is_team_admin` and the `team_members_update` and `team_members_delete`
policies.

**Problem.** `is_team_admin` is true for both `owner` and `admin`, and the
membership policies check nothing else. So an admin can set the owner's role
to `member`, delete the owner's membership, or make themselves `owner`. The
same policies let the last owner leave or be removed, which leaves a team
that nobody owns. The `owner` role therefore carries no protection that
`admin` lacks. Not reproduced in a test: it follows from the policy text.

**Fix.** New migration. Only an owner may insert, update or delete a
membership row whose role is `owner` (old or new value), and an admin may
not set any role to `owner`. Add a trigger that refuses to remove or demote
a team's last owner. Tests in `test/db/rls.cross-user.test.ts`: an admin's
update and delete against the owner affect zero rows; an admin cannot
promote themselves; the last owner cannot leave.

## 5. A member can record a task outcome under a team-mate's user id

**Severity:** low. **Where:** `supabase/migrations/20261016000600_task_outcomes.sql`,
`task_outcomes_insert`.

**Problem.** The insert policy checks only that the caller belongs to the
team. `user_id` is whatever the caller sends, so a plain member can file a
rejected or slow outcome against a colleague's name, or an accepted one
against their own model of choice under someone else's. Outcomes feed the
`task_quality` view and the cost-per-accepted-result line, where a person's
review time is priced. The row stays inside the team, so nothing leaks; the
record is simply not trustworthy as to who made it. Not reproduced in a test.

**Fix.** New migration: the insert policy also requires
`user_id = auth.uid()`, or `user_id is null`, unless the caller is an admin
(admins and the server-side script record on behalf of others). Consider
defaulting `user_id` to `auth.uid()`. Test: a member inserting with a
team-mate's id is refused; with their own id it succeeds.

## 6. A team's creator still sees the team after being removed from it

**Severity:** low. **Where:** `supabase/migrations/20261016000200_row_level_security.sql`,
`teams_select`.

**Problem.** The policy is `is_team_member(id) or created_by = auth.uid()`.
The second half is there so that `insert ... returning` works before the
trigger has added the creator as owner, but it never expires. A creator who
has left or been removed can still read the team's row: its id, name and
creation date. They can read none of its members, spend, seats or budget.
Not reproduced in a test.

**Fix.** Drop the `created_by` clause and make team creation not depend on
it: either add the creator's membership in a `before insert` step so
`is_team_member` is already true when `returning` is evaluated, or create
teams through a `security definer` function that returns the new id. Test:
after the creator's membership is deleted, `select from teams` returns
nothing for them, and `createTeam` in the harness still returns the id.
