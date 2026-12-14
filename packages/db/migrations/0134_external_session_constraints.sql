alter table network.external_fallback_sessions
  add column if not exists constraints_json jsonb not null default '{}'::jsonb;

create index if not exists external_rec_quarantine_folded_key
  on platform.external_rec_quarantine (lower(key));
