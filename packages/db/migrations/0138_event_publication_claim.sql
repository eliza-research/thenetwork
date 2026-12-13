alter table platform.external_events
  add column if not exists provider_create_requested_at timestamptz;
