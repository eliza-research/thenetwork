-- 0106: unified signup drafts across all four apps with optional selected domains,
-- plus runtime grants for platform.member_domains.
-- Safe to run on both fresh databases (before 9001_oauth_schema) and upgraded databases.

do $$
declare
  c record;
begin
  if to_regclass('oauth.signup_drafts') is not null then
    for c in
      select conname
      from pg_constraint
      where conrelid = 'oauth.signup_drafts'::regclass
        and contype = 'c'
        and pg_get_constraintdef(oid) like '%app_id%'
    loop
      execute format('alter table oauth.signup_drafts drop constraint if exists %I', c.conname);
    end loop;

    alter table oauth.signup_drafts
      add constraint signup_drafts_app_id_check
      check (app_id in ('ntwrk', 'slop', 'peon', 'friends'));

    alter table oauth.signup_drafts
      add column if not exists domains text[] not null default '{}'::text[];

    if not exists (
      select 1
      from pg_constraint
      where conrelid = 'oauth.signup_drafts'::regclass
        and conname = 'signup_drafts_domains_check'
    ) then
      alter table oauth.signup_drafts
        add constraint signup_drafts_domains_check
        check (domains <@ array['dating', 'friendship', 'business']::text[]);
    end if;

    if exists (select 1 from pg_roles where rolname = 'network_service') then
      grant select, insert, update, delete on oauth.signup_drafts to network_service;
    end if;
  end if;

  if to_regclass('platform.member_domains') is not null then
    if exists (select 1 from pg_roles where rolname = 'platform_service') then
      grant select, insert, update, delete on platform.member_domains to platform_service;
      revoke truncate on platform.member_domains from platform_service;
    end if;
    if exists (select 1 from pg_roles where rolname = 'network_service') then
      grant select, insert, update, delete on platform.member_domains to network_service;
    end if;
  end if;
end $$;
