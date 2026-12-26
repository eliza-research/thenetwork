-- 0137: The Network <-> AutoGTM integration seam.
-- Adds:
--   1. platform.gtm_suppression_digests: cross-service zero-PII STOP fence using shared
--      deterministic contact digests (never exposes raw PII or private PLATFORM_HASH_KEY).
--   2. platform.site_telemetry_daily: zero-PII daily edge telemetry aggregates forwarded
--      from Cloudflare Pages /_t and /r/* endpoints.
--   3. platform.pending_texts.attribution: preserves non-PII referral/campaign codes
--      across multi-turn SMS onboarding.

create table if not exists platform.gtm_suppression_digests (
  contact_digest text primary key check (contact_digest ~ '^[a-f0-9]{64}$'),
  digest_scheme  text not null check (digest_scheme in ('sha256', 'hmac-sha256')),
  channel        text not null check (channel in ('phone', 'email')),
  source         text not null check (source in ('network', 'autogtm')),
  reason         text not null,
  permanent      boolean not null default true,
  suppress_until timestamptz,
  phone_hash     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists gtm_suppression_digests_updated_idx
  on platform.gtm_suppression_digests (updated_at asc, contact_digest asc);

create index if not exists gtm_suppression_digests_channel_idx
  on platform.gtm_suppression_digests (channel, updated_at asc);

create index if not exists gtm_suppression_digests_phone_hash_idx
  on platform.gtm_suppression_digests (phone_hash)
  where phone_hash is not null;

create table if not exists platform.site_telemetry_daily (
  day          date not null,
  app_id       text not null references platform.apps (id),
  event        text not null,
  utm_source   text not null default '',
  utm_medium   text not null default '',
  utm_campaign text not null default '',
  utm_content  text not null default '',
  qr_batch     text not null default '',
  ref          text not null default '',
  cta          text not null default '',
  event_count  integer not null default 0 check (event_count >= 0),
  updated_at   timestamptz not null default now(),
  primary key (day, app_id, event, utm_source, utm_medium, utm_campaign, utm_content, qr_batch, ref, cta)
);

create index if not exists site_telemetry_daily_app_day_idx
  on platform.site_telemetry_daily (app_id, day desc, event);

alter table platform.pending_texts
  add column if not exists attribution jsonb;

revoke all on platform.gtm_suppression_digests from public;
revoke all on platform.site_telemetry_daily from public;

do $$
declare
  a text;
  role_name text;
begin
  alter table platform.gtm_suppression_digests enable row level security;
  alter table platform.gtm_suppression_digests force row level security;
  alter table platform.site_telemetry_daily enable row level security;
  alter table platform.site_telemetry_daily force row level security;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on platform.gtm_suppression_digests to network_service;
    grant select, insert, update, delete on platform.site_telemetry_daily to network_service;
    drop policy if exists service_all on platform.gtm_suppression_digests;
    create policy service_all on platform.gtm_suppression_digests for all to network_service
      using (current_setting('app.gtm_bridge', true) = 'on')
      with check (current_setting('app.gtm_bridge', true) = 'on');
    drop policy if exists service_all on platform.site_telemetry_daily;
    create policy service_all on platform.site_telemetry_daily for all to network_service
      using (current_setting('app.gtm_bridge', true) = 'on' or app_id = nullif(current_setting('app.app_id', true), ''))
      with check (current_setting('app.gtm_bridge', true) = 'on' or app_id = nullif(current_setting('app.app_id', true), ''));
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.gtm_suppression_digests to platform_service;
    grant select, insert, update, delete on platform.site_telemetry_daily to platform_service;
    drop policy if exists platform_all on platform.gtm_suppression_digests;
    create policy platform_all on platform.gtm_suppression_digests for all to platform_service
      using (current_setting('app.gtm_bridge', true) = 'on')
      with check (current_setting('app.gtm_bridge', true) = 'on');
    drop policy if exists platform_all on platform.site_telemetry_daily;
    create policy platform_all on platform.site_telemetry_daily for all to platform_service
      using (current_setting('app.gtm_bridge', true) = 'on' or app_id = nullif(current_setting('app.app_id', true), ''))
      with check (current_setting('app.gtm_bridge', true) = 'on' or app_id = nullif(current_setting('app.app_id', true), ''));
  end if;

  for a in select id from platform.apps order by id loop
    role_name := 'network_observatory_' || a;
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on platform.gtm_suppression_digests from %I', role_name);
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'network_observatory') then
    revoke all on platform.gtm_suppression_digests from network_observatory;
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_cross_app') then
    revoke all on platform.gtm_suppression_digests from network_observatory_cross_app;
  end if;
end $$;
