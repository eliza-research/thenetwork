-- A member can hold provisional no-shows from several meetups at once. The boolean
-- alone cannot say how many are outstanding, so each confirm or reverse consumed
-- the wrong charge. Track the outstanding count beside the boolean.
alter table platform.member_reliability
  add column if not exists provisional_no_show_count integer not null default 0;

update platform.member_reliability
  set provisional_no_show_count = 1
  where provisional_no_show and provisional_no_show_count = 0;
