import type pg from "pg";
import type { PricedRecord } from "../pricing.js";
import type { PrincipalMap, Provider, UsageRecord } from "../types.js";
import { parseAnthropicUsage } from "./anthropic.js";
import { parseOpenAiUsage } from "./openai.js";

export type ParseOptions = { allowPartial?: boolean };

export const parsers: Record<Provider, (json: unknown, opts?: ParseOptions) => UsageRecord[]> = {
  anthropic: parseAnthropicUsage,
  openai: parseOpenAiUsage,
};

export interface ImportSummary {
  inserted: number;
  updated: number;
  unmappedPrincipals: string[];
}

/** An imported provider record belongs to exactly one team. Importing it into a second team is an error, never a silent update. */
export class CrossTeamConflictError extends Error {
  constructor(
    public readonly provider: Provider,
    public readonly conflicts: { externalId: string; ownerTeamId: string }[],
  ) {
    const owners = [...new Set(conflicts.map((c) => c.ownerTeamId))];
    super(
      `${conflicts.length} ${provider} record(s) already belong to another team (${owners.join(", ")}). ` +
        `A provider usage record is owned by one team; nothing was imported.`,
    );
  }
}

export class UnknownTeamError extends Error {
  constructor(public readonly teamId: string) {
    super(`Team ${teamId} does not exist; nothing was imported.`);
  }
}

/**
 * Upsert priced records into usage_events for one team.
 *
 * Ownership model: an imported provider usage record (provider, external_id)
 * belongs to exactly one team. Re-importing the same export for the same team
 * updates token counts, cost and attribution in place. Importing it for a
 * different team raises CrossTeamConflictError and rolls back, so a shared
 * organisation export cannot be counted twice or quietly re-homed.
 *
 * Only rows the importer wrote (source = 'import') establish ownership. A row a
 * signed-in user wrote through the API is marked source = 'api' by a trigger
 * and is ignored here, so it can neither reveal nor block another team's
 * import. The partial unique index usage_events_import_owner_key enforces the
 * rule in the database too, which covers two imports racing each other.
 *
 * Runs in one transaction: a bad line, an unknown team or a conflict leaves
 * nothing behind.
 */
export async function upsertUsage(
  client: pg.Client,
  teamId: string,
  records: PricedRecord[],
  principalMap: PrincipalMap = {},
  opts: { pricing?: { version: string; hash: string; raw: unknown } } = {},
): Promise<ImportSummary> {
  const unmapped = new Set<string>();
  let inserted = 0;
  let updated = 0;

  await client.query("begin");
  try {
    const team = await client.query("select 1 from teams where id = $1", [teamId]);
    if (team.rowCount === 0) throw new UnknownTeamError(teamId);

    // Audit record: the exact pricing configuration, keyed by content hash,
    // so a reused version label can never make a historical figure unreproducible.
    if (opts.pricing) {
      await client.query(
        `insert into pricing_snapshots (hash, version, config) values ($1, $2, $3)
         on conflict (hash) do nothing`,
        [opts.pricing.hash, opts.pricing.version, JSON.stringify(opts.pricing.raw)],
      );
    }

    if (records.length > 0) {
      const provider = records[0]!.provider;
      const ids = records.map((r) => r.externalId);
      const foreign = await client.query<{ external_id: string; team_id: string }>(
        `select external_id, team_id from usage_events
          where provider = $1 and external_id = any($2::text[]) and team_id <> $3 and source = 'import'`,
        [provider, ids, teamId],
      );
      if (foreign.rowCount) {
        throw new CrossTeamConflictError(
          provider,
          foreign.rows.map((r) => ({ externalId: r.external_id, ownerTeamId: r.team_id })),
        );
      }
    }

    for (const r of records) {
      const userId = r.principal ? (principalMap[r.principal] ?? null) : null;
      if (r.principal && !userId) unmapped.add(r.principal);

      // The conflict target is this team's own row, so another team's row is
      // never updated. A concurrent import of the same record for another team
      // trips usage_events_import_owner_key instead; see the catch below.
      const res = await client.query<{ inserted: boolean }>(
        `insert into usage_events
           (team_id, user_id, provider, model, external_id,
            input_tokens, cache_write_tokens, cache_write_extended_tokens, cached_tokens, output_tokens,
            cost_micro_usd, pricing_version, pricing_hash, occurred_at,
            service_tier, context_window, pricing_note, source)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'import')
         on conflict (team_id, provider, external_id) do update set
           user_id                     = excluded.user_id,
           input_tokens                = excluded.input_tokens,
           cache_write_tokens          = excluded.cache_write_tokens,
           cache_write_extended_tokens = excluded.cache_write_extended_tokens,
           cached_tokens               = excluded.cached_tokens,
           output_tokens               = excluded.output_tokens,
           cost_micro_usd              = excluded.cost_micro_usd,
           pricing_version             = excluded.pricing_version,
           pricing_hash                = excluded.pricing_hash,
           service_tier                = excluded.service_tier,
           context_window              = excluded.context_window,
           pricing_note                = excluded.pricing_note,
           source                      = 'import',
           imported_at                 = now()
         returning (xmax = 0) as inserted`,
        [
          teamId,
          userId,
          r.provider,
          r.model,
          r.externalId,
          r.tokens.uncachedInput,
          r.tokens.cacheWrite,
          r.tokens.cacheWriteExtended,
          r.tokens.cacheRead,
          r.tokens.output,
          r.costMicroUsd.toString(),
          opts.pricing?.version ?? null,
          opts.pricing?.hash ?? null,
          r.occurredAt.toISOString(),
          r.serviceTier,
          r.contextWindow,
          r.pricingNote,
        ],
      );
      if (res.rows[0]?.inserted) inserted++;
      else updated++;
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    // Another team's import of the same record committed between our check and
    // our insert: the database refused it, so report it as the conflict it is.
    if (isImportOwnerViolation(err) && records.length > 0) {
      const externalId = /=\([^,]+, (.+)\) already exists/.exec(err.detail ?? "")?.[1] ?? "(unknown)";
      throw new CrossTeamConflictError(records[0]!.provider, [{ externalId, ownerTeamId: "(concurrent import)" }]);
    }
    throw err;
  }

  return { inserted, updated, unmappedPrincipals: [...unmapped].sort() };
}

function isImportOwnerViolation(err: unknown): err is { code: string; constraint: string; detail?: string } {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === "23505" && e.constraint === "usage_events_import_owner_key";
}
