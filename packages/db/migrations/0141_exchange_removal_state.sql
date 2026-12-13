alter table network.exchange_items
  add column if not exists removed_from text
  check (removed_from is null or
    (status = 'removed_safety' and removed_from in
      ('draft', 'active', 'paused', 'matched', 'fulfilled', 'closed', 'expired')));
