alter table platform.external_prospects
  add column if not exists recontact_count integer not null default 0 check (recontact_count >= 0);

create index if not exists external_prospects_city_eligible_recontact
  on platform.external_prospects (city, recontact_count, expires_at)
  where held = false and red_flagged = false;
