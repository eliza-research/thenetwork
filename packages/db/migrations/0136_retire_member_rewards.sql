update platform.inbound
set response = null, replies = '[]'::jsonb, receipt = null, receipt_hash = null
where status = 'done' and response->>'reason' = 'contribution_history';

update network.network_state s
set state = jsonb_set(
  (s.state - 'fraud' - 'fraudSeq') #- '{plans,counters,reachExtra}',
  '{members}',
  (select coalesce(jsonb_agg(member - 'joinedLedger' - 'activated' order by n), '[]'::jsonb)
   from jsonb_array_elements(s.state->'members') with ordinality as members(member, n))
)
where jsonb_typeof(s.state->'members') = 'array'
  and (s.state ? 'fraud' or s.state ? 'fraudSeq' or s.state #> '{plans,counters,reachExtra}' is not null
    or s.state @? '$.members[*].joinedLedger' or s.state @? '$.members[*].activated');

-- Remove only the retired flags from a report. Keep attendance and repeat consent.
update network.network_state s
set state = jsonb_set(s.state, '{opps}', (
  select jsonb_agg(case when jsonb_typeof(opp->'post') = 'object' and opp->'post' <> '{}'::jsonb
    then jsonb_set(opp, '{post}', (
      select jsonb_object_agg(id, report - 'worthwhile' - 'confirmedRoster')
      from jsonb_each(opp->'post') as reports(id, report)
    ))
    else opp end order by n)
  from jsonb_array_elements(s.state->'opps') with ordinality as opps(opp, n)
))
where jsonb_typeof(s.state->'opps') = 'array'
  and (s.state @? '$.opps[*].post.*.worthwhile' or s.state @? '$.opps[*].post.*.confirmedRoster');

drop table if exists network.capital_events;
drop view if exists network.cost_ledger_rolling_30d_per_mau;
-- Dropping the cohort columns also removes their indexes and constraints.
-- Old cost kinds stay readable. Enforce the original set on every new write.
do $$
begin
  if exists (select from information_schema.columns
             where table_schema = 'network' and table_name = 'cost_ledger' and column_name = 'cohort_id') then
    alter table network.cost_ledger
      drop column if exists cohort_id,
      drop column if exists tier,
      drop column if exists age_band,
      drop constraint if exists cost_ledger_kind_check,
      add constraint cost_ledger_kind_check
        check (kind in ('llm', 'photo_rating', 'otp_verify', 'blooio_line', 'sms_fallback', 'other')) not valid;
    if not exists (select from network.cost_ledger
                   where kind not in ('llm', 'photo_rating', 'otp_verify', 'blooio_line', 'sms_fallback', 'other')) then
      alter table network.cost_ledger validate constraint cost_ledger_kind_check;
    end if;
  end if;
end $$;

drop table if exists
  corp.treasury_ledger, corp.ownership_units, corp.member_assembly_votes, corp.sponsorship_deals,
  corp.demand_offers, corp.compute_batches, corp.missions, corp.video_sessions,
  corp.evolution_proposals, corp.flywheel_exports, corp.cost_per_mau_daily;
drop schema if exists corp;
