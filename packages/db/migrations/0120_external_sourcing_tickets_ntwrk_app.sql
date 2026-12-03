do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'platform.external_sourcing_tickets'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ~* '\mapp_id\M'
  loop
    execute format('alter table platform.external_sourcing_tickets drop constraint if exists %I', c.conname);
  end loop;

  alter table platform.external_sourcing_tickets
    add constraint external_sourcing_tickets_app_id_check
    check (app_id in ('slop', 'friends', 'ntwrk'));
end $$;
