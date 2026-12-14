create table if not exists corp.day_receipts (
  revision bigint primary key check (revision > 0),
  day_id text unique not null check (btrim(day_id) <> ''),
  input_hash text not null check (length(input_hash) = 64),
  report jsonb not null check (jsonb_typeof(report) = 'object' and report->>'dayId' = day_id)
);

revoke all on corp.day_receipts from public;
alter table corp.day_receipts enable row level security;
alter table corp.day_receipts force row level security;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert on corp.day_receipts to network_service;
    drop policy if exists service_receipts on corp.day_receipts;
    create policy service_receipts on corp.day_receipts for all to network_service using (true) with check (true);
  end if;
end $$;
