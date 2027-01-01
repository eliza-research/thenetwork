-- 0132: City-sharded review judge reservation buckets (issue #1681).
--  - Replaces coarse per-app advisory-locked reservations with horizontal
--    (app_id, city_id, bucket_date, shard_id) atomic quota buckets.
--  - Supports >= 60,000 req/day multi-city burst throughput without global lock contention.
--  - Enforces FORCE ROW LEVEL SECURITY scoped to app.app_id for network_service only
--    (zero network_observatory* grants, preserving platform-7 catalog isolation).
-- Runs once (public.__migrations); every step is also safe to run again.

create table if not exists network.review_judge_shard_buckets (
  app_id          text not null,
  city_id         text not null,
  bucket_date     date not null,
  shard_id        smallint not null check (shard_id >= 0 and shard_id < 64),
  requests_used   int not null default 0 check (requests_used >= 0),
  spent_micros    bigint not null default 0 check (spent_micros >= 0),
  updated_at      timestamptz not null default now(),
  primary key (app_id, city_id, bucket_date, shard_id)
);

create index if not exists review_judge_shard_buckets_app_city_date
  on network.review_judge_shard_buckets (app_id, city_id, bucket_date);

revoke all on network.review_judge_shard_buckets from public;
do $$
declare
  r text;
begin
  for r in select rolname from pg_roles where rolname like 'network\_observatory%' loop
    execute format('revoke all on network.review_judge_shard_buckets from %I', r);
  end loop;
end $$;

grant select, insert, update, delete on network.review_judge_shard_buckets to network_service;
alter table network.review_judge_shard_buckets enable row level security;
alter table network.review_judge_shard_buckets force row level security;
drop policy if exists service_all on network.review_judge_shard_buckets;
create policy service_all on network.review_judge_shard_buckets for all to network_service
  using (app_id = current_setting('app.app_id', true))
  with check (app_id = current_setting('app.app_id', true));
