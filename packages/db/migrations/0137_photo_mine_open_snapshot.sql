-- The mine page loads photos 1..N of one open answer in order. Pin the photo
-- ids of that open on the link so deleting a photo while the page is open
-- cannot renumber the remaining photos and serve another photo under the
-- original label and sharing history.
alter table platform.photo_page_links
  add column mine_photo_ids text[] check (mine_photo_ids is null or purpose = 'mine');
