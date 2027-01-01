-- 0133: Immutable TCPA express consent and FCC cross-channel revocation audit log (Issue #1682).
-- Stores SHA-256 commitments of phone, IP, session, and opt-in wording text per
-- (person_id_hash, channel_type, brand_family) with strict append-only enforcement and FORCE RLS.

create table if not exists platform.tcpa_consent_proofs (
  id                     text primary key,
  idempotency_key        text unique,
  person_id_hash         text check (person_id_hash is null or char_length(person_id_hash) = 64),
  phone_hash             text not null check (char_length(phone_hash) = 64),
  channel_type           text not null check (channel_type in (
                           'blooio', 'twilio_sms', 'twilio_rcs', 'whatsapp', 'telegram', 'mcp', 'web_email'
                         )),
  brand_family           text not null check (brand_family in ('ntwrk', 'slop', 'peon', 'friends')),
  action                 text not null check (action in ('opt_in', 'opt_out_channel', 'universal_stop')),
  source                 text not null,
  ip_hash                text check (ip_hash is null or char_length(ip_hash) = 64),
  session_hash           text check (session_hash is null or char_length(session_hash) = 64),
  opt_in_text_hash       text not null check (char_length(opt_in_text_hash) = 64),
  wording_version        text,
  revocation_phrase_kind text,
  proof_hash             text not null check (char_length(proof_hash) = 64),
  recorded_at            timestamptz not null default now()
);

create index if not exists tcpa_consent_proofs_phone_recorded_idx
  on platform.tcpa_consent_proofs (phone_hash, recorded_at desc);

create index if not exists tcpa_consent_proofs_scope_recorded_idx
  on platform.tcpa_consent_proofs (phone_hash, channel_type, brand_family, recorded_at desc);

create or replace function platform.tcpa_consent_proofs_append_only()
returns trigger
language plpgsql
as $$
begin
  raise exception 'platform.tcpa_consent_proofs is append-only';
end $$;

drop trigger if exists tcpa_consent_proofs_no_change on platform.tcpa_consent_proofs;
create trigger tcpa_consent_proofs_no_change
  before update or delete on platform.tcpa_consent_proofs
  for each row execute function platform.tcpa_consent_proofs_append_only();

drop trigger if exists tcpa_consent_proofs_no_truncate on platform.tcpa_consent_proofs;
create trigger tcpa_consent_proofs_no_truncate
  before truncate on platform.tcpa_consent_proofs
  for each statement execute function platform.tcpa_consent_proofs_append_only();

revoke all on platform.tcpa_consent_proofs from public;
alter table platform.tcpa_consent_proofs enable row level security;
alter table platform.tcpa_consent_proofs force row level security;

do $$
declare
  role_name text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert on platform.tcpa_consent_proofs to network_service;
    drop policy if exists service_select on platform.tcpa_consent_proofs;
    create policy service_select on platform.tcpa_consent_proofs
      for select to network_service using (true);
    drop policy if exists service_insert on platform.tcpa_consent_proofs;
    create policy service_insert on platform.tcpa_consent_proofs
      for insert to network_service with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert on platform.tcpa_consent_proofs to platform_service;
    drop policy if exists platform_select on platform.tcpa_consent_proofs;
    create policy platform_select on platform.tcpa_consent_proofs
      for select to platform_service using (true);
    drop policy if exists platform_insert on platform.tcpa_consent_proofs;
    create policy platform_insert on platform.tcpa_consent_proofs
      for insert to platform_service with check (true);
  end if;

  foreach role_name in array array[
    'network_observatory',
    'network_observatory_ntwrk',
    'network_observatory_slop',
    'network_observatory_peon',
    'network_observatory_friends',
    'network_observatory_cross_app',
    'network_observatory_audit',
    'network_analytics'
  ] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on platform.tcpa_consent_proofs from %I', role_name);
    end if;
  end loop;
end $$;
