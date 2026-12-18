-- The migration runner holds the migration lock and one transaction. Run as the
-- schema owner with BYPASSRLS, with the old workers stopped. Keep public names,
-- URLs, evidence, opaque member IDs, storage keys and message bodies unchanged.
-- As in 0007, put back every affected composite FK before the transaction ends.
set local row_security = off;

create function pg_temp.concept(v text) returns text language sql immutable strict as $$
  select case v
    when 'slop' then 'love' when 'dating' then 'love'
    when 'peon' then 'career' when 'business' then 'career'
    when 'friends' then 'friendship'
    when 'dating_preference' then 'love_preference'
    when 'new_friends' then 'new_friendship' when 'parent_friends' then 'parent_friendship'
    else v end
$$;

-- Marketing allows custom lane names. Only this built-in lane changed.
create function pg_temp.concept_lane(v text) returns text language sql immutable strict as $$
  select case v when 'peon_gigs' then 'career_gigs' else v end
$$;

-- Only rewrite quoted enum literals in definitions from the catalog.
create function pg_temp.concept_literals(v text) returns text language sql immutable strict as $$
  select replace(replace(replace(replace(replace(v,
    '''slop''', '''love'''), '''peon''', '''career'''), '''friends''', '''friendship'''),
    '''dating''', '''love'''), '''business''', '''career''')
$$;

-- Network IDs and matching tags have a namespace before the first colon.
-- Do not replace substrings in IDs or the text that follows the namespace.
create function pg_temp.concept_prefix(v text) returns text language sql immutable strict as $$
  select case when v like 'llm:dating:%' then 'llm:love:' || substr(v, 12)
  when v like 'learned:%' then 'learned:' || pg_temp.concept(substr(v, 9))
  when strpos(v, ':') > 0 then
    pg_temp.concept(split_part(v, ':', 1)) || substr(v, strpos(v, ':'))
  else v end
$$;

create temp table concept_constraints on commit drop as
  select c.conrelid::regclass as rel, c.conname, pg_temp.concept_literals(pg_get_constraintdef(c.oid)) as definition
  from pg_constraint c join pg_namespace n on n.oid = c.connamespace
  where n.nspname in ('network','platform','analytics','notify','oauth','marketing')
    and c.conrelid <> 'platform.tcpa_consent_proofs'::regclass
    and ((c.contype = 'c' and pg_get_constraintdef(c.oid) <> pg_temp.concept_literals(pg_get_constraintdef(c.oid)))
      or (c.contype = 'f' and (c.confrelid = 'platform.apps'::regclass or exists (
        select from pg_attribute a where a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attname = 'app_id'
      ))));

do $$
declare r record;
begin
  for r in select * from concept_constraints loop
    execute format('alter table %s drop constraint %I', r.rel, r.conname);
  end loop;
end $$;

-- The original brand family is part of each immutable consent proof's hash.
-- Enforce the new names on new writes without modifying historical evidence.
alter table platform.tcpa_consent_proofs drop constraint tcpa_consent_proofs_brand_family_check;
alter table platform.tcpa_consent_proofs add constraint tcpa_consent_proofs_brand_family_check
  check (brand_family in ('ntwrk','love','career','friendship')) not valid;

-- Pause only these side effects for the key changes. The DDL locks are held
-- until commit. Every exception rolls the entire migration back.
alter table platform.audit disable trigger audit_no_change;
alter table network.staff_audit disable trigger staff_audit_no_change;
alter table platform.staff_safety_holds disable trigger photo_offers_end_staff_hold;
alter table network.bounded_home_help disable trigger forget_stale_home_help_consent;
alter table network.bounded_home_help disable trigger forget_stale_home_help_venue;

update platform.apps set id = pg_temp.concept(id) where id in ('slop','peon','friends');
update platform.networks set id = pg_temp.concept_prefix(id), app_id = pg_temp.concept(app_id)
  where app_id in ('slop','peon','friends');
update network.network_state set id = pg_temp.concept_prefix(id) where app_id in ('slop','peon','friends');
update platform.report_safety_carryovers
  set app_id = pg_temp.concept(app_id), origin_runtime_id = pg_temp.concept_prefix(origin_runtime_id)
  where app_id in ('slop','peon','friends');
update platform.staff_safety_holds
  set released_apps = array(select pg_temp.concept(a) from unnest(released_apps) a)
  where released_apps && array['slop','peon','friends'];
update platform.matchmaker_personas
  set verticals = (select jsonb_agg(pg_temp.concept(a)) from jsonb_array_elements_text(verticals) a)
  where verticals ?| array['slop','peon','friends'];
update platform.settings set value = pg_temp.concept(value) where key = 'legacy_default_app';

-- OAuth and Notify install their schemas after numbered migrations on a new
-- database. An upgrade may also have tables from the retired marketing service.
do $$
declare r record;
begin
  if to_regclass('oauth.grants') is not null then
    alter table oauth.grants disable trigger keep_cloud_grant_authority;
  end if;
  if to_regclass('oauth.signup_drafts') is not null then
    update oauth.signup_drafts set domains = array(select pg_temp.concept(d) from unnest(domains) d)
      where domains && array['dating','business'];
  end if;
  for r in
    select c.oid::regclass as rel, a.attname as col
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('network','platform','analytics','notify','oauth','marketing')
      and c.relkind = 'r' and a.attgenerated = '' and not a.attisdropped
      and c.oid not in ('platform.networks'::regclass, 'platform.report_safety_carryovers'::regclass)
      and (a.attname in ('app_id','origin_app','named_app','from_app','to_app','origin_brand','target_app_id','core_cost_app_id',
                         'persona_id','assigned_persona','vertical','network_id','desire_lane')
        or (a.attname = 'domain' and c.oid <> 'platform.apps'::regclass)
        or (a.attname in ('tags','candidate_tags','top_tags') and a.atttypid = 'text[]'::regtype))
  loop
    if r.col = 'network_id' then
      execute format('update %1$s set %2$I = pg_temp.concept_prefix(%2$I) where %2$I ~ ''^(slop|peon|friends):''', r.rel, r.col);
    elsif r.col = 'desire_lane' then
      execute format('update %s set desire_lane = pg_temp.concept_lane(desire_lane) where desire_lane = ''peon_gigs''', r.rel);
    elsif r.col in ('tags','candidate_tags','top_tags') then
      execute format('update %1$s set %2$I = array(select pg_temp.concept_prefix(t) from unnest(%2$I) t)
        where exists (select from unnest(%2$I) t where t ~ ''^(slop|peon|friends|dating|business|dating_preference|llm:dating):'')', r.rel, r.col);
    else
      execute format('update %1$s set %2$I = pg_temp.concept(%2$I) where %2$I in (''slop'',''peon'',''friends'',''dating'',''business'')', r.rel, r.col);
    end if;
  end loop;
  if to_regclass('oauth.grants') is not null then
    alter table oauth.grants enable trigger keep_cloud_grant_authority;
  end if;
end $$;

alter table platform.audit enable trigger audit_no_change;
alter table network.staff_audit enable trigger staff_audit_no_change;
alter table platform.staff_safety_holds enable trigger photo_offers_end_staff_hold;
alter table network.bounded_home_help enable trigger forget_stale_home_help_consent;
alter table network.bounded_home_help enable trigger forget_stale_home_help_venue;

alter table platform.matchmaker_personas alter column verticals set default '["love","friendship"]'::jsonb;
alter table platform.external_events alter column app_id set default 'friendship';
alter table platform.external_sourcing_tickets alter column app_id set default 'love';
alter table platform.peon_external_referrals alter column app_id set default 'career';

update network.intents set details = pg_temp.concept_prefix(details)
  where details ~ '^(slop|peon|friends|dating|business):';
update network.entity_tags set tag_id = pg_temp.concept_prefix(tag_id), facet = pg_temp.concept(facet)
  where tag_id ~ '^(slop|peon|friends|dating|business|dating_preference):' or facet = 'dating_preference';
update network.requests set desire_id = pg_temp.concept(desire_id)
  where desire_id in ('dating','new_friends','parent_friends');
update network.messages set type = 'career_candidate_search' where type = 'peon_candidate_search';

do $$
declare r record;
begin
  for r in select * from concept_constraints loop
    execute format('alter table %s add constraint %I %s', r.rel, r.conname, r.definition);
  end loop;
end $$;

-- The saved state, waiting turns and signup data carry typed identifiers in
-- JSON. Rewrite only those fields, never message text, consent wording, hashes,
-- signed authorities, IDs or member-supplied answers.
create function pg_temp.concept_code(v text) returns text language sql immutable strict as $$
  select case when v ~ '^(slop|peon|friends|dating|business)_' then
    pg_temp.concept(split_part(v, '_', 1)) || substr(v, strpos(v, '_'))
  else v end
$$;

create function pg_temp.concept_json(v jsonb, field text default '') returns jsonb
language plpgsql immutable strict as $$
declare s text;
begin
  case jsonb_typeof(v)
    when 'array' then
      return coalesce((select jsonb_agg(pg_temp.concept_json(x, field) order by i)
        from jsonb_array_elements(v) with ordinality as a(x,i)), v);
    when 'object' then
      return coalesce((select jsonb_object_agg(
        case when field in ('askCounts','gateReasons') then pg_temp.concept_code(k)
          when field in ('intentControls','standingClosed','renewalAsked','renewalRefusedAt','emptyIntentNotices')
            then pg_temp.concept_prefix(k)
          when k = 'datingGoal' then 'loveGoal' when k = 'dateScore' then 'loveScore' else k end,
        pg_temp.concept_json(x, case when field = 'laneSpec' and k = 'id' then 'desireLane' else k end))
        from jsonb_each(v) as kv(k, x)), v);
    when 'string' then
      s := v #>> '{}';
      if field in ('desireLane','desireLanes','desireLaneId','desire_lane') then
        return to_jsonb(pg_temp.concept_lane(s));
      elsif field in ('app','appId','app_id','originBrand','domain','domains','domainId','targetApp','packId',
                   'defaultAppId','compatibleAppIds','preferredAgentPersonas',
                   'desireId','desireIds','desire','desires','notWanted','objectiveId','pool','connectionType','facet') then
        return to_jsonb(pg_temp.concept(s));
      elsif field in ('tag','tags','tagId','publicTags','details','networkId','network_id','runtimeId','key','keys','withdrawnBy') then
        return to_jsonb(pg_temp.concept_prefix(s));
      elsif field in ('lane','lanes','matchLane','tagLane','league','mode','venueMode') then
        return to_jsonb(case s when 'date' then 'love' when 'Date' then 'Love'
          when 'TagDate' then 'TagLove' when 'LeagueDate' then 'LeagueLove' else s end);
      elsif field in ('reason','reasons','generator','type','kind','variant') then
        return to_jsonb(pg_temp.concept_code(s));
      end if;
    else null;
  end case;
  return v;
end $$;

update network.network_state set state = pg_temp.concept_json(state);
update network.opportunities set generator = pg_temp.concept_code(generator)
  where generator ~ '^(slop|peon|friends|dating|business)_';
update platform.inbound set response = pg_temp.concept_json(response), event = pg_temp.concept_json(event),
  outcome = pg_temp.concept_code(outcome)
  where response is not null or event is not null or outcome = 'peon_candidate_search';
update platform.memberships set profile = pg_temp.concept_json(profile)
  where profile ?| array['domains','domain','datingGoal','lanesPreferences'];
do $$ begin
  if to_regclass('oauth.signup_drafts') is not null then
    update oauth.signup_drafts set fields = pg_temp.concept_json(fields);
  end if;
  if to_regclass('marketing.desire_lanes') is not null then
    update marketing.desire_lanes set id = pg_temp.concept_lane(id), spec = pg_temp.concept_json(spec, 'laneSpec')
      where id = 'peon_gigs' or spec ?| array['id','defaultAppId','compatibleAppIds','preferredAgentPersonas'];
  end if;
end $$;

-- Rename the app-specific columns and relations in place so FKs, grants and RLS keep
-- pointing to the same OIDs. Update the PL/pgSQL trigger bodies as well.
alter table platform.venues rename column date_score to love_score;
alter table network.peon_candidate_search_drafts rename to career_candidate_search_drafts;
alter table network.peon_gig_drafts rename to career_gig_drafts;
alter table network.peon_gig_outcomes rename to career_gig_outcomes;
alter table platform.peon_external_referrals rename to career_external_referrals;
alter function network.erase_peon_search_draft() rename to erase_career_search_draft;
alter trigger erase_peon_search_draft on platform.memberships rename to erase_career_search_draft;

do $$
declare r record;
begin
  for r in select conrelid::regclass as rel, conname from pg_constraint
    where connamespace in ('network'::regnamespace, 'platform'::regnamespace) and conname like 'peon\_%'
  loop
    execute format('alter table %s rename constraint %I to %I', r.rel, r.conname, replace(r.conname, 'peon_', 'career_'));
  end loop;
  for r in select oid::regclass as rel, relname from pg_class
    where relnamespace in ('network'::regnamespace, 'platform'::regnamespace)
      and relkind = 'i' and relname ~ '^(idx_)?peon_'
  loop
    execute format('alter index %s rename to %I', r.rel, replace(r.relname, 'peon_', 'career_'));
  end loop;

  execute replace(pg_get_functiondef('network.erase_career_search_draft()'::regprocedure), 'network.peon_', 'network.career_');
  execute replace(pg_get_functiondef('network.erase_entity_tags_and_gigs()'::regprocedure), 'network.peon_', 'network.career_');
  execute pg_temp.concept_literals(pg_get_functiondef(
    'platform.console_teen_roster_allowed(text,text,text[],integer,integer,text[],text[])'::regprocedure));
  execute pg_temp.concept_literals(pg_get_functiondef('platform.is_suppressed_phone_hash(text)'::regprocedure));
  execute pg_temp.concept_literals(pg_get_functiondef(
    'platform.purge_bound_external_prospects(text,text,timestamptz)'::regprocedure));
end $$;

-- Roles are cluster-wide. Do not rename or drop a role used by another
-- database. Move only this database's grants, preserving column restrictions.
create temp table concept_roles on commit drop as
  select oid as role_id, rolname as old_name,
    regexp_replace(rolname, '[^_]+$', pg_temp.concept(regexp_replace(rolname, '^.*_', ''))) as new_name
  from pg_roles where rolname ~ '^network_observatory_(analytics_)?(slop|friends|peon)$';

do $$
declare r record; g record;
begin
  for r in select * from concept_roles order by new_name loop
    begin
      execute format('create role %I nologin', r.new_name);
    exception when duplicate_object or unique_violation then null;
    end;
    if exists (select from pg_roles where rolname = r.new_name and (rolcanlogin or rolsuper or rolbypassrls)) then
      raise exception 'Invalid console role %', r.new_name;
    end if;
    for g in
      select 'usage on schema ' || quote_ident(n.nspname) as privilege
        from pg_namespace n, lateral aclexplode(n.nspacl) p
        where n.nspname in ('network','platform','analytics') and p.grantee = r.role_id and p.privilege_type = 'USAGE'
      union all
      select 'select on ' || c.oid::regclass
        from pg_class c, lateral aclexplode(c.relacl) p
        where c.relnamespace in ('network'::regnamespace,'platform'::regnamespace,'analytics'::regnamespace)
          and p.grantee = r.role_id and p.privilege_type = 'SELECT'
      union all
      select format('select (%I) on %s', a.attname, a.attrelid::regclass)
        from pg_attribute a, lateral aclexplode(a.attacl) p
        where a.attrelid = 'network.review_judgments'::regclass and p.grantee = r.role_id and p.privilege_type = 'SELECT'
      union all
      select 'execute on function ' || f.oid::regprocedure
        from pg_proc f, lateral aclexplode(f.proacl) p
        where f.pronamespace = 'platform'::regnamespace and p.grantee = r.role_id and p.privilege_type = 'EXECUTE'
    loop
      execute format('grant %s to %I', g.privilege, r.new_name);
      execute format('revoke %s from %I', g.privilege, r.old_name);
    end loop;
  end loop;

  -- Preserve the analytics subgroup and the actual console login memberships.
  for g in
    select role_map.new_name, coalesce(new_member.new_name, m.rolname) as member_name,
      a.inherit_option, a.set_option
    from pg_auth_members a join concept_roles role_map on role_map.role_id = a.roleid
    join pg_roles m on m.oid = a.member left join concept_roles new_member on new_member.role_id = a.member
    order by 1, 2
  loop
    if not exists (select from pg_auth_members a where a.roleid = g.new_name::regrole and a.member = g.member_name::regrole) then
      execute format('grant %I to %I with inherit %s, set %s', g.new_name, g.member_name, g.inherit_option::text, g.set_option::text);
    end if;
  end loop;
end $$;

-- Change only the scoped app and role on each policy, retaining all additional
-- filters, the service roles, command and permissive/restrictive mode.
do $$
declare r record; new_name text;
begin
  for r in select * from pg_policies
    where schemaname in ('network','platform','analytics') and (
      qual <> pg_temp.concept_literals(qual) or with_check <> pg_temp.concept_literals(with_check)
      or policyname ~ '^(peon_)' or roles && array(select old_name from concept_roles))
  loop
    if r.qual <> pg_temp.concept_literals(r.qual) or r.with_check <> pg_temp.concept_literals(r.with_check) then
      execute format('alter policy %I on %I.%I to %s %s %s',
        r.policyname, r.schemaname, r.tablename,
        (select string_agg(quote_ident(coalesce(c.new_name, v)), ', ') from unnest(r.roles) v left join concept_roles c on c.old_name = v),
        case when r.qual is not null then 'using (' || pg_temp.concept_literals(r.qual) || ')' end,
        case when r.with_check is not null then 'with check (' || pg_temp.concept_literals(r.with_check) || ')' end);
    end if;
    new_name := replace(replace(replace(r.policyname, 'slop', 'love'), 'peon', 'career'), 'friends', 'friendship');
    if new_name <> r.policyname then
      execute format('alter policy %I on %I.%I rename to %I', r.policyname, r.schemaname, r.tablename, new_name);
    end if;
  end loop;
  for r in select * from pg_views
    where schemaname in ('network','platform') and viewname ~ '_(slop|peon|friends)$'
  loop
    execute format('create or replace view %I.%I with (security_barrier) as %s',
      r.schemaname, r.viewname, pg_temp.concept_literals(r.definition));
    new_name := regexp_replace(r.viewname, '[^_]+$', pg_temp.concept(regexp_replace(r.viewname, '^.*_', '')));
    execute format('alter view %I.%I rename to %I', r.schemaname, r.viewname, new_name);
  end loop;
end $$;

reset row_security;
