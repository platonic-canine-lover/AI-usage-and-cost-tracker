-- Only an owner can change an owner, and a team always keeps one.
--
-- Before this, is_team_admin was true for both owner and admin and the
-- membership policies checked nothing else, so an admin could demote the
-- owner, delete the owner's membership, or make themselves owner, and the last
-- owner could leave or be removed, leaving a team nobody owned.
--
-- Now:
-- - an admin may add, change or remove only non-owner memberships, and may
--   not give anyone the owner role;
-- - an owner may do all of that, including to other owners;
-- - a trigger refuses any change that would leave a team with no owner,
--   whoever makes it (service_role included). Deleting the team itself still
--   cascades through its memberships.

create or replace function public.is_team_owner(p_team_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.team_members
    where team_id = p_team_id
      and user_id = auth.uid()
      and role = 'owner'
  );
$$;

revoke all on function public.is_team_owner(uuid) from public;
grant execute on function public.is_team_owner(uuid) to authenticated, service_role;

drop policy team_members_insert on public.team_members;
create policy team_members_insert on public.team_members
  for insert to authenticated
  with check (
    public.is_team_admin(team_id)
    and (role <> 'owner' or public.is_team_owner(team_id))
  );

-- USING sees the row as it was, WITH CHECK the row as it will be: together an
-- admin can neither touch an owner's row nor turn any row into an owner's.
drop policy team_members_update on public.team_members;
create policy team_members_update on public.team_members
  for update to authenticated
  using (
    public.is_team_admin(team_id)
    and (role <> 'owner' or public.is_team_owner(team_id))
  )
  with check (
    public.is_team_admin(team_id)
    and (role <> 'owner' or public.is_team_owner(team_id))
  );

-- Anyone may still leave; the trigger below stops the last owner doing so.
drop policy team_members_delete on public.team_members;
create policy team_members_delete on public.team_members
  for delete to authenticated
  using (
    user_id = auth.uid()
    or (public.is_team_admin(team_id) and (role <> 'owner' or public.is_team_owner(team_id)))
  );

create or replace function public.keep_a_team_owner()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.role <> 'owner' then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' and new.role = 'owner' and new.team_id = old.team_id then
    return new;
  end if;

  -- Lock the team so two owners demoting each other at once cannot both pass.
  -- No row means the team itself is being deleted: let the cascade through.
  perform 1 from public.teams where id = old.team_id for update;
  if not found then
    return coalesce(new, old);
  end if;

  if not exists (
    select 1 from public.team_members
    where team_id = old.team_id
      and role = 'owner'
      and user_id <> old.user_id
  ) then
    raise exception 'team % must keep at least one owner', old.team_id
      using errcode = 'check_violation',
            hint = 'Make another member an owner first, or delete the team.';
  end if;
  return coalesce(new, old);
end;
$$;

create trigger team_members_keep_an_owner
  before update or delete on public.team_members
  for each row execute function public.keep_a_team_owner();
