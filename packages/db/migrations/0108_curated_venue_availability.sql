update platform.venues
set status = 'closed_permanent', open_event_eligible = false, hours = '[]'::jsonb, updated_at = now()
where id in ('la-citizens-public-market', 'chi-timeout-market')
  and (status <> 'closed_permanent' or open_event_eligible or hours <> '[]'::jsonb);

with schedule(hours) as (
  values ('[
    {"weekday":0,"openMin":420,"closeMin":1140},
    {"weekday":1,"openMin":420,"closeMin":1140},
    {"weekday":2,"openMin":420,"closeMin":1140},
    {"weekday":3,"openMin":420,"closeMin":1140},
    {"weekday":4,"openMin":420,"closeMin":1140},
    {"weekday":5,"openMin":540,"closeMin":960}
  ]'::jsonb)
)
update platform.venues as venue
set hours = schedule.hours, updated_at = now()
from schedule
where venue.id = 'chi-french-market' and venue.hours is distinct from schedule.hours;
