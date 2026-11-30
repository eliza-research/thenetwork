create schema if not exists marketing;

create table if not exists marketing.pending_platform_stops (
  phone_hash    text primary key check (phone_hash ~ '^[0-9a-f]{64}$'),
  reason        text not null check (reason in ('marketing_stop', 'marketing_minor_stop', 'operator_stop', 'rfc8058_unsubscribe')),
  requested_at  timestamptz not null,
  retry_at      timestamptz not null
);
create index if not exists marketing_pending_platform_stops_order_idx
  on marketing.pending_platform_stops (retry_at, phone_hash);

revoke all on marketing.pending_platform_stops from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant usage on schema marketing to network_service;
    grant select, insert, update, delete on marketing.pending_platform_stops to network_service;
  end if;
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant usage on schema marketing to platform_service;
    grant select (phone_hash), delete on marketing.pending_platform_stops to platform_service;
  end if;
end $$;
