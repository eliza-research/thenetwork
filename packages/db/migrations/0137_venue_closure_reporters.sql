-- 0137: Track which members reported a venue closed, so permanent closure
-- needs two independent reporters (spec/models/venue_lifecycle.md).
-- Existing closure_reports counts keep their value; reporters before this
-- migration are unknown and start as an empty list.
-- Runs once (public.__migrations); safe to run again.

alter table platform.venues
  add column if not exists closure_reporters jsonb not null default '[]'::jsonb;
