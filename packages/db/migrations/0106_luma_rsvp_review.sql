alter table platform.external_event_rsvps
  add column luma_review_actor text,
  add column luma_review_phone_hash text,
  add column luma_reviewed_at timestamptz,
  add column luma_confirmed_at timestamptz,
  add constraint external_event_rsvps_luma_review_shape check (
    (luma_review_actor is null and luma_review_phone_hash is null and luma_reviewed_at is null and luma_confirmed_at is null)
    or (
      platform = 'luma' and luma_review_actor is not null and luma_reviewed_at is not null
      and (luma_review_phone_hash is not null or (status = 'pending_approval' and luma_confirmed_at is null))
      and (luma_confirmed_at is null or (status = 'approved' and luma_confirmed_at >= luma_reviewed_at))
    )
  );

create unique index external_event_rsvps_luma_review_contact
  on platform.external_event_rsvps (luma_review_phone_hash, event_id)
  where luma_review_phone_hash is not null;
