-- 0144: live member vouching tables, standing, and allowance/abuse-slash ledger.
-- Person-scoped in `platform` (zero plaintext PII: only UUIDs, 64-char keyed phone hashes,
-- non-PII short codes, counts, and bounded reason codes).
-- Follows Neon-safe (no custom-GUC function headers) and FORCE ROW LEVEL SECURITY patterns.

create table if not exists platform.member_vouch_standing (
  person_id               uuid primary key references platform.people (id) on delete cascade,
  vouch_code              text unique check (vouch_code is null or vouch_code ~ '^[A-Z2-9]{6,12}$'),
  is_seed_voucher         boolean not null default false,
  seed_allowance          integer check (seed_allowance is null or (seed_allowance >= 0 and seed_allowance <= 1000)),
  clean_meetups           integer not null default 0 check (clean_meetups >= 0),
  abuse_strikes           integer not null default 0 check (abuse_strikes >= 0),
  slashed_vouches         integer not null default 0 check (slashed_vouches >= 0),
  vouching_revoked        boolean not null default false,
  vouching_revoked_reason text check (vouching_revoked_reason is null or length(vouching_revoked_reason) <= 200),
  vouching_revoked_at     timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create index if not exists idx_member_vouch_standing_seed
  on platform.member_vouch_standing (person_id)
  where is_seed_voucher = true;

create table if not exists platform.member_vouches (
  id                 uuid primary key,
  voucher_person_id  uuid not null references platform.people (id) on delete cascade,
  vouchee_person_id  uuid references platform.people (id) on delete cascade,
  vouchee_phone_hash text check (vouchee_phone_hash is null or vouchee_phone_hash ~ '^[0-9a-f]{64}$'),
  origin_app_id      text check (origin_app_id is null or origin_app_id in ('ntwrk', 'friendship', 'love', 'career')),
  status             text not null default 'active'
                     check (status in ('active', 'revoked_abuse', 'revoked_manual', 'expired')),
  revoked_at         timestamptz,
  revoked_reason     text check (revoked_reason is null or length(revoked_reason) <= 200),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint member_vouches_target_present
    check (vouchee_person_id is not null or vouchee_phone_hash is not null),
  constraint member_vouches_no_self_vouch
    check (vouchee_person_id is null or voucher_person_id <> vouchee_person_id),
  constraint member_vouches_revoked_timestamp
    check (status in ('active', 'expired') or revoked_at is not null)
);

create unique index if not exists idx_member_vouches_active_pair
  on platform.member_vouches (voucher_person_id, vouchee_person_id)
  where status = 'active' and vouchee_person_id is not null;

create unique index if not exists idx_member_vouches_active_phone_hash
  on platform.member_vouches (voucher_person_id, vouchee_phone_hash)
  where status = 'active' and vouchee_phone_hash is not null;

create index if not exists idx_member_vouches_vouchee_active
  on platform.member_vouches (vouchee_person_id)
  where status = 'active' and vouchee_person_id is not null;

create index if not exists idx_member_vouches_vouchee_phone_active
  on platform.member_vouches (vouchee_phone_hash)
  where status = 'active' and vouchee_phone_hash is not null;

create index if not exists idx_member_vouches_voucher
  on platform.member_vouches (voucher_person_id, status, created_at desc);

create table if not exists platform.member_vouch_ledger (
  id            uuid primary key,
  person_id     uuid not null references platform.people (id) on delete cascade,
  event_kind    text not null check (event_kind in (
                  'seed_grant',
                  'clean_meetup_earned',
                  'vouch_issued',
                  'abuse_slash',
                  'vouching_suspended',
                  'vouching_restored',
                  'vouch_revoked_manual'
                )),
  delta_vouches integer not null,
  ref_id        text check (ref_id is null or length(ref_id) <= 200),
  reason        text check (reason is null or length(reason) <= 200),
  created_at    timestamptz not null default now()
);

create index if not exists idx_member_vouch_ledger_person_created
  on platform.member_vouch_ledger (person_id, created_at desc);

create unique index if not exists idx_member_vouch_ledger_idempotent
  on platform.member_vouch_ledger (person_id, event_kind, ref_id)
  where ref_id is not null;

revoke all on platform.member_vouch_standing from public;
revoke all on platform.member_vouches from public;
revoke all on platform.member_vouch_ledger from public;

alter table platform.member_vouch_standing enable row level security;
alter table platform.member_vouch_standing force row level security;
alter table platform.member_vouches enable row level security;
alter table platform.member_vouches force row level security;
alter table platform.member_vouch_ledger enable row level security;
alter table platform.member_vouch_ledger force row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.member_vouch_standing to platform_service;
    revoke truncate on platform.member_vouch_standing from platform_service;
    drop policy if exists member_vouch_standing_platform_service on platform.member_vouch_standing;
    create policy member_vouch_standing_platform_service on platform.member_vouch_standing
      for all to platform_service using (true) with check (true);

    grant select, insert, update, delete on platform.member_vouches to platform_service;
    revoke truncate on platform.member_vouches from platform_service;
    drop policy if exists member_vouches_platform_service on platform.member_vouches;
    create policy member_vouches_platform_service on platform.member_vouches
      for all to platform_service using (true) with check (true);

    grant select, insert, delete on platform.member_vouch_ledger to platform_service;
    revoke update, truncate on platform.member_vouch_ledger from platform_service;
    drop policy if exists member_vouch_ledger_platform_service on platform.member_vouch_ledger;
    create policy member_vouch_ledger_platform_service on platform.member_vouch_ledger
      for all to platform_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on platform.member_vouch_standing to network_service;
    revoke truncate on platform.member_vouch_standing from network_service;
    drop policy if exists member_vouch_standing_network_service on platform.member_vouch_standing;
    create policy member_vouch_standing_network_service on platform.member_vouch_standing
      for all to network_service using (true) with check (true);

    grant select, insert, update, delete on platform.member_vouches to network_service;
    revoke truncate on platform.member_vouches from network_service;
    drop policy if exists member_vouches_network_service on platform.member_vouches;
    create policy member_vouches_network_service on platform.member_vouches
      for all to network_service using (true) with check (true);

    grant select, insert, delete on platform.member_vouch_ledger to network_service;
    revoke update, truncate on platform.member_vouch_ledger from network_service;
    drop policy if exists member_vouch_ledger_network_service on platform.member_vouch_ledger;
    create policy member_vouch_ledger_network_service on platform.member_vouch_ledger
      for all to network_service using (true) with check (true);
  end if;
end $$;
