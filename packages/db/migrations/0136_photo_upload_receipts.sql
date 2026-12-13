alter table platform.photo_upload_links
  drop constraint if exists photo_upload_links_outcome_check,
  add constraint photo_upload_links_outcome_check check (outcome in ('processing', 'uploaded', 'refused')),
  add column if not exists batch_id text check (batch_id ~ '^[a-f0-9]{32}$'),
  add column if not exists requested_count int check (requested_count between 1 and 4),
  add column if not exists stored_count int check (stored_count between 0 and requested_count);

create unique index if not exists photo_upload_links_batch on platform.photo_upload_links(batch_id)
  where batch_id is not null;
create index if not exists photo_upload_links_processing on platform.photo_upload_links(used_at)
  where outcome = 'processing';
