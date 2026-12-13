-- Count open provisional no-shows per member. The boolean alone cannot tell
-- one open provisional from two, so confirming or reversing the first of two
-- cleared the flag and the second settle charged or kept the wrong strikes.
alter table platform.member_reliability
  add column if not exists provisional_no_shows integer not null default 0;

update platform.member_reliability
  set provisional_no_shows = 1
  where provisional_no_show = true and provisional_no_shows = 0;
