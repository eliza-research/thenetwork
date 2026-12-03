alter table platform.outbound
  add column if not exists quiet_held boolean not null default false,
  add column if not exists admission_context_hash text check (admission_context_hash ~ '^[0-9a-f]{64}$');

update platform.outbound set quiet_held = true
where status = 'deferred_quiet_hours' and not quiet_held;
