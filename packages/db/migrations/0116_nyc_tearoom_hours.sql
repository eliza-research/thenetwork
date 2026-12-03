with schedules(id, hours) as (
  values
    ('nyc-te-company-wv', '[
      {"weekday":1,"openMin":720,"closeMin":1080},
      {"weekday":2,"openMin":720,"closeMin":1080},
      {"weekday":3,"openMin":720,"closeMin":1080},
      {"weekday":4,"openMin":720,"closeMin":1080},
      {"weekday":5,"openMin":660,"closeMin":1080},
      {"weekday":6,"openMin":660,"closeMin":1080}
    ]'::jsonb),
    ('nyc-cha-an-ev', '[
      {"weekday":0,"openMin":840,"closeMin":1200},
      {"weekday":3,"openMin":840,"closeMin":1200},
      {"weekday":4,"openMin":840,"closeMin":1260},
      {"weekday":5,"openMin":720,"closeMin":1260},
      {"weekday":6,"openMin":720,"closeMin":1140}
    ]'::jsonb)
)
update platform.venues as venue
set hours = schedules.hours, updated_at = now()
from schedules
where venue.id = schedules.id
  and venue.source = 'curated'
  and venue.hours is distinct from schedules.hours;
