alter table network.public_events
  add column if not exists solo_all_ages boolean,
  add column if not exists solo_minimum_age smallint check (solo_minimum_age between 1 and 999);
