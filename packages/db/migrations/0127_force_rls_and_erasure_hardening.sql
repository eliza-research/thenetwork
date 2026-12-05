do $$
declare
  fq text;
  tbl text;
  force_tables text[] := array[
    'network.bounded_home_help',
    'network.bounded_home_help_consent',
    'network.bounded_home_help_venue',
    'network.monthly_gathering_attendance',
    'network.monthly_gathering_followup_choices',
    'network.monthly_gathering_group_members',
    'network.monthly_gathering_grouping_reviews',
    'network.monthly_gathering_invitation_reviews',
    'network.monthly_gathering_invitees',
    'network.monthly_gathering_rsvps',
    'network.monthly_gatherings',
    'network.peon_candidate_search_drafts',
    'platform.calendar_invites',
    'platform.expected_member_invitations',
    'platform.member_domains',
    'platform.member_invitation_reviews',
    'platform.member_invitations',
    'platform.profile_fact_edit_drafts',
    'platform.profile_suggestion_batches',
    'platform.profile_suggestion_connection_receipts',
    'platform.profile_suggestions',
    'platform.seed_invitation_attributions',
    'platform.seed_invitation_batches',
    'platform.seed_invitations'
  ];
begin
  foreach fq in array force_tables loop
    if to_regclass(fq) is not null then
      execute format('alter table %s force row level security', fq);
    end if;
  end loop;

  if exists (select 1 from pg_namespace where nspname = 'marketing') then
    for tbl in
      select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'marketing' and c.relkind in ('r', 'p')
      order by c.relname
    loop
      execute format('alter table marketing.%I enable row level security', tbl);
      execute format('alter table marketing.%I force row level security', tbl);
      if exists (select 1 from pg_roles where rolname = 'network_service') then
        execute format('drop policy if exists service_all on marketing.%I', tbl);
        execute format('create policy service_all on marketing.%I for all to network_service using (true) with check (true)', tbl);
      end if;
      if exists (select 1 from pg_roles where rolname = 'platform_service') then
        execute format('drop policy if exists platform_all on marketing.%I', tbl);
        execute format('create policy platform_all on marketing.%I for all to platform_service using (true) with check (true)', tbl);
      end if;
    end loop;

    if exists (select 1 from pg_roles where rolname = 'platform_service')
      and to_regclass('marketing.humans') is not null then
      grant usage on schema marketing to platform_service;
      grant select, update on marketing.humans to platform_service;
    end if;

    if exists (select 1 from pg_roles where rolname = 'network_prospect_replay_reader')
      and to_regclass('marketing.pending_platform_stops') is not null then
      drop policy if exists replay_reader_select on marketing.pending_platform_stops;
      create policy replay_reader_select on marketing.pending_platform_stops
        for select to network_prospect_replay_reader using (true);
    end if;
  end if;
end $$;

create or replace function platform.forget_seed_invitation_attributions()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if to_regclass('platform.seed_invitation_attributions') is not null then
    delete from platform.seed_invitation_attributions
    where app_id = old.app_id and member_id = old.member_id;
  end if;
  return null;
end $$;

drop trigger if exists forget_seed_invitation_attributions on platform.memberships;
create trigger forget_seed_invitation_attributions
  after delete on platform.memberships
  for each row execute function platform.forget_seed_invitation_attributions();
