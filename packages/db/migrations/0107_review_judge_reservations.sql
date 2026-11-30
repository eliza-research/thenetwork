create table network.review_judge_reservations (
  app_id text not null,
  day date not null,
  id uuid not null,
  micros numeric not null check (micros > 0),
  receipts jsonb check (receipts is null or jsonb_typeof(receipts) = 'array'),
  primary key (app_id, day, id)
);

create index review_judge_reservations_ready on network.review_judge_reservations (app_id, day, id)
  where receipts is not null;

grant select, insert, update, delete on network.review_judge_reservations to network_service;
alter table network.review_judge_reservations enable row level security;
alter table network.review_judge_reservations force row level security;
create policy service_all on network.review_judge_reservations for all to network_service
  using (app_id = current_setting('app.app_id', true))
  with check (app_id = current_setting('app.app_id', true));
