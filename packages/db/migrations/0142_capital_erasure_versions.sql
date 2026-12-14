create table if not exists network.capital_erasure_versions (
  app_id text primary key references platform.apps(id),
  version bigint not null check (version > 0)
);
alter table network.capital_erasure_versions enable row level security;
alter table network.capital_erasure_versions force row level security;
drop policy if exists service_app on network.capital_erasure_versions;
create policy service_app on network.capital_erasure_versions for all to network_service
  using (app_id = current_setting('app.app_id', true)) with check (app_id = current_setting('app.app_id', true));
grant select, insert, update on network.capital_erasure_versions to network_service;
