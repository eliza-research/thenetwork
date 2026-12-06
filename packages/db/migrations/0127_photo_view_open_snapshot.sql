-- The view page loads photos 1..count of one open answer in order. Pin the
-- item ids of that open on the link so a take-back or delete during the load
-- cannot renumber the photos that are still to load.
alter table platform.photo_page_links
  add column view_item_ids text[] check (view_item_ids is null or (purpose = 'view' and cardinality(view_item_ids) between 1 and 3));
