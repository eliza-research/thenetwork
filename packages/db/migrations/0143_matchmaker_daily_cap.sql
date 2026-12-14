alter table platform.matchmaker_personas
  add column if not exists daily_outbound_day date;

update platform.matchmaker_personas
set daily_outbound_day = timezone(tz, updated_at)::date
where daily_outbound_day is null and daily_outbound_count > 0;
