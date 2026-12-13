create table network.engine_judge_reservations (
  app_id text not null references platform.apps(id),
  day date not null,
  id uuid not null,
  reserved_micros bigint not null check (reserved_micros > 0),
  charged_micros bigint check (charged_micros >= 0),
  primary key (app_id, day, id)
);

grant select, insert, update, delete on network.engine_judge_reservations to network_service;
alter table network.engine_judge_reservations enable row level security;
alter table network.engine_judge_reservations force row level security;
create policy service_app on network.engine_judge_reservations for all to network_service
  using (app_id = current_setting('app.app_id', true))
  with check (app_id = current_setting('app.app_id', true));
