-- Usage rows: keyed per team, with provenance, so one team's rows can no
-- longer be used to probe or block another's.
--
-- Before this, usage_events was unique on (provider, external_id) across all
-- teams. Any signed-up user can create a team and, as its admin, insert usage
-- rows through the API. Inserting another team's external_id raised a unique
-- violation (so the row's existence leaked), and the row it left behind made
-- the victim team's next server-side import fail as a cross-team conflict.
--
-- The import rule "one owning team per record" is kept, but it now counts only
-- rows the importer wrote:
--
-- - the key becomes (team_id, provider, external_id), so a row a user writes
--   in their own team never collides with another team's row;
-- - a new column, source, says who wrote the row: 'import' (the server-side
--   importer, the default) or 'api' (a signed-in user). A trigger forces 'api'
--   for every insert or update made as a signed-in or anonymous user, so the
--   API cannot claim to be the importer;
-- - a partial unique index keeps rule 1 in the database: an external_id can
--   be an imported row in only one team. That also stops two concurrent
--   imports for different teams both succeeding.
--
-- Existing rows become 'import', since nothing records who wrote them.

alter table public.usage_events
  add column source text not null default 'import'
    constraint usage_events_source_check check (source in ('import', 'api'));

comment on column public.usage_events.source is
  'Who wrote the row: import (server-side importer) or api (a signed-in user). Only import rows establish which team owns a provider record.';

alter table public.usage_events drop constraint usage_events_provider_external_id_key;
alter table public.usage_events
  add constraint usage_events_team_provider_external_id_key unique (team_id, provider, external_id);

create unique index usage_events_import_owner_key
  on public.usage_events (provider, external_id)
  where source = 'import';

create or replace function public.mark_api_usage_rows()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') then
    new.source := 'api';
  end if;
  return new;
end;
$$;

create trigger usage_events_mark_api_rows
  before insert or update on public.usage_events
  for each row execute function public.mark_api_usage_rows();
