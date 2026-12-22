-- Self-serve hiring manager work-email OTP verification challenges (peon.biz / career).
-- Stores only keyed HMAC-SHA256 digests of email and OTP code (never plaintext secrets).
-- Automatically erased with the member via ON DELETE CASCADE.
create table if not exists network.employer_email_verifications (
  app_id         text not null check (app_id in ('career', 'ntwrk')),
  id             uuid not null,
  member_id      text not null,
  company        text not null check (length(company) between 1 and 80),
  company_domain text not null check (length(company_domain) between 3 and 253),
  email_hash     text not null check (email_hash ~ '^[0-9a-f]{64}$'),
  email_domain   text not null check (length(email_domain) between 3 and 253),
  code_hash      text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts       integer not null default 0 check (attempts >= 0),
  created_at     timestamptz not null,
  expires_at     timestamptz not null check (expires_at > created_at),
  consumed_at    timestamptz,
  verified_at    timestamptz,
  primary key (app_id, id),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists employer_email_verifications_member_idx
  on network.employer_email_verifications (app_id, member_id, created_at desc);

alter table network.employer_email_verifications enable row level security;
alter table network.employer_email_verifications force row level security;
create policy employer_email_verifications_app on network.employer_email_verifications to network_service
  using (app_id = network.current_app_id()) with check (app_id = network.current_app_id());

revoke all on network.employer_email_verifications from public;
grant select, insert, update, delete on network.employer_email_verifications to network_service;
