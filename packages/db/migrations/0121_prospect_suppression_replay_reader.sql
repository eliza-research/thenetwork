do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'network_prospect_replay_reader') then
    create role network_prospect_replay_reader nologin nobypassrls;
  end if;
end $$;

grant usage on schema platform to network_prospect_replay_reader;
grant select (city, dedupe_hash, phone_hash, reason, permanent, created_at)
  on platform.external_prospect_suppressions to network_prospect_replay_reader;
drop policy if exists permanent_prospect_suppression_replay on platform.external_prospect_suppressions;
create policy permanent_prospect_suppression_replay on platform.external_prospect_suppressions
  for select to network_prospect_replay_reader using (permanent);
