-- Autonomous marketing orchestration schema (apps/marketing).
-- Applied by packages/db/migrate.ts as repeatable 9004_marketing_schema (idempotent),
-- after roles exist, so the deployed service login never needs CREATE rights.
-- Hard walls:
--   1. Isolated from platform.*, network.*, and packages/capital (zero cash/capital crossover).
--   2. Paid external workers/creators/interviewees must be 18+ (inv_adult_only_paid).
--   3. Proof verification required before Tier 4 payout (inv_proof_required_before_payout).
--   4. slop.cash hooks stay disabled_stub by default (inv_slop_cash_disabled).

create schema if not exists marketing;

-- 1. Campaigns (NYC-first $10,000 cap, multi-city ready)
create table if not exists marketing.campaigns (
  id                   text primary key default gen_random_uuid()::text,
  slug                 text not null unique check (length(btrim(slug)) > 0),
  name                 text not null check (length(btrim(name)) > 0),
  city                 text not null default 'nyc',
  app_id               text not null check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  tier                 smallint not null default 1 check (tier in (1, 2, 3, 4)),
  risk_zone            text not null default 'zone_2_amber'
                       check (risk_zone in ('zone_1_green', 'zone_2_amber', 'zone_3_red')),
  risk_dial            text not null default 'conservative'
                       check (risk_dial in ('normal', 'conservative', 'balanced', 'blitz', 'lockdown')),
  monthly_budget_cents integer not null default 1000000 check (monthly_budget_cents >= 0),
  daily_cap_cents      integer not null default 100000 check (daily_cap_cents >= 0),
  max_task_cents       integer not null default 150000 check (max_task_cents >= 0),
  reserved_cents       integer not null default 0 check (reserved_cents >= 0),
  spent_cents          integer not null default 0 check (spent_cents >= 0),
  daily_spent_cents    integer not null default 0 check (daily_spent_cents >= 0),
  billing_armed        boolean not null default false,
  slop_cash_enabled    boolean not null default false,
  status               text not null default 'active'
                       check (status in ('draft', 'active', 'paused', 'completed', 'archived')),
  metadata             jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint chk_campaigns_budget_cap check (reserved_cents + spent_cents <= monthly_budget_cents)
);
create index if not exists marketing_campaigns_city_status_idx
  on marketing.campaigns (city, status);

-- 2. Subscription-connected branded agents (Chadwick, Sloane, Peon, Venn, The Operator)
create table if not exists marketing.agents (
  id                   text primary key default gen_random_uuid()::text,
  persona_id           text not null unique
                       check (persona_id in ('chadwick', 'sloane', 'peon', 'venn', 'operator', 'eliza')),
  display_name         text not null check (length(btrim(display_name)) > 0),
  app_id               text not null check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  provider             text not null check (provider in ('chatgpt', 'claude', 'gemini', 'surplus')),
  failover_provider    text check (failover_provider is null or failover_provider in ('chatgpt', 'claude', 'gemini', 'surplus')),
  auth_mode            text not null default 'cli'
                       check (auth_mode in ('cli', 'mcp', 'oauth', 'browser', 'api', 'api_key')),
  session_ref          text not null default '',
  session_healthy      boolean not null default true,
  daily_turn_cap       integer not null default 60 check (daily_turn_cap >= 0),
  turns_used_today     integer not null default 0 check (turns_used_today >= 0),
  cooldown_until       timestamptz,
  status               text not null default 'idle'
                       check (status in ('idle', 'running', 'cooldown', 'rate_limited', 'paused_stop')),
  config               jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists marketing_agents_provider_status_idx
  on marketing.agents (provider, status);

-- 3. Tier 2 local hardware slots (1x MacBook host + 1x Dedicated Android + 1x Dedicated iPhone)
create table if not exists marketing.devices (
  id                   text primary key default gen_random_uuid()::text,
  label                text not null unique check (length(btrim(label)) > 0),
  platform             text not null check (platform in ('macbook', 'android', 'ios')),
  host_machine         text not null default 'local-macbook',
  serial_or_udid       text not null unique check (length(btrim(serial_or_udid)) > 0),
  assigned_persona     text check (assigned_persona is null or assigned_persona in ('chadwick', 'sloane', 'peon', 'venn', 'operator', 'eliza')),
  sim_carrier          text,
  wifi_disabled        boolean not null default true,
  battery_pct          smallint not null default 60 check (battery_pct between 0 and 100),
  temp_c               numeric(4, 1) not null default 30.0 check (temp_c >= -10.0 and temp_c <= 85.0),
  warmup_day           integer not null default 0 check (warmup_day >= 0),
  warmup_stage         text not null default 'birth_passive'
                       check (warmup_stage in ('birth_passive', 'light_organic', 'branded_cadence', 'steady_state')),
  daily_actions_used   integer not null default 0 check (daily_actions_used >= 0),
  daily_action_cap     integer not null default 0 check (daily_action_cap >= 0),
  lease_holder         text,
  lease_expires_at     timestamptz,
  status               text not null default 'online'
                       check (status in ('online', 'leased', 'charging_wait', 'thermal_cooldown', 'needs_takeover', 'offline')),
  last_seen_at         timestamptz not null default now(),
  created_at           timestamptz not null default now()
);
alter table marketing.devices add column if not exists daily_action_utc_day integer
  not null default (floor(extract(epoch from now()) / 86400))::integer;
create index if not exists marketing_devices_platform_status_idx
  on marketing.devices (platform, status);

-- 4. Social, email, gig-platform, QR, and print channels/accounts owned by the marketing engine
create table if not exists marketing.channels_and_accounts (
  id                   text primary key default gen_random_uuid()::text,
  agent_id             text references marketing.agents (id) on delete set null,
  device_id            text references marketing.devices (id) on delete set null,
  app_id               text not null check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  platform             text not null
                       check (platform in ('x', 'instagram', 'tiktok', 'youtube', 'reddit', 'email', 'craigslist', 'rentahuman', 'backstage', 'trusted_herd', 'collabstr', 'passionfroot', 'luma', 'eventbrite', 'dub', 'print', 'venue', 'sms_opted_in', 'other')),
  handle               text not null check (length(btrim(handle)) > 0),
  city                 text not null default 'nyc',
  auth_ref             text,
  warmup_day           integer not null default 0 check (warmup_day >= 0),
  daily_post_cap       integer not null default 5 check (daily_post_cap >= 0),
  posts_today          integer not null default 0 check (posts_today >= 0),
  status               text not null default 'active'
                       check (status in ('warming', 'active', 'cooldown', 'suspended', 'disabled', 'needs_takeover', 'retired')),
  metadata             jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (platform, handle)
);
create index if not exists marketing_channels_agent_idx
  on marketing.channels_and_accounts (agent_id, status);
create index if not exists marketing_channels_device_idx
  on marketing.channels_and_accounts (device_id) where device_id is not null;

-- 5. External humans, contacts, street workers, creators, agencies, printers, venues & global STOP fence
create table if not exists marketing.humans (
  id                   text primary key default gen_random_uuid()::text,
  contact_key          text not null unique check (length(btrim(contact_key)) > 0),
  display_name         text not null check (length(btrim(display_name)) > 0),
  role                 text not null
                       check (role in ('applicant', 'street_worker', 'event_activator', 'creator', 'agency', 'printer', 'venue', 'vip', 'community')),
  source_channel       text not null
                       check (source_channel in ('craigslist', 'rentahuman', 'backstage', 'trusted_herd', 'collabstr', 'passionfroot', 'agency_email', 'youtube', 'tiktok', 'instagram', 'x', 'reddit', 'luma', 'eventbrite', 'nyc_open_data', 'nys_sla', 'hn', 'github', 'arxiv', 'email', 'venue', 'sms_opted_in', 'referral', 'other')),
  city                 text not null default 'nyc',
  neighborhood         text,
  email                text,
  phone_hash           text,
  handle               text,
  profile_url          text,
  age_years            smallint check (age_years is null or (age_years >= 0 and age_years <= 120)),
  age_verified         boolean not null default false,
  w9_verified          boolean not null default false,
  w9_verified_at       timestamptz,
  contract_signed      boolean not null default false,
  contract_signed_at   timestamptz,
  payout_rail          text not null default 'none'
                       check (payout_rail in ('none', 'fiat_stripe', 'fiat_tremendous', 'usdc_direct', 'agency_invoice', 'platform_escrow', 'slop_cash')),
  payout_account_ref   text,
  screening_score      smallint check (screening_score is null or (screening_score between 0 and 100)),
  stopped              boolean not null default false,
  stop_reason          text,
  stopped_at           timestamptz,
  banned               boolean not null default false,
  ban_reason           text,
  daily_sends_today    integer not null default 0 check (daily_sends_today >= 0),
  last_contacted_at    timestamptz,
  metadata             jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists marketing_humans_city_role_idx
  on marketing.humans (city, role);
create index if not exists marketing_humans_stopped_idx
  on marketing.humans (stopped) where stopped = true;
create index if not exists marketing_humans_banned_idx
  on marketing.humans (banned) where banned = true;
alter table marketing.humans
  add column if not exists phone_hash text,
  add column if not exists platform_phone_hash text;
create index if not exists marketing_humans_phone_hash_idx
  on marketing.humans (phone_hash) where phone_hash is not null;
create index if not exists marketing_humans_platform_phone_hash_idx
  on marketing.humans (platform_phone_hash) where platform_phone_hash is not null;

-- 6. Tasks (street fliering shifts, event activations, creator videos, agency bookings, print orders, OSS dev bounties)
create table if not exists marketing.tasks (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  agent_id             text references marketing.agents (id) on delete set null,
  human_id             text references marketing.humans (id) on delete set null,
  tier                 smallint not null check (tier in (1, 2, 3, 4)),
  task_kind            text not null
                       check (task_kind in ('street_fliering', 'event_activation', 'creator_video', 'agency_booking', 'print_order', 'digital_outreach', 'discovery', 'oss_dev_bounty')),
  app_id               text not null default 'all' check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  city                 text not null default 'nyc',
  neighborhood         text,
  title                text not null check (length(btrim(title)) > 0),
  brief_text           text not null check (length(btrim(brief_text)) > 0),
  vendor_channel       text not null
                       check (vendor_channel in ('craigslist', 'rentahuman', 'backstage', 'trusted_herd', 'collabstr', 'passionfroot', 'agency_email', 'creator_direct', 'print_local', 'print_api', 'internal', 'slop_cash')),
  worker_age_years     smallint check (worker_age_years is null or (worker_age_years >= 0 and worker_age_years <= 120)),
  amount_cents         integer not null default 0 check (amount_cents >= 0),
  bonus_cap_cents      integer not null default 0 check (bonus_cap_cents >= 0),
  qr_batch_code        text unique,
  short_url            text,
  payout_rail          text not null default 'fiat_stripe'
                       check (payout_rail in ('none', 'fiat_stripe', 'fiat_tremendous', 'usdc_direct', 'agency_invoice', 'platform_escrow', 'slop_cash')),
  proof_verified       boolean not null default false,
  status               text not null default 'drafted'
                       check (status in ('drafted', 'posted_or_emailed', 'applicant_screened', 'contract_sent', 'hired', 'shift_active', 'proof_submitted', 'proof_verified', 'payout_queued', 'paid', 'disputed', 'cancelled')),
  scheduled_start_at   timestamptz,
  scheduled_end_at     timestamptz,
  paid_at              timestamptz,
  metadata             jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint chk_tasks_adult_when_hired check (
    tier < 4
    or status not in ('hired', 'shift_active', 'proof_submitted', 'proof_verified', 'payout_queued', 'paid')
    or (worker_age_years is not null and worker_age_years >= 18)
  ),
  constraint chk_tasks_adult_when_paid check (
    status <> 'paid'
    or (worker_age_years is not null and worker_age_years >= 18)
    or tier < 4
  ),
  constraint chk_tasks_proof_before_paid check (
    status <> 'paid'
    or tier < 4
    or proof_verified = true
  ),
  constraint chk_tasks_positive_paid_amount check (
    status <> 'paid'
    or amount_cents > 0
  ),
  constraint chk_tasks_slop_cash_oss_only check (
    payout_rail <> 'slop_cash'
    or task_kind = 'oss_dev_bounty'
  )
);
create index if not exists marketing_tasks_campaign_status_idx
  on marketing.tasks (campaign_id, status);
create index if not exists marketing_tasks_human_idx
  on marketing.tasks (human_id) where human_id is not null;
create index if not exists marketing_tasks_city_kind_idx
  on marketing.tasks (city, task_kind, status);

-- 7. Proofs of work (GPS shift check-ins, public creator video URLs, FTC #Ad & NY §§ 50-51 releases, QR counts)
create table if not exists marketing.proofs (
  id                           text primary key default gen_random_uuid()::text,
  task_id                      text not null references marketing.tasks (id) on delete cascade,
  human_id                     text references marketing.humans (id) on delete set null,
  proof_kind                   text not null
                               check (proof_kind in ('street_shift', 'creator_video', 'event_checkin', 'agency_recap', 'print_receipt', 'oss_pr_merge')),
  evidence_url                 text,
  checkin_media_hashes         jsonb not null default '[]'::jsonb,
  geo_time_valid               boolean not null default false,
  qr_scans_count               integer not null default 0 check (qr_scans_count >= 0),
  verified_signups_count       integer not null default 0 check (verified_signups_count >= 0),
  ftc_disclosed                boolean not null default false,
  likeness_releases_count      integer not null default 0 check (likeness_releases_count >= 0),
  featured_interviewees_count  integer not null default 0 check (featured_interviewees_count >= 0),
  likeness_release_ok          boolean not null default false,
  verifier_verdict             text not null default 'pending'
                               check (verifier_verdict in ('pending', 'verified', 'rejected')),
  verifier_notes               text,
  verified_at                  timestamptz,
  created_at                   timestamptz not null default now(),
  constraint chk_proofs_creator_video_verified check (
    verifier_verdict <> 'verified'
    or proof_kind <> 'creator_video'
    or (
      evidence_url is not null
      and length(btrim(evidence_url)) > 0
      and ftc_disclosed = true
      and likeness_release_ok = true
      and likeness_releases_count >= featured_interviewees_count
    )
  )
);
alter table marketing.proofs add column if not exists shift_done boolean not null default false;
create index if not exists marketing_proofs_task_verdict_idx
  on marketing.proofs (task_id, verifier_verdict);

-- 8. Outbound & inbound outreach messages (email, Craigslist relay, agency RFPs, creator briefs, reminders)
create table if not exists marketing.outreach_messages (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text references marketing.campaigns (id) on delete set null,
  task_id              text references marketing.tasks (id) on delete set null,
  agent_id             text references marketing.agents (id) on delete set null,
  human_id             text references marketing.humans (id) on delete set null,
  channel              text not null
                       check (channel in ('email', 'craigslist', 'craigslist_relay', 'rentahuman', 'backstage', 'collabstr', 'passionfroot', 'youtube', 'tiktok', 'instagram', 'x', 'x_dm', 'ig_dm', 'venue', 'sms_opted_in', 'eliza_deliver', 'other')),
  tier                 smallint not null default 1 check (tier in (1, 2, 3, 4)),
  direction            text not null default 'outbound' check (direction in ('outbound', 'inbound')),
  provider_used        text check (provider_used is null or provider_used in ('chatgpt', 'claude', 'gemini', 'surplus', 'template')),
  template_id          text,
  subject              text,
  body_text            text not null check (length(btrim(body_text)) > 0),
  leak_check_pass      boolean not null default true,
  external_message_id  text,
  status               text not null default 'drafted',
  sent_at              timestamptz,
  created_at           timestamptz not null default now()
);
alter table marketing.outreach_messages
  add column if not exists gmail_recipient text,
  add column if not exists gmail_opening_at timestamptz;
do $$
begin
  if not exists (
    select from pg_constraint
    where conrelid = 'marketing.outreach_messages'::regclass and conname = 'chk_outreach_review_status'
  ) then
    alter table marketing.outreach_messages
      drop constraint if exists outreach_messages_status_check,
      add constraint chk_outreach_review_status check (status in (
        'drafted', 'dry_run', 'queued', 'sent', 'delivered', 'replied', 'bounced', 'blocked_stop', 'blocked_policy', 'failed',
        'gmail_pending', 'gmail_opening', 'gmail_review', 'gmail_uncertain', 'gmail_discarded'
      ));
  end if;
end $$;
create index if not exists marketing_outreach_human_created_idx
  on marketing.outreach_messages (human_id, created_at desc);
create index if not exists marketing_outreach_task_idx
  on marketing.outreach_messages (task_id, status) where task_id is not null;
create index if not exists marketing_outreach_external_msg_idx
  on marketing.outreach_messages (external_message_id) where external_message_id is not null;
create index if not exists marketing_outreach_gmail_recipient_idx
  on marketing.outreach_messages (lower(btrim(gmail_recipient))) where gmail_recipient is not null;

-- 9. Attribution events (serialized QR scans, shortlink clicks, verified 18+ signups, release signatures)
create table if not exists marketing.attribution_events (
  id                   bigserial primary key,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  task_id              text references marketing.tasks (id) on delete set null,
  human_id             text references marketing.humans (id) on delete set null,
  qr_batch_code        text,
  app_id               text not null check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  city                 text not null default 'nyc',
  event_type           text not null
                       check (event_type in ('qr_scan', 'site_visit', 'link_click', 'signup_started', 'signup_verified_18plus', 'signup_verified_adult', 'release_signed', 'video_view', 'video_view_snapshot')),
  count                integer not null default 1 check (count >= 0),
  dedupe_key           text unique,
  subject_hash         text,
  is_adult_verified    boolean not null default false,
  fraud_flagged        boolean not null default false,
  metadata             jsonb not null default '{}'::jsonb,
  occurred_at          timestamptz not null default now(),
  created_at           timestamptz not null default now(),
  constraint chk_attribution_verified_adult check (
    event_type not in ('signup_verified_18plus', 'signup_verified_adult')
    or is_adult_verified = true
  )
);
create index if not exists marketing_attribution_batch_type_idx
  on marketing.attribution_events (qr_batch_code, event_type, occurred_at desc);
create index if not exists marketing_attribution_campaign_idx
  on marketing.attribution_events (campaign_id, occurred_at desc);
create index if not exists idx_attribution_campaign_created
  on marketing.attribution_events (campaign_id, event_type, created_at desc);

-- 10. Append-only budget & spend circuit-breaker ledger (isolated from packages/capital)
create table if not exists marketing.budget_ledger (
  id                   bigserial primary key,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  task_id              text references marketing.tasks (id) on delete set null,
  human_id             text references marketing.humans (id) on delete set null,
  adapter_id           text not null check (length(btrim(adapter_id)) > 0),
  tier                 smallint not null check (tier in (1, 2, 3, 4)),
  track                text check (track is null or track in ('street_fliering', 'creator_video', 'event_activation', 'print_qr', 'agency_reserve', 'tier3_api', 'oss_dev_bounty')),
  amount_cents         integer not null check (amount_cents > 0),
  entry_type           text not null check (entry_type in ('dry_run', 'reserve', 'commit', 'release', 'refund')),
  from_reserve         boolean not null default false,
  payout_rail          text not null default 'none'
                       check (payout_rail in ('none', 'fiat_stripe', 'fiat_tremendous', 'usdc_direct', 'agency_invoice', 'platform_escrow', 'card_api', 'slop_cash')),
  idempotency_key      text not null unique check (length(btrim(idempotency_key)) > 0),
  external_ref         text,
  notes                text,
  created_at           timestamptz not null default now()
);
alter table marketing.budget_ledger
  add column if not exists from_reserve boolean not null default false;
alter table marketing.budget_ledger
  add column if not exists adjusts_entry_id bigint references marketing.budget_ledger (id)
  check (adjusts_entry_id is null or entry_type in ('release', 'refund'));
create index if not exists marketing_budget_campaign_created_idx
  on marketing.budget_ledger (campaign_id, created_at desc);
create index if not exists idx_budget_ledger_campaign_day
  on marketing.budget_ledger (campaign_id, entry_type, created_at desc);
create index if not exists marketing_budget_task_idx
  on marketing.budget_ledger (task_id) where task_id is not null;
create index if not exists marketing_budget_adjustment_idx
  on marketing.budget_ledger (adjusts_entry_id) where adjusts_entry_id is not null;
create or replace view marketing.budget_daily_activity as
  select campaign_id, created_at as window_at, amount_cents as delta_cents
  from marketing.budget_ledger
  where entry_type = 'reserve' or (entry_type = 'commit' and not from_reserve)
  union all
  select source.campaign_id, source.created_at, -adjustment.amount_cents
  from marketing.budget_ledger source
  join marketing.budget_ledger adjustment on adjustment.adjusts_entry_id = source.id
    and adjustment.campaign_id = source.campaign_id and adjustment.task_id is not distinct from source.task_id
  where (source.entry_type = 'reserve' and adjustment.entry_type = 'release')
    or (source.entry_type = 'commit' and not source.from_reserve and adjustment.entry_type = 'refund');

create table if not exists marketing.fiat_payouts (
  task_id              text primary key references marketing.tasks (id),
  proof_id             text not null references marketing.proofs (id),
  worker_id            text not null,
  binding_version      text not null check (length(btrim(binding_version)) > 0),
  rail                 text not null check (rail in ('fiat_stripe', 'fiat_tremendous')),
  realm                text not null check (realm in ('sandbox', 'live')),
  provider_account     text not null check (length(btrim(provider_account)) > 0),
  funding_ref          text not null check (length(btrim(funding_ref)) > 0),
  destination_ref      text not null check (length(btrim(destination_ref)) > 0),
  amount_cents         integer not null check (amount_cents > 0),
  currency             text not null default 'usd' check (currency = 'usd'),
  correlation          text not null unique,
  state                text not null check (state in ('in_doubt', 'settled', 'no_effect')),
  terminal_ref         text check (length(btrim(terminal_ref)) > 0),
  claimed_at           timestamptz not null,
  resolved_at          timestamptz,
  check ((state = 'in_doubt') = (terminal_ref is null)),
  check ((terminal_ref is null) = (resolved_at is null)),
  unique (rail, realm, provider_account, terminal_ref)
);
create or replace view marketing.fiat_payout_holds as
  select task.campaign_id, sum(payout.amount_cents)::int as held
  from marketing.fiat_payouts payout join marketing.tasks task on task.id = payout.task_id
  where payout.state = 'in_doubt'
  group by task.campaign_id;

-- 11. Disabled-by-default slop.cash integration metadata (inv_slop_cash_disabled)
create table if not exists marketing.slop_cash_hooks (
  id                   text primary key default gen_random_uuid()::text,
  task_id              text not null unique references marketing.tasks (id) on delete cascade,
  repo_slug            text not null default 'eliza-research/thenetwork',
  issue_number         integer check (issue_number is null or issue_number > 0),
  vault_chain          text not null default 'base'
                       check (vault_chain in ('base', 'solana', 'robinhood_4663')),
  estimated_usdc_cents integer not null default 0 check (estimated_usdc_cents >= 0),
  enabled              boolean not null default false,
  hook_state           text not null default 'disabled_stub'
                       check (hook_state in ('disabled_stub', 'ready_for_sync', 'manifest_submitted', 'month_closed', 'settled_onchain', 'rejected')),
  external_tx_hash     text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint chk_slop_cash_disabled_fence check (
    enabled = true or hook_state = 'disabled_stub'
  )
);
create index if not exists marketing_slop_cash_state_idx
  on marketing.slop_cash_hooks (hook_state);

-- 12. Contextual Thompson-Sampling Bandit arms (Pass 2)
create table if not exists marketing.bandit_arms (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  arm_key              text not null check (length(btrim(arm_key)) > 0),
  label                text not null check (length(btrim(label)) > 0),
  track                text not null check (length(btrim(track)) > 0),
  alpha                double precision not null default 1.0 check (alpha > 0),
  beta                 double precision not null default 1.0 check (beta > 0),
  weight               double precision not null default 0.0 check (weight >= 0 and weight <= 1),
  spend_cents          integer not null default 0 check (spend_cents >= 0),
  signups              integer not null default 0 check (signups >= 0),
  stop_events          integer not null default 0 check (stop_events >= 0),
  total_contacts       integer not null default 0 check (total_contacts >= 0),
  status               text not null default 'active'
                       check (status in ('active', 'killed', 'paused')),
  updated_at           timestamptz not null default now(),
  unique (campaign_id, arm_key)
);
create index if not exists idx_bandit_arms_campaign_status
  on marketing.bandit_arms (campaign_id, status);

-- 13. Zero-Human BD Venue & Event-Host Deals (Pass 2)
create table if not exists marketing.bd_deals (
  id                       text primary key default gen_random_uuid()::text,
  campaign_id              text not null references marketing.campaigns (id) on delete cascade,
  city                     text not null default 'nyc',
  venue_name               text not null check (length(btrim(venue_name)) > 0),
  vertical                 text not null check (vertical in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  contact_email            text,
  business_phone           text,
  stage                    text not null default 'prospect'
                           check (stage in ('prospect', 'enriched', 'pitched', 'negotiating', 'contracted', 'kit_shipped', 'live', 'audited', 'closed_lost')),
  offered_cents            integer not null default 0 check (offered_cents >= 0),
  phone_callback_verified  boolean not null default false,
  contract_hash            text,
  contract_text            text,
  contract_accepted_at     timestamptz,
  qr_batch_id              text,
  notes                    text,
  audit_due_at             timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists idx_bd_deals_campaign_stage
  on marketing.bd_deals (campaign_id, stage, updated_at desc);

-- 14. Serialized QR Batches (Pass 2)
create table if not exists marketing.qr_batches (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  city                 text not null default 'nyc',
  batch_code           text not null unique check (length(btrim(batch_code)) > 0),
  destination_url      text not null check (length(btrim(destination_url)) > 0),
  dub_link_id          text,
  print_qty            integer not null default 0 check (print_qty >= 0),
  assigned_to_type     text check (assigned_to_type is null or assigned_to_type in ('human', 'bd_deal')),
  assigned_to_id       text,
  scans                integer not null default 0 check (scans >= 0),
  verified_signups     integer not null default 0 check (verified_signups >= 0),
  created_at           timestamptz not null default now()
);
create index if not exists idx_qr_batches_campaign_code
  on marketing.qr_batches (campaign_id, batch_code);

-- 15. 18-Archetype High-Status VIP Prospects (Pass 2)
create table if not exists marketing.vip_prospects (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  city                 text not null default 'nyc',
  name                 text not null check (length(btrim(name)) > 0),
  archetype            text not null check (length(btrim(archetype)) > 0),
  organization         text,
  public_source        text not null check (length(btrim(public_source)) > 0),
  source_url           text,
  prestige_score       smallint not null default 0 check (prestige_score between 0 and 100),
  contact_email        text,
  invite_draft         text,
  status               text not null default 'discovered'
                       check (status in ('discovered', 'scored', 'drafted', 'invited', 'replied', 'onboarded', 'declined')),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists idx_vip_prospects_campaign_status
  on marketing.vip_prospects (campaign_id, status, prestige_score desc);

-- 16. 5-Agent Short-Form Funny Video Factory Assets (Pass 2)
create table if not exists marketing.video_assets (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  agent_id             text references marketing.agents (id) on delete set null,
  title                text not null check (length(btrim(title)) > 0),
  hook                 text not null check (length(btrim(hook)) > 0),
  script               text not null check (length(btrim(script)) > 0),
  stage                text not null default 'trend'
                       check (stage in ('trend', 'script', 'voice_render', 'qa', 'published', 'measured', 'killed')),
  video_url            text,
  platform             text,
  views                integer not null default 0 check (views >= 0),
  retention_3s_pct     numeric(5, 2) not null default 0 check (retention_3s_pct >= 0 and retention_3s_pct <= 100),
  signups              integer not null default 0 check (signups >= 0),
  ftc_disclosed        boolean not null default false,
  sponsored            boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists idx_video_assets_campaign_stage
  on marketing.video_assets (campaign_id, stage, updated_at desc);

-- 17. Anti-Fraud & Vesting Claims Ledger (Pass 2)
create table if not exists marketing.antifraud_claims (
  id                   text primary key default gen_random_uuid()::text,
  campaign_id          text not null references marketing.campaigns (id) on delete cascade,
  person_key           text not null check (length(btrim(person_key)) > 0),
  worker_id            text references marketing.humans (id) on delete set null,
  task_id              text references marketing.tasks (id) on delete set null,
  phone_line_type      text not null default 'unknown'
                       check (phone_line_type in ('postpaid', 'prepaid', 'mvno', 'voip', 'landline', 'unknown')),
  media_hash           text,
  cluster_id           text,
  vesting_tier         smallint not null default 1 check (vesting_tier between 0 and 4),
  amount_cents         integer not null default 0 check (amount_cents >= 0),
  status               text not null default 'vesting'
                       check (status in ('vesting', 'approved', 'quarantined', 'rejected')),
  reason               text,
  created_at           timestamptz not null default now()
);
create index if not exists idx_antifraud_claims_campaign_status
  on marketing.antifraud_claims (campaign_id, status, created_at desc);
create index if not exists idx_antifraud_claims_person_key
  on marketing.antifraud_claims (person_key);
create index if not exists idx_antifraud_claims_media_hash
  on marketing.antifraud_claims (media_hash) where media_hash is not null;

-- Additional composite operational indexes (Pass 2)
create index if not exists idx_tasks_campaign_status
  on marketing.tasks (campaign_id, status, created_at desc);
create index if not exists idx_proofs_task_verdict
  on marketing.proofs (task_id, verifier_verdict, verified_at desc);
create index if not exists idx_outreach_status_created
  on marketing.outreach_messages (campaign_id, status, created_at desc);

-- Pass 3 performance indexes
create index if not exists idx_proofs_checkin_media_hashes_gin
  on marketing.proofs using gin (checkin_media_hashes);
create index if not exists idx_antifraud_claims_worker_created
  on marketing.antifraud_claims (worker_id, created_at desc) where worker_id is not null;
create index if not exists idx_tasks_human_status_paid
  on marketing.tasks (human_id, status, paid_at) where human_id is not null;

-- 18. LLM Trajectories & Token/Cost Audit Ledger (Pass 3)
create table if not exists marketing.llm_trajectories (
  id                   text primary key default gen_random_uuid()::text,
  agent_id             text,
  campaign_id          text references marketing.campaigns (id) on delete set null,
  provider             text not null check (length(btrim(provider)) > 0),
  model                text not null check (length(btrim(model)) > 0),
  prompt_hash          text not null check (length(btrim(prompt_hash)) > 0),
  input_tokens         integer not null default 0 check (input_tokens >= 0),
  output_tokens        integer not null default 0 check (output_tokens >= 0),
  cached               boolean not null default false,
  cost_micros          integer not null default 0 check (cost_micros >= 0),
  latency_ms           integer not null default 0 check (latency_ms >= 0),
  status               text not null default 'ok'
                       check (status in ('ok', 'cached', 'fallback', 'budget_blocked', 'leak_blocked', 'error')),
  failover_chain       text,
  leak_blocked         boolean not null default false,
  created_at           timestamptz not null default now()
);
create index if not exists idx_llm_trajectories_created
  on marketing.llm_trajectories (created_at desc);
create index if not exists idx_llm_trajectories_agent_created
  on marketing.llm_trajectories (agent_id, created_at desc) where agent_id is not null;
create index if not exists idx_llm_trajectories_prompt_hash
  on marketing.llm_trajectories (prompt_hash);

create table if not exists marketing.llm_budget_reservations (
  id                    text primary key,
  day                   date not null,
  estimated_tokens      bigint not null check (estimated_tokens >= 0),
  estimated_cost_micros bigint not null check (estimated_cost_micros >= 0)
);
create index if not exists idx_llm_budget_reservations_day on marketing.llm_budget_reservations (day);

-- 19. Cross-Surface Contact Suppression Ledger (Pass 3)
create table if not exists marketing.contact_suppression (
  contact_hash         text primary key check (length(btrim(contact_hash)) > 0),
  reason               text not null check (length(btrim(reason)) > 0),
  source_channel       text not null default 'marketing',
  is_minor             boolean not null default false,
  suppressed_at        timestamptz not null default now()
);
alter table marketing.contact_suppression
  add column if not exists worker_phone_hash text;
create index if not exists idx_contact_suppression_minor
  on marketing.contact_suppression (is_minor) where is_minor = true;
create index if not exists idx_contact_suppression_minor_worker_phone
  on marketing.contact_suppression (worker_phone_hash)
  where is_minor and worker_phone_hash is not null;

-- 20. Cross-Surface Contact Touchpoint Cooldown Ledger (Pass 3)
create table if not exists marketing.contact_touchpoints (
  id                   text primary key default gen_random_uuid()::text,
  contact_hash         text not null check (length(btrim(contact_hash)) > 0),
  campaign_id          text references marketing.campaigns (id) on delete set null,
  surface              text not null check (surface in ('outreach', 'vip', 'bd', 'agent')),
  is_cold              boolean not null default true,
  replied              boolean not null default false,
  touched_at           timestamptz not null default now()
);
create index if not exists idx_contact_touchpoints_hash_time
  on marketing.contact_touchpoints (contact_hash, touched_at desc);

-- 21. Persistent Global City Pack Overrides (Pass 3)
create table if not exists marketing.city_packs (
  code                 text primary key check (length(btrim(code)) > 0),
  stage                text not null default 'researching'
                       check (stage in (
                         'researching', 'waitlist_kindling', 'liquidity_seeding', 'live_matching', 'scaling',
                         'scout', 'seed_waitlist', 'soft_launch', 'density_growth', 'mature'
                       )),
  config               jsonb not null default '{}'::jsonb,
  updated_at           timestamptz not null default now()
);

-- 22. Append-only operator audit trail for sensitive mutations
create table if not exists marketing.operator_audit (
  id                   text primary key default gen_random_uuid()::text,
  actor                text not null default 'operator',
  action               text not null check (length(btrim(action)) > 0),
  target_type          text not null check (length(btrim(target_type)) > 0),
  target_id            text not null default '',
  detail               jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now()
);
create index if not exists idx_operator_audit_created
  on marketing.operator_audit (created_at desc);

-- 23. Persistent discovered leads (deduplicated per city) & runtime desire lane overrides
create table if not exists marketing.discovered_leads (
  id                  text primary key default gen_random_uuid()::text,
  city                text not null default 'nyc',
  dedupe_key          text not null check (length(btrim(dedupe_key)) > 0),
  source              text not null,
  category            text not null,
  title               text not null,
  url                 text,
  desire_lane         text,
  vertical            text not null default 'ntwrk',
  payload             jsonb not null default '{}'::jsonb,
  first_seen_at       timestamptz not null default now(),
  last_seen_at        timestamptz not null default now(),
  converted_entity_id text,
  unique (city, dedupe_key)
);
create index if not exists idx_marketing_discovered_leads_city_seen
  on marketing.discovered_leads (city, last_seen_at desc);
create index if not exists idx_marketing_discovered_leads_lane
  on marketing.discovered_leads (city, desire_lane, vertical);

create table if not exists marketing.desire_lanes (
  id          text primary key check (length(btrim(id)) > 0),
  spec        jsonb not null default '{}'::jsonb,
  enabled     boolean not null default true,
  updated_at  timestamptz not null default now()
);

-- Pass 3 additive columns (idempotent)
alter table marketing.humans add column if not exists contact_email text;
alter table marketing.humans add column if not exists w9_verified boolean not null default false;
alter table marketing.humans add column if not exists w9_verified_at timestamptz;
create index if not exists marketing_humans_contact_email_lower_idx
  on marketing.humans (lower(contact_email)) where contact_email is not null;
alter table marketing.campaigns add column if not exists desire_lane text;
alter table marketing.bandit_arms add column if not exists desire_lane text;
alter table marketing.bandit_arms add column if not exists verified_outcomes integer not null default 0 check (verified_outcomes >= 0);
alter table marketing.bd_deals add column if not exists contract_text text;
alter table marketing.bd_deals add column if not exists contract_accepted_at timestamptz;
alter table marketing.bd_deals add column if not exists desire_lane text;
alter table marketing.bd_deals add column if not exists contact_email text;
alter table marketing.bd_deals add column if not exists audit_due_at timestamptz;
alter table marketing.vip_prospects add column if not exists desire_lane text;
alter table marketing.video_assets add column if not exists desire_lane text;
alter table marketing.video_assets add column if not exists sponsored boolean not null default true;
alter table marketing.tasks add column if not exists desire_lane text;
alter table marketing.attribution_events add column if not exists desire_lane text;
alter table marketing.attribution_events add column if not exists arm_id text;

-- Idempotent constraint upgrades without unconditional ACCESS EXCLUSIVE locks on boot
do $$
declare
  v_def text;
  v_et_con text;
  v_et_def text;
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'marketing.attribution_events'::regclass
    and c.conname = 'chk_attribution_verified_adult';

  if v_def is null or v_def not like '%first_match_accepted%' then
    if v_def is not null then
      alter table marketing.attribution_events drop constraint chk_attribution_verified_adult;
    end if;
    alter table marketing.attribution_events
      add constraint chk_attribution_verified_adult check (
        event_type not in (
          'signup_verified_18plus',
          'signup_verified_adult',
          'first_match_accepted',
          'irl_meeting_confirmed',
          'second_meetup_retained',
          'intro_or_hire_unlocked',
          't3_match_verified'
        )
        or is_adult_verified = true
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_et_con, v_et_def
  from pg_constraint c
  where c.conrelid = 'marketing.attribution_events'::regclass
    and c.contype = 'c'
    and c.conname <> 'chk_attribution_verified_adult'
    and pg_get_constraintdef(c.oid) like '%event_type%';

  if v_et_con is not null and v_et_def not like '%outreach_sent%' then
    execute format('alter table marketing.attribution_events drop constraint %I', v_et_con);
    alter table marketing.attribution_events
      add constraint chk_attribution_event_type check (
        event_type in (
          'qr_scan',
          'site_visit',
          'link_click',
          'signup_started',
          'signup_verified_18plus',
          'signup_verified_adult',
          'release_signed',
          'video_view',
          'video_view_snapshot',
          'first_match_accepted',
          'irl_meeting_confirmed',
          'second_meetup_retained',
          'intro_or_hire_unlocked',
          't3_match_verified',
          'outreach_sent',
          'outreach_replied',
          'cta_triggered',
          'onboarding_completed',
          'first_proposal_received'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_et_con, v_et_def
  from pg_constraint c
  where c.conrelid = 'marketing.city_packs'::regclass
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%stage%';

  if v_et_con is not null and v_et_def not like '%researching%' then
    execute format('alter table marketing.city_packs drop constraint %I', v_et_con);
    alter table marketing.city_packs
      add constraint chk_city_packs_stage check (
        stage in (
          'researching', 'waitlist_kindling', 'liquidity_seeding', 'live_matching', 'scaling',
          'scout', 'seed_waitlist', 'soft_launch', 'density_growth', 'mature'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_et_con, v_et_def
  from pg_constraint c
  where c.conrelid = 'marketing.outreach_messages'::regclass
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%channel%';

  if v_et_con is not null and v_et_def not like '%discord%' then
    execute format('alter table marketing.outreach_messages drop constraint %I', v_et_con);
    alter table marketing.outreach_messages
      add constraint chk_outreach_channel check (
        channel in (
          'email', 'craigslist', 'craigslist_relay', 'rentahuman', 'backstage',
          'collabstr', 'passionfroot', 'youtube', 'tiktok', 'instagram', 'x',
          'x_dm', 'ig_dm', 'reddit', 'linkedin', 'discord', 'venue',
          'sms_opted_in', 'eliza_deliver', 'other'
        )
      );
  end if;
end $$;

-- Pass 4: Apollo enrichment cache, credit ledger, 10-platform interactions, and quality intake tables (idempotent)
create table if not exists marketing.enrichment_cache (
  cache_key      text primary key check (length(btrim(cache_key)) > 0),
  provider       text not null default 'apollo' check (length(btrim(provider)) > 0),
  operation      text not null check (operation in ('people_search', 'people_match', 'org_enrich')),
  contact_hash   text,
  payload        jsonb not null default '{}'::jsonb,
  verified_email boolean not null default false,
  credits_spent  integer not null default 0 check (credits_spent >= 0),
  fetched_at     timestamptz not null default now(),
  expires_at     timestamptz not null
);
create index if not exists idx_enrichment_cache_contact_hash
  on marketing.enrichment_cache (contact_hash) where contact_hash is not null;
create index if not exists idx_enrichment_cache_expires_at
  on marketing.enrichment_cache (expires_at);

create table if not exists marketing.apollo_credit_ledger (
  id              bigserial primary key,
  campaign_id     text references marketing.campaigns (id) on delete set null,
  operation       text not null check (operation in ('people_search', 'people_match', 'people_bulk_match', 'org_enrich')),
  credits         integer not null default 0 check (credits >= 0),
  cost_cents      integer not null default 0 check (cost_cents >= 0),
  cache_hit       boolean not null default false,
  dry_run         boolean not null default true,
  idempotency_key text not null unique check (length(btrim(idempotency_key)) > 0),
  created_at      timestamptz not null default now()
);
create index if not exists idx_apollo_credit_ledger_created
  on marketing.apollo_credit_ledger (created_at desc);

alter table marketing.apollo_credit_ledger
  add column if not exists core_cost_app_id text check (core_cost_app_id in ('ntwrk', 'slop', 'friends', 'peon')),
  add column if not exists core_cost_due_at timestamptz
    check (core_cost_due_at is null or (core_cost_app_id is not null and credits > 0 and not cache_hit and not dry_run));
create index if not exists idx_apollo_credit_ledger_core_cost_due
  on marketing.apollo_credit_ledger (core_cost_due_at, id) where core_cost_due_at is not null;

create table if not exists marketing.apollo_credit_holds (
  id           text primary key,
  campaign_id  text references marketing.campaigns (id) on delete set null,
  operation    text not null check (operation in ('people_match', 'org_enrich')),
  lookup_key   text not null,
  cost_cents   integer not null check (cost_cents > 0),
  created_at   timestamptz not null,
  unique (operation, lookup_key)
);

create table if not exists marketing.platform_interactions (
  id                 text primary key default gen_random_uuid()::text,
  campaign_id        text references marketing.campaigns (id) on delete set null,
  platform           text not null
                     check (platform in ('reddit', 'x', 'linkedin', 'discord', 'tinder', 'bumble', 'hinge', 'meetup', 'eventbrite', 'luma', 'partiful', 'email', 'gmail_local')),
  channel_account_id text references marketing.channels_and_accounts (id) on delete set null,
  contact_hash       text not null check (length(btrim(contact_hash)) > 0),
  direction          text not null default 'outbound' check (direction in ('outbound', 'inbound')),
  interaction_kind   text not null check (length(btrim(interaction_kind)) > 0),
  report_risk_score  smallint not null default 0 check (report_risk_score between 0 and 100),
  outcome            text not null default 'sent'
                     check (outcome in ('dry_run', 'sent', 'replied_positive', 'declined', 'unmatched', 'stopped', 'reported', 'blocked_risk', 'blocked_policy')),
  created_at         timestamptz not null default now()
);
create index if not exists idx_platform_interactions_platform_created
  on marketing.platform_interactions (platform, channel_account_id, created_at desc);
create index if not exists idx_platform_interactions_contact
  on marketing.platform_interactions (contact_hash, created_at desc);

create table if not exists marketing.intake_candidates (
  id                       text primary key default gen_random_uuid()::text,
  campaign_id              text references marketing.campaigns (id) on delete set null,
  city                     text not null default 'nyc',
  target_app_id            text not null check (target_app_id in ('slop', 'peon', 'friends', 'ntwrk')),
  desire_lane              text,
  source_platform          text not null check (length(btrim(source_platform)) > 0),
  contact_hash             text not null unique check (length(btrim(contact_hash)) > 0),
  stated_age               smallint check (stated_age is null or (stated_age between 0 and 120)),
  quality_score            smallint not null default 0 check (quality_score between 0 and 100),
  score_breakdown          jsonb not null default '{}'::jsonb,
  value_delivered          boolean not null default false,
  explicit_positive_signal boolean not null default false,
  invite_attempts          smallint not null default 0 check (invite_attempts >= 0),
  status                   text not null default 'spotted'
                           check (status in ('spotted', 'value_delivered', 'qualified', 'invited', 'admitted', 'rejected_slop', 'suppressed')),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists idx_intake_candidates_campaign_status
  on marketing.intake_candidates (campaign_id, status, quality_score desc);

create table if not exists marketing.runtime_state (
  state_key   text primary key check (length(btrim(state_key)) > 0),
  state_json  jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

create table if not exists marketing.analytics_rollups (
  rollup_key   text primary key check (length(btrim(rollup_key)) > 0),
  rollup_kind  text not null check (rollup_kind in ('funnel', 'cohorts', 'attribution', 'heatmap', 'timeseries', 'safety', 'supply_demand')),
  city         text,
  app_id       text,
  bucket_day   text,
  metrics_json jsonb not null default '{}'::jsonb,
  updated_at   timestamptz not null default now()
);
create index if not exists idx_analytics_rollups_kind_day
  on marketing.analytics_rollups (rollup_kind, bucket_day desc);

create table if not exists marketing.trajectory_manifests (
  trace_id      text primary key check (length(btrim(trace_id)) > 0),
  app_id        text not null default 'marketing',
  kind          text not null default 'agent_turn',
  entity_id     text,
  status        text not null default 'ok',
  started_at    bigint not null,
  ended_at      bigint,
  span_count    integer not null default 0 check (span_count >= 0),
  flags         text[] not null default '{}',
  manifest_json jsonb not null default '{}'::jsonb,
  updated_at    timestamptz not null default now()
);
create index if not exists idx_trajectory_manifests_started
  on marketing.trajectory_manifests (started_at desc);

create table if not exists marketing.ad_campaigns (
  id                 text primary key default gen_random_uuid()::text,
  platform           text not null check (platform in ('meta', 'google', 'tiktok', 'reddit', 'x')),
  app_id             text not null check (app_id in ('slop', 'peon', 'friends', 'ntwrk', 'all')),
  city               text not null default 'nyc',
  name               text not null check (length(btrim(name)) > 0),
  daily_budget_cents integer not null check (daily_budget_cents > 0),
  destination_url    text not null check (length(btrim(destination_url)) > 0),
  status             text not null default 'active' check (status in ('active', 'paused', 'dry_run', 'failed')),
  external_ref       text,
  campaign_id        text references marketing.campaigns (id) on delete set null,
  metadata           jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists idx_ad_campaigns_platform_status
  on marketing.ad_campaigns (platform, status, created_at desc);

-- Pass 5 query & inbox lookup indexes
create index if not exists idx_bd_deals_city_lower_stage
  on marketing.bd_deals (lower(city), stage);
create index if not exists idx_bd_deals_contact_email_lower
  on marketing.bd_deals (lower(btrim(contact_email))) where contact_email is not null;
create index if not exists idx_vip_prospects_city_lower_status
  on marketing.vip_prospects (lower(city), status);
create index if not exists idx_vip_prospects_contact_email_lower
  on marketing.vip_prospects (lower(btrim(contact_email))) where contact_email is not null;
create index if not exists idx_campaigns_city_lower
  on marketing.campaigns (lower(city));
create index if not exists idx_tasks_city_lower
  on marketing.tasks (lower(city));
create index if not exists idx_qr_batches_city_lower
  on marketing.qr_batches (lower(city));
create index if not exists idx_attribution_city_lower_event
  on marketing.attribution_events (lower(city), event_type);
create index if not exists idx_campaigns_desire_lane
  on marketing.campaigns (desire_lane) where desire_lane is not null;
create index if not exists idx_tasks_desire_lane
  on marketing.tasks (desire_lane) where desire_lane is not null;
create index if not exists idx_bandit_arms_desire_lane
  on marketing.bandit_arms (desire_lane) where desire_lane is not null;
create index if not exists idx_bd_deals_desire_lane
  on marketing.bd_deals (desire_lane) where desire_lane is not null;
create index if not exists idx_vip_prospects_desire_lane
  on marketing.vip_prospects (desire_lane) where desire_lane is not null;
create index if not exists idx_video_assets_desire_lane
  on marketing.video_assets (desire_lane) where desire_lane is not null;
create index if not exists idx_attribution_desire_lane
  on marketing.attribution_events (desire_lane) where desire_lane is not null;
create index if not exists idx_humans_contact_email_lower_btrim
  on marketing.humans (lower(btrim(contact_email))) where contact_email is not null;
create index if not exists idx_outreach_messages_external_message_id
  on marketing.outreach_messages (external_message_id) where external_message_id is not null;
create index if not exists idx_qr_batches_code_lower
  on marketing.qr_batches (lower(batch_code));

-- Pass 4 idempotent CHECK constraint upgrades for 10 canonical platforms, discord, gmail_local, apollo source, city_packs stages, and touchpoint surfaces
do $$
declare
  v_con text;
  v_def text;
begin
  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.channels_and_accounts')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%platform%';
  if v_con is not null and (v_def not like '%partiful%' or v_def not like '%discord%' or v_def not like '%gmail_local%') then
    execute format('alter table marketing.channels_and_accounts drop constraint %I', v_con);
    alter table marketing.channels_and_accounts
      add constraint chk_channels_platform check (
        platform in (
          'x', 'instagram', 'tiktok', 'youtube', 'reddit', 'linkedin', 'discord',
          'tinder', 'bumble', 'hinge', 'meetup', 'eventbrite', 'luma', 'partiful',
          'email', 'gmail_local', 'craigslist', 'rentahuman', 'backstage', 'trusted_herd',
          'collabstr', 'passionfroot', 'dub', 'print', 'venue', 'sms_opted_in', 'apollo', 'other'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.humans')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%source_channel%';
  if v_con is not null and (v_def not like '%apollo%' or v_def not like '%discord%' or v_def not like '%gmail_local%') then
    execute format('alter table marketing.humans drop constraint %I', v_con);
    alter table marketing.humans
      add constraint chk_humans_source_channel check (
        source_channel in (
          'craigslist', 'rentahuman', 'backstage', 'trusted_herd', 'collabstr', 'passionfroot',
          'agency_email', 'youtube', 'tiktok', 'instagram', 'x', 'reddit', 'linkedin', 'discord',
          'tinder', 'bumble', 'hinge', 'meetup', 'eventbrite', 'luma', 'partiful',
          'apollo', 'nyc_open_data', 'nys_sla', 'hn', 'github', 'arxiv', 'email', 'gmail_local',
          'venue', 'sms_opted_in', 'referral', 'other'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.outreach_messages')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%channel%';
  if v_con is not null and (v_def not like '%partiful%' or v_def not like '%discord%' or v_def not like '%gmail_local%') then
    execute format('alter table marketing.outreach_messages drop constraint %I', v_con);
    alter table marketing.outreach_messages
      add constraint chk_outreach_channel check (
        channel in (
          'email', 'gmail_local', 'craigslist', 'craigslist_relay', 'rentahuman', 'backstage', 'collabstr',
          'passionfroot', 'youtube', 'tiktok', 'instagram', 'x', 'x_dm', 'ig_dm',
          'reddit', 'linkedin', 'discord', 'tinder', 'bumble', 'hinge', 'meetup', 'eventbrite', 'luma', 'partiful',
          'venue', 'sms_opted_in', 'eliza_deliver', 'other'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.platform_interactions')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%platform%';
  if v_con is not null and (v_def not like '%discord%' or v_def not like '%gmail_local%') then
    execute format('alter table marketing.platform_interactions drop constraint %I', v_con);
    alter table marketing.platform_interactions
      add constraint chk_platform_interactions_platform check (
        platform in (
          'reddit', 'x', 'linkedin', 'discord', 'tinder', 'bumble', 'hinge',
          'meetup', 'eventbrite', 'luma', 'partiful', 'email', 'gmail_local'
        )
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.contact_touchpoints')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%surface%';
  if v_con is not null and v_def not like '%platform%' then
    execute format('alter table marketing.contact_touchpoints drop constraint %I', v_con);
    alter table marketing.contact_touchpoints
      add constraint chk_contact_touchpoints_surface check (
        surface in ('outreach', 'vip', 'bd', 'agent', 'platform', 'intake')
      );
  end if;

  select c.conname, pg_get_constraintdef(c.oid) into v_con, v_def
  from pg_constraint c
  where c.conrelid = to_regclass('marketing.city_packs')
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) like '%stage%';
  if v_con is not null and v_def not like '%waitlist_kindling%' then
    execute format('alter table marketing.city_packs drop constraint %I', v_con);
    alter table marketing.city_packs
      add constraint chk_city_packs_stage check (
        stage in (
          'scout', 'seed_waitlist', 'soft_launch', 'density_growth', 'mature',
          'researching', 'waitlist_kindling', 'liquidity_seeding', 'live_matching', 'scaling'
        )
      );
  end if;
end $$;

-- Guarded least-privilege SECURITY DEFINER bridge RPCs inside marketing schema (Pass 3).
-- Only created/updated when shared platform.* + network.* tables exist AND caller holds owner role.
do $$
declare
  v_people_oid regclass := to_regclass('platform.people');
begin
  if v_people_oid is not null
     and to_regclass('platform.bans') is not null
     and to_regclass('platform.suppression') is not null
     and to_regclass('platform.consent_events') is not null
     and to_regclass('platform.phone_identities') is not null
     and to_regclass('platform.age_floor') is not null
     and to_regclass('platform.signup_eligibility') is not null
     and to_regclass('platform.person_minor_signals') is not null
     and to_regclass('platform.line_safety') is not null
     and to_regclass('platform.outbound') is not null
     and to_regclass('platform.networks') is not null
     and to_regclass('network.members') is not null
     and to_regclass('network.review_items') is not null
  then
    if pg_has_role(current_user, (select relowner from pg_class where oid = v_people_oid), 'MEMBER') then
    create or replace function marketing.contact_fence(
      p_phone_hash text,
      p_e164 text default null,
      p_today date default current_date
    ) returns table (
      banned boolean,
      globally_stopped boolean,
      known_minor boolean,
      recycled_hold boolean,
      reason text
    )
    language plpgsql
    security definer
    set search_path = pg_catalog
    as $fn$
    declare
      v_hash text := nullif(btrim(p_phone_hash), '');
      v_e164 text := nullif(btrim(p_e164), '');
      v_today date := coalesce(p_today, current_date);
      v_today_ymd integer := to_char(coalesce(p_today, current_date), 'YYYYMMDD')::integer;
      v_banned boolean := false;
      v_stopped boolean := false;
      v_minor boolean := false;
      v_recycled boolean := false;
      v_already_member boolean := false;
      v_reason text := null;
    begin
      if v_e164 is null and v_hash is not null then
        select pi.e164 into v_e164
        from platform.people p
        join platform.phone_identities pi on pi.person_id = p.id
        where p.phone_hash = v_hash
        order by pi.verified_at desc nulls last
        limit 1;
      end if;

      if v_hash is not null then
        v_banned := exists (select 1 from platform.bans b where b.phone_hash = v_hash)
          or exists (select 1 from platform.suppression s where s.phone_hash = v_hash);
      end if;

      if v_hash is not null and to_regclass('platform.external_prospect_suppressions') is not null then
        declare
          v_ext_reason text := null;
        begin
          execute 'select reason from platform.external_prospect_suppressions where (dedupe_hash = $1 or phone_hash = $1) and (permanent = true or suppress_until is null or suppress_until > now()) limit 1'
            into v_ext_reason
            using v_hash;
          if v_ext_reason is not null then
            if v_ext_reason = 'underage' then
              v_minor := true;
            elsif v_ext_reason = 'stopped' then
              v_stopped := true;
            else
              v_banned := true;
            end if;
          end if;
        end;
      end if;

      if not v_banned and v_e164 is not null then
        v_banned := exists (
          select 1
          from platform.phone_identities pi
          join platform.bans b on b.person_id = pi.person_id
          where pi.e164 = v_e164
        );
      end if;

      if v_e164 is not null then
        v_stopped := v_stopped or coalesce((
          select ce.state = 'opted_out'
          from platform.consent_events ce
          where ce.e164 = v_e164 and ce.app_id is null
          order by ce.at desc, ce.id desc
          limit 1
        ), false);

        v_recycled := v_recycled or exists (
          select 1
          from platform.phone_identities pi
          where pi.e164 = v_e164 and pi.hold is not null
        );
      end if;

      if v_hash is not null then
        v_minor := v_minor or exists (
          select 1 from platform.age_floor af
          where af.phone_hash = v_hash
            and (
              (af.lowest_age is not null and af.lowest_age < 18)
              or (af.birth_youngest is not null and (v_today_ymd - af.birth_youngest) / 10000 < 18)
              or (af.birth_upper is not null and (v_today_ymd - af.birth_upper) / 10000 < 18)
            )
        ) or exists (
          select 1 from platform.people p
          where p.phone_hash = v_hash
            and (
              (p.lowest_age is not null and p.lowest_age < 18)
              or (p.birth_date is not null and (v_today_ymd - p.birth_date) / 10000 < 18)
              or (p.birth_youngest is not null and (v_today_ymd - p.birth_youngest) / 10000 < 18)
              or (p.birth_upper is not null and (v_today_ymd - p.birth_upper) / 10000 < 18)
              or exists (select 1 from platform.signup_eligibility se where se.person_id = p.id and se.eligible_at > v_today::timestamptz)
              or exists (select 1 from platform.person_minor_signals ms where ms.person_id = p.id)
            )
        );
      end if;

      if not v_minor and v_e164 is not null then
        v_minor := exists (
          select 1
          from platform.phone_identities pi
          join platform.people p on p.id = pi.person_id
          where pi.e164 = v_e164
            and (
              (p.lowest_age is not null and p.lowest_age < 18)
              or (p.birth_date is not null and (v_today_ymd - p.birth_date) / 10000 < 18)
              or (p.birth_youngest is not null and (v_today_ymd - p.birth_youngest) / 10000 < 18)
              or (p.birth_upper is not null and (v_today_ymd - p.birth_upper) / 10000 < 18)
              or exists (select 1 from platform.signup_eligibility se where se.person_id = p.id and se.eligible_at > v_today::timestamptz)
              or exists (select 1 from platform.person_minor_signals ms where ms.person_id = p.id)
            )
        );
      end if;

      if not v_minor and not v_banned and not v_stopped and not v_recycled then
        if v_hash is not null then
          v_already_member := exists (
            select 1
            from platform.people p
            join platform.memberships m on m.person_id = p.id
            where p.phone_hash = v_hash
              and p.deleted_at is null
              and m.left_at is null
              and m.state in ('onboarding', 'active', 'paused')
          );
        end if;
        if not v_already_member and v_e164 is not null then
          v_already_member := exists (
            select 1
            from platform.phone_identities pi
            join platform.people p on p.id = pi.person_id
            join platform.memberships m on m.person_id = pi.person_id
            where pi.e164 = v_e164
              and p.deleted_at is null
              and m.left_at is null
              and m.state in ('onboarding', 'active', 'paused')
          );
        end if;
        if not v_already_member and v_e164 is not null
          and to_regclass('network.members') is not null
          and to_regclass('network.channel_identities') is not null then
          execute 'select exists (
            select 1
            from network.channel_identities ci
            join network.members nm on nm.id = ci.member_id
            where ci.address = $1
              and nm.account_status in (''onboarding'', ''active'', ''paused'')
              and nm.opted_out = false
          )'
          into v_already_member
          using v_e164;
        end if;
      end if;

      v_reason := case
        when v_minor then 'platform_known_minor'
        when v_banned then 'platform_banned_or_suppressed'
        when v_stopped then 'platform_global_stop'
        when v_recycled then 'platform_recycled_number_hold'
        when v_already_member then 'already_network_member'
        else null
      end;

      return query select v_banned, v_stopped, v_minor, v_recycled, v_reason;
    end;
    $fn$;

    create or replace function marketing.supply_demand_k5(
      p_city text default null
    ) returns table (
      app_id text,
      city text,
      active_adult_bucket integer,
      matching_enabled boolean,
      open_review_count integer,
      overdue_review_count integer,
      outbound_waiting_count integer,
      line_restricted boolean,
      closed_venue_count integer
    )
    language plpgsql
    security definer
    set search_path = pg_catalog
    as $fn$
    declare
      v_city text := nullif(lower(btrim(p_city)), '');
      v_unmapped_line_restricted boolean := false;
      v_has_venues boolean := to_regclass('platform.venues') is not null;
    begin
      select exists (
        select 1
        from platform.line_safety ls
        where ls.action <> 'none'
          and not exists (select 1 from platform.outbound o where o.line = ls.line)
      ) into v_unmapped_line_restricted;

      if v_has_venues then
        return query
        select
          n.app_id,
          n.city,
          case
            when coalesce(mc.adult_cnt, 0) < 5 then 0
            else (floor(mc.adult_cnt / 5.0)::integer * 5)
          end as active_adult_bucket,
          n.matching_enabled,
          coalesce(rc.open_cnt, 0)::integer as open_review_count,
          coalesce(rc.overdue_cnt, 0)::integer as overdue_review_count,
          coalesce(oc.waiting_cnt, 0)::integer as outbound_waiting_count,
          (coalesce(lr.restricted, false) or v_unmapped_line_restricted) as line_restricted,
          coalesce(vc.closed_cnt, 0)::integer as closed_venue_count
        from platform.networks n
        left join (
          select m.app_id, lower(m.home_city) as city, count(*)::integer as adult_cnt
          from network.members m
          left join platform.people p on p.id = m.person_id
          where m.account_status = 'active'
            and (
              (m.age is not null and m.age >= 18)
              or (p.lowest_age is not null and p.lowest_age >= 18)
            )
            and (m.age is null or m.age >= 18)
            and (p.lowest_age is null or p.lowest_age >= 18)
            and not exists (
              select 1 from platform.person_minor_signals ms where ms.person_id = m.person_id
            )
          group by m.app_id, lower(m.home_city)
        ) mc on mc.app_id = n.app_id and mc.city = n.city
        left join (
          select
            ri.app_id,
            count(*) filter (where ri.decision is null)::integer as open_cnt,
            count(*) filter (where ri.decision is null and ri.deadline < now())::integer as overdue_cnt
          from network.review_items ri
          group by ri.app_id
        ) rc on rc.app_id = n.app_id
        left join (
          select o.app_id, count(*)::integer as waiting_cnt
          from platform.outbound o
          where o.status in ('pending', 'retry_scheduled', 'deferred_quiet_hours', 'held_awaiting_reply', 'sending', 'unknown_acceptance')
          group by o.app_id
        ) oc on oc.app_id = n.app_id
        left join (
          select distinct o.app_id, true as restricted
          from platform.outbound o
          join platform.line_safety ls on ls.line = o.line
          where ls.action <> 'none'
        ) lr on lr.app_id = n.app_id
        left join (
          select lower(v.city) as city, count(*)::integer as closed_cnt
          from platform.venues v
          where v.status in ('suspect_closed', 'closed_temporary', 'closed_permanent')
          group by lower(v.city)
        ) vc on vc.city = n.city
        where v_city is null or n.city = v_city
        order by n.city, n.app_id;
      else
        return query
        select
          n.app_id,
          n.city,
          case
            when coalesce(mc.adult_cnt, 0) < 5 then 0
            else (floor(mc.adult_cnt / 5.0)::integer * 5)
          end as active_adult_bucket,
          n.matching_enabled,
          coalesce(rc.open_cnt, 0)::integer as open_review_count,
          coalesce(rc.overdue_cnt, 0)::integer as overdue_review_count,
          coalesce(oc.waiting_cnt, 0)::integer as outbound_waiting_count,
          (coalesce(lr.restricted, false) or v_unmapped_line_restricted) as line_restricted,
          0::integer as closed_venue_count
        from platform.networks n
        left join (
          select m.app_id, lower(m.home_city) as city, count(*)::integer as adult_cnt
          from network.members m
          left join platform.people p on p.id = m.person_id
          where m.account_status = 'active'
            and (
              (m.age is not null and m.age >= 18)
              or (p.lowest_age is not null and p.lowest_age >= 18)
            )
            and (m.age is null or m.age >= 18)
            and (p.lowest_age is null or p.lowest_age >= 18)
            and not exists (
              select 1 from platform.person_minor_signals ms where ms.person_id = m.person_id
            )
          group by m.app_id, lower(m.home_city)
        ) mc on mc.app_id = n.app_id and mc.city = n.city
        left join (
          select
            ri.app_id,
            count(*) filter (where ri.decision is null)::integer as open_cnt,
            count(*) filter (where ri.decision is null and ri.deadline < now())::integer as overdue_cnt
          from network.review_items ri
          group by ri.app_id
        ) rc on rc.app_id = n.app_id
        left join (
          select o.app_id, count(*)::integer as waiting_cnt
          from platform.outbound o
          where o.status in ('pending', 'retry_scheduled', 'deferred_quiet_hours', 'held_awaiting_reply', 'sending', 'unknown_acceptance')
          group by o.app_id
        ) oc on oc.app_id = n.app_id
        left join (
          select distinct o.app_id, true as restricted
          from platform.outbound o
          join platform.line_safety ls on ls.line = o.line
          where ls.action <> 'none'
        ) lr on lr.app_id = n.app_id
        where v_city is null or n.city = v_city
        order by n.city, n.app_id;
      end if;
    end;
    $fn$;

    create table if not exists marketing.supply_gap_signals (
      city                text not null,
      app_id              text not null,
      domain              text not null,
      desire_lane         text not null,
      distinct_adults     integer not null default 0,
      engagement_count    integer not null default 0,
      top_tags            text[] not null default '{}',
      explicit_cold_start boolean not null default false,
      observed_at         timestamptz not null default now(),
      updated_at          timestamptz not null default now(),
      primary key (city, app_id, domain, desire_lane)
    );

    create index if not exists idx_marketing_supply_gap_signals_city
      on marketing.supply_gap_signals (city, observed_at desc);

    create or replace function marketing.supply_deficit_k5(
      p_city text default null
    ) returns table (
      app_id text,
      city text,
      domain text,
      desire_lane text,
      active_adult_bucket integer,
      unmet_adult_bucket integer,
      deficit_ratio_bps integer,
      top_tags text[],
      signal_source text
    )
    language plpgsql
    security definer
    set search_path = pg_catalog
    as $fn$
    #variable_conflict use_column
    declare
      v_city text := nullif(lower(btrim(p_city)), '');
      v_has_intents boolean := to_regclass('network.intents') is not null;
      v_has_participations boolean := to_regclass('network.participations') is not null;
      v_has_facets boolean := to_regclass('network.facets') is not null;
      v_has_exchange boolean := to_regclass('network.exchange_items') is not null;
    begin
      if v_has_intents and v_has_participations then
        return query
        with adult_members as (
          select m.app_id, lower(m.home_city) as city, m.id as member_id
          from network.members m
          left join platform.people p on p.id = m.person_id
          where m.account_status = 'active'
            and (
              (m.age is not null and m.age >= 18)
              or (p.lowest_age is not null and p.lowest_age >= 18)
            )
            and (m.age is null or m.age >= 18)
            and (p.lowest_age is null or p.lowest_age >= 18)
            and not exists (
              select 1 from platform.person_minor_signals ms where ms.person_id = m.person_id
            )
            and (v_city is null or lower(m.home_city) = v_city)
        ),
        active_by_net as (
          select am.app_id, am.city, count(*)::integer as adult_cnt
          from adult_members am
          group by am.app_id, am.city
        ),
        unmet_members as (
          select am.app_id, am.city, am.member_id
          from adult_members am
          where exists (
            select 1 from network.intents i
            where i.app_id = am.app_id and i.member_id = am.member_id and i.status = 'active'
          )
            and not exists (
              select 1 from network.participations pa
              where pa.app_id = am.app_id
                and pa.member_id = am.member_id
                and pa.status in ('yes', 'booked', 'attended')
            )
        ),
        unmet_by_net as (
          select um.app_id, um.city, count(distinct um.member_id)::integer as unmet_cnt
          from unmet_members um
          group by um.app_id, um.city
        ),
        intent_tags_k5 as (
          select
            um.app_id,
            um.city,
            lower(btrim(i.category)) as tag,
            count(distinct um.member_id)::integer as tag_adults
          from unmet_members um
          join network.intents i
            on i.app_id = um.app_id and i.member_id = um.member_id and i.status = 'active'
          where length(btrim(i.category)) between 2 and 32
            and lower(btrim(i.category)) ~ '^[a-z0-9._:-]+$'
          group by um.app_id, um.city, lower(btrim(i.category))
          having count(distinct um.member_id) >= 5
        ),
        facet_tags_k5 as (
          select
            um.app_id,
            um.city,
            lower(btrim(ft.tag)) as tag,
            count(distinct um.member_id)::integer as tag_adults
          from unmet_members um
          join network.facets f
            on v_has_facets
            and f.app_id = um.app_id
            and f.member_id = um.member_id
            and f.status = 'confirmed'
            and f.privacy_scope in ('matchable', 'shareable')
            and f.sensitive is null
          cross join lateral unnest(coalesce(f.tags, '{}'::text[])) as ft(tag)
          where length(btrim(ft.tag)) between 2 and 32
            and lower(btrim(ft.tag)) ~ '^[a-z0-9._:-]+$'
          group by um.app_id, um.city, lower(btrim(ft.tag))
          having count(distinct um.member_id) >= 5
        ),
        combined_tags_k5 as (
          select
            t.app_id,
            t.city,
            t.tag,
            max(t.tag_adults) as tag_adults
          from (
            select it.app_id, it.city, it.tag, it.tag_adults from intent_tags_k5 it
            union all
            select ft2.app_id, ft2.city, ft2.tag, ft2.tag_adults from facet_tags_k5 ft2
          ) t
          group by t.app_id, t.city, t.tag
        ),
        top_tags_by_net as (
          select
            ct.app_id,
            ct.city,
            (array_agg(ct.tag order by ct.tag_adults desc, ct.tag asc))[1:6] as top_tags
          from combined_tags_k5 ct
          group by ct.app_id, ct.city
        ),
        network_deficits as (
          select
            n.app_id,
            n.city,
            case
              when n.app_id = 'slop' then 'dating'
              when n.app_id = 'peon' then 'business'
              else 'friendship'
            end as domain,
            case
              when n.app_id = 'slop' then 'soulmate_dating'
              when n.app_id = 'peon' then 'money_work'
              when n.app_id = 'ntwrk' then 'elite_serendipity'
              else 'ideal_friends'
            end as desire_lane,
            case
              when coalesce(ac.adult_cnt, 0) < 5 then 0
              else (floor(ac.adult_cnt / 5.0)::integer * 5)
            end as active_adult_bucket,
            case
              when coalesce(uc.unmet_cnt, 0) < 5 then 0
              else (floor(uc.unmet_cnt / 5.0)::integer * 5)
            end as unmet_adult_bucket,
            case
              when coalesce(ac.adult_cnt, 0) >= 5 and coalesce(uc.unmet_cnt, 0) >= 5
                then least(10000, round((uc.unmet_cnt::numeric / greatest(1, ac.adult_cnt)) * 10000)::integer)
              when coalesce(ac.adult_cnt, 0) < 5 and n.matching_enabled
                then 10000
              else 0
            end as deficit_ratio_bps,
            coalesce(tt.top_tags, '{}'::text[]) as top_tags,
            'network_live'::text as signal_source
          from platform.networks n
          left join active_by_net ac on ac.app_id = n.app_id and ac.city = n.city
          left join unmet_by_net uc on uc.app_id = n.app_id and uc.city = n.city
          left join top_tags_by_net tt on tt.app_id = n.app_id and tt.city = n.city
          where v_city is null or n.city = v_city
        ),
        signal_deficits as (
          select
            s.app_id,
            lower(s.city) as city,
            s.domain,
            s.desire_lane,
            coalesce(ac.adult_cnt / 5 * 5, 0)::integer as active_adult_bucket,
            case
              when s.distinct_adults >= 5 then (floor(s.distinct_adults / 5.0)::integer * 5)
              when s.explicit_cold_start then 5
              else 0
            end as unmet_adult_bucket,
            case
              when s.distinct_adults >= 5 or s.explicit_cold_start
                then least(10000, greatest(2500, round((greatest(s.distinct_adults, 5)::numeric / greatest(5, coalesce(ac.adult_cnt, 5))) * 10000)::integer))
              else 0
            end as deficit_ratio_bps,
            coalesce(s.top_tags, '{}'::text[]) as top_tags,
            case when s.explicit_cold_start then 'cold_start_signal' else 'fallback_pocket_k5' end as signal_source
          from marketing.supply_gap_signals s
          left join active_by_net ac on ac.app_id = s.app_id and ac.city = lower(s.city)
          where (s.distinct_adults >= 5 or s.explicit_cold_start)
            and (v_city is null or lower(s.city) = v_city)
        )
        select nd.* from network_deficits nd
        where nd.unmet_adult_bucket >= 5 or nd.deficit_ratio_bps >= 5000
        union all
        select sd.* from signal_deficits sd
        order by 2, 1, 4;

        if v_has_exchange then
          return query execute $ex$
            with adult_members as (
              select m.app_id, lower(m.home_city) as city, m.id as member_id
              from network.members m
              left join platform.people p on p.id = m.person_id
              where m.app_id = 'ntwrk'
                and m.account_status = 'active'
                and (
                  (m.age is not null and m.age >= 18)
                  or (p.lowest_age is not null and p.lowest_age >= 18)
                )
                and (m.age is null or m.age >= 18)
                and (p.lowest_age is null or p.lowest_age >= 18)
                and not exists (
                  select 1 from platform.person_minor_signals ms where ms.person_id = m.person_id
                )
            ),
            active_ntwrk as (
              select am.city, count(*)::integer as adult_cnt
              from adult_members am
              group by am.city
            ),
            stale_exchange as (
              select
                lower(e.city) as city,
                e.member_id,
                lower(btrim(e.sub_category)) as sub_category
              from network.exchange_items e
              join adult_members am on am.app_id = e.app_id and am.member_id = e.member_id
              where e.status = 'active'
                and e.created_at <= now() - interval '24 hours'
                and ($1::text is null or lower(e.city) = $1)
            ),
            exchange_tags_k5 as (
              select
                se.city,
                se.sub_category as tag,
                count(distinct se.member_id)::integer as tag_adults
              from stale_exchange se
              where length(se.sub_category) between 2 and 32
                and se.sub_category ~ '^[a-z0-9._:-]+$'
              group by se.city, se.sub_category
              having count(distinct se.member_id) >= 5
            ),
            exchange_top_tags as (
              select
                et.city,
                (array_agg(et.tag order by et.tag_adults desc, et.tag asc))[1:6] as top_tags
              from exchange_tags_k5 et
              group by et.city
            ),
            exchange_unmet as (
              select se.city, count(distinct se.member_id)::integer as unmet_cnt
              from stale_exchange se
              group by se.city
              having count(distinct se.member_id) >= 5
            )
            select
              'ntwrk'::text as app_id,
              eu.city,
              'exchange'::text as domain,
              'local_services'::text as desire_lane,
              case
                when coalesce(an.adult_cnt, 0) < 5 then 0
                else (floor(an.adult_cnt / 5.0)::integer * 5)
              end as active_adult_bucket,
              (floor(eu.unmet_cnt / 5.0)::integer * 5)::integer as unmet_adult_bucket,
              least(10000, greatest(2500, round((eu.unmet_cnt::numeric / greatest(5, coalesce(an.adult_cnt, 5))) * 10000)::integer)) as deficit_ratio_bps,
              coalesce(ett.top_tags, '{}'::text[]) as top_tags,
              'exchange_unmet_k5'::text as signal_source
            from exchange_unmet eu
            left join active_ntwrk an on an.city = eu.city
            left join exchange_top_tags ett on ett.city = eu.city
            order by eu.city
          $ex$ using v_city;
        end if;
      else
        return query
        select
          s.app_id,
          lower(s.city) as city,
          s.domain,
          s.desire_lane,
          0::integer as active_adult_bucket,
          case
            when s.distinct_adults >= 5 then (floor(s.distinct_adults / 5.0)::integer * 5)
            when s.explicit_cold_start then 5
            else 0
          end as unmet_adult_bucket,
          case
            when s.distinct_adults >= 5 or s.explicit_cold_start then 10000
            else 0
          end as deficit_ratio_bps,
          coalesce(s.top_tags, '{}'::text[]) as top_tags,
          case when s.explicit_cold_start then 'cold_start_signal' else 'fallback_pocket_k5' end as signal_source
        from marketing.supply_gap_signals s
        where (s.distinct_adults >= 5 or s.explicit_cold_start)
          and (v_city is null or lower(s.city) = v_city)
        order by 2, 1, 4;
      end if;
    end;
    $fn$;

    revoke all on function marketing.contact_fence(text, text, date) from public;
    revoke all on function marketing.supply_demand_k5(text) from public;
    revoke all on function marketing.supply_deficit_k5(text) from public;
    if exists (select 1 from pg_roles where rolname = 'network_service') then
      grant execute on function marketing.contact_fence(text, text, date) to network_service;
      grant execute on function marketing.supply_demand_k5(text) to network_service;
      grant execute on function marketing.supply_deficit_k5(text) to network_service;
    end if;
    end if;
  end if;
end $$;

revoke all on schema marketing from public;
revoke all on all tables in schema marketing from public;
do $$
declare
  tbl record;
begin
  for tbl in
    select tablename
    from pg_tables
    where schemaname = 'marketing'
  loop
    execute format('alter table marketing.%I enable row level security', tbl.tablename);
    execute format('alter table marketing.%I force row level security', tbl.tablename);
    if exists (select 1 from pg_roles where rolname = 'network_service') then
      execute format('drop policy if exists service_all on marketing.%I', tbl.tablename);
      execute format('create policy service_all on marketing.%I for all to network_service using (true) with check (true)', tbl.tablename);
    end if;
    if exists (select 1 from pg_roles where rolname = 'platform_service') then
      execute format('drop policy if exists platform_service_all on marketing.%I', tbl.tablename);
      execute format('create policy platform_service_all on marketing.%I for all to platform_service using (true) with check (true)', tbl.tablename);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant usage on schema marketing to network_service;
    grant select, insert, update, delete on all tables in schema marketing to network_service;
    grant usage, select on all sequences in schema marketing to network_service;
  end if;
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant usage on schema marketing to platform_service;
    grant select, insert, update, delete on all tables in schema marketing to platform_service;
    grant usage, select on all sequences in schema marketing to platform_service;
  end if;
  if exists (select 1 from pg_roles where rolname = 'network_prospect_replay_reader')
    and to_regclass('marketing.pending_platform_stops') is not null then
    drop policy if exists replay_reader_select on marketing.pending_platform_stops;
    create policy replay_reader_select on marketing.pending_platform_stops
      for select to network_prospect_replay_reader using (true);
  end if;
end $$;
