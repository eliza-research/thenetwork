alter table network.ops_alert_posts
  add column delivery_key uuid,
  add column batch_hash text,
  add column outcome text check (outcome in ('unknown', 'accepted', 'rejected')),
  add column pending_episodes jsonb check (pending_episodes is null or jsonb_typeof(pending_episodes) = 'array');

create index ops_alert_pending on network.ops_alert_posts (id) where pending_episodes is not null;
grant update (outcome, ok, pending_episodes) on network.ops_alert_posts to network_service;
