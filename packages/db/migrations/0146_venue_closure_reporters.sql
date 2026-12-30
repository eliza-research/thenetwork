-- 0146: Track which members reported a venue closed, so permanent closure
-- needs two independent reporters (spec/models/venue_lifecycle.md).
-- Reporters before this migration are unknown, so legacy closure_reports
-- counts reset to the known reporter count instead of counting toward the
-- two-reporter threshold. Venue status is unchanged.
-- Runs once (public.__migrations); safe to run again.

alter table platform.venues
  add column if not exists closure_reporters jsonb not null default '[]'::jsonb;

update platform.venues
set closure_reporters = (closure_reporters #>> '{}')::jsonb
where jsonb_typeof(closure_reporters) = 'string';

update platform.venues
set closure_reports = jsonb_array_length(closure_reporters)
where closure_reports <> jsonb_array_length(closure_reporters);
