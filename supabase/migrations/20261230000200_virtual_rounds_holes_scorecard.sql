-- Holistic Golf Coach v5.0 — Add hole-by-hole scorecard storage to virtual_rounds
-- Enables full holistic scorecard analytics (bell curve, Front/Back 9, 6x3 chunks,
-- Par x Yardage buckets, emotional carry-over, same-day sequencing, per-course labs)
-- natively in query_golf_analytics(view="course_audit") without requiring shot-level GraphQL data.

BEGIN;

ALTER TABLE public.virtual_rounds
  ADD COLUMN IF NOT EXISTS holes_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS par integer,
  ADD COLUMN IF NOT EXISTS total_distance_yds integer,
  ADD COLUMN IF NOT EXISTS round_format text NOT NULL DEFAULT 'individual';

COMMIT;
