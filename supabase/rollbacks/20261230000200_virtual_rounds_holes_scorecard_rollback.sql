-- Rollback for 20261230000200_virtual_rounds_holes_scorecard.sql

BEGIN;

ALTER TABLE public.virtual_rounds
  DROP COLUMN IF EXISTS holes_json,
  DROP COLUMN IF EXISTS par,
  DROP COLUMN IF EXISTS total_distance_yds,
  DROP COLUMN IF EXISTS round_format;

COMMIT;
