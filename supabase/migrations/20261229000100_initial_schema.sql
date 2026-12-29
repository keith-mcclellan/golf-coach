-- Holistic Golf Coach v5.0 — Initial Multi-User RLS Schema Migration (14-digit UTC)
-- Enforces strict multi-tenant RLS (TO authenticated), non-forgeable teammate consent,
-- OAuth client scope isolation across INSERT/UPDATE/DELETE, 48h immutable feel_cue gate,
-- private Storage RLS, and hardened SECURITY DEFINER RPCs with SET search_path = ''.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =============================================================================
-- Helper: Detect third-party OAuth client JWTs safely
-- =============================================================================

CREATE OR REPLACE FUNCTION public.is_oauth_client_jwt()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(nullif(auth.jwt() ->> 'client_id', ''), '') <> '';
$$;

REVOKE ALL ON FUNCTION public.is_oauth_client_jwt() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_oauth_client_jwt() TO authenticated;

-- =============================================================================
-- 0. Allowlist table for locked signups (checked by before_user_created hook)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.auth_allowlist_emails (
  email text PRIMARY KEY,
  is_active boolean NOT NULL DEFAULT true,
  added_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.auth_allowlist_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_allowlist_emails FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.auth_allowlist_emails FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 1. golfer_profiles (1:1 per user)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.golfer_profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  dexterity text NOT NULL DEFAULT 'RH' CHECK (dexterity IN ('RH', 'LH')),
  unit_system text NOT NULL DEFAULT 'imperial' CHECK (unit_system IN ('imperial', 'metric')),
  handicap_index numeric(4, 1),
  hcp_history_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  season_phase text NOT NULL DEFAULT 'off_season_rebuild'
    CHECK (season_phase IN ('off_season_rebuild', 'pre_season_build', 'in_season_peak', 'tournament_week')),
  primary_env_context text NOT NULL DEFAULT 'indoor_mat'
    CHECK (primary_env_context IN ('indoor_mat', 'outdoor_grass', 'mixed')),
  mobility_notes text NOT NULL DEFAULT '',
  coaching_charter_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled_modules_json jsonb NOT NULL DEFAULT '{"putting_coach": false, "live_caddie": true, "mat_lie_auditor": true, "short_game_50y": true}'::jsonb,
  visual_style text NOT NULL DEFAULT 'clean_minimalist',
  ignored_facility_rep_names text[] NOT NULL DEFAULT ARRAY[]::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.golfer_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.golfer_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY golfer_profiles_select_own ON public.golfer_profiles
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY golfer_profiles_insert_own ON public.golfer_profiles
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY golfer_profiles_update_own ON public.golfer_profiles
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY golfer_profiles_delete_own ON public.golfer_profiles
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 2. clubs_and_shots (bag matrix + clock system + <50y 3-trajectory matrix)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.clubs_and_shots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  club_name text NOT NULL,
  club_category text NOT NULL CHECK (club_category IN ('driver', 'wood', 'hybrid', 'iron', 'wedge', 'putter')),
  loft_deg numeric(4, 1),
  equipment_revision_date date NOT NULL DEFAULT CURRENT_DATE,
  equipment_notes text NOT NULL DEFAULT '',
  shot_type text NOT NULL DEFAULT 'stock',
  clock_pos text CHECK (clock_pos IS NULL OR clock_pos IN ('8', '9', '10', '11', 'full')),
  trajectory_window text CHECK (trajectory_window IS NULL OR trajectory_window IN ('low_runner', 'stock_medium', 'high_soft')),
  is_stock_default boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clubs_and_shots_user_club
  ON public.clubs_and_shots (user_id, club_name);

ALTER TABLE public.clubs_and_shots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clubs_and_shots FORCE ROW LEVEL SECURITY;

CREATE POLICY clubs_and_shots_select_own ON public.clubs_and_shots
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY clubs_and_shots_insert_own ON public.clubs_and_shots
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY clubs_and_shots_update_own ON public.clubs_and_shots
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY clubs_and_shots_delete_own ON public.clubs_and_shots
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 3. sessions
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source_type text NOT NULL DEFAULT 'trackman_report'
    CHECK (source_type IN ('trackman_report', 'trackman_activity', 'batch_import', 'manual_note')),
  report_uuid uuid,
  env_context text NOT NULL DEFAULT 'indoor_mat'
    CHECK (env_context IN ('indoor_mat', 'outdoor_grass')),
  sensor_model text NOT NULL DEFAULT 'trackman_io',
  facility_key text,
  bay_key text,
  session_mode text NOT NULL DEFAULT 'practice',
  practice_stage text NOT NULL DEFAULT 'blocked'
    CHECK (practice_stage IN ('blocked', 'differential', 'random_transfer')),
  bay_calibration_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  subjective_notes text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_started
  ON public.sessions (user_id, started_at DESC);

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions FORCE ROW LEVEL SECURITY;

CREATE POLICY sessions_select_own ON public.sessions
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY sessions_insert_own ON public.sessions
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY sessions_update_own ON public.sessions
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY sessions_delete_own ON public.sessions
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 4. shots
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.shots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  external_shot_id text,
  shot_time timestamptz,
  club_name text NOT NULL,
  carry_yds numeric(6, 2),
  total_yds numeric(6, 2),
  club_speed_mph numeric(6, 2),
  ball_speed_mph numeric(6, 2),
  smash_factor numeric(5, 3),
  spin_rate_rpm numeric(7, 1),
  launch_angle_deg numeric(5, 2),
  attack_angle_deg numeric(5, 2),
  club_path_deg numeric(5, 2),
  face_angle_deg numeric(5, 2),
  face_to_path_deg numeric(5, 2),
  land_angle_deg numeric(5, 2),
  carry_side_yds numeric(6, 2),
  impact_offset_mm numeric(6, 2),
  impact_height_mm numeric(6, 2),
  low_point_distance_in numeric(6, 2),
  mat_fat_risk text NOT NULL DEFAULT 'clean_turf'
    CHECK (mat_fat_risk IN ('clean_turf', 'mat_forgiven_heavy', 'turf_fat_risk')),
  tempo_3_to_1 numeric(5, 2),
  reduced_accuracy boolean NOT NULL DEFAULT false,
  drill_tag text,
  exclude_reason text
    CHECK (exclude_reason IS NULL OR exclude_reason IN ('guest_shot', 'sensor_misread', 'speed_training', 'warm_up')),
  pose_and_visual_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shots_user_session
  ON public.shots (user_id, session_id);
CREATE INDEX IF NOT EXISTS idx_shots_user_club_time
  ON public.shots (user_id, club_name, created_at DESC);

ALTER TABLE public.shots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shots FORCE ROW LEVEL SECURITY;

CREATE POLICY shots_select_own ON public.shots
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY shots_insert_own ON public.shots
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY shots_update_own ON public.shots
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY shots_delete_own ON public.shots
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 5. virtual_rounds
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.virtual_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  external_round_id text,
  course_name text NOT NULL,
  tee_name text NOT NULL DEFAULT '',
  env_context text NOT NULL DEFAULT 'indoor_mat'
    CHECK (env_context IN ('indoor_mat', 'outdoor_grass')),
  putting_settings_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  gross_score integer,
  sg_summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  players_scorecards_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  played_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_virtual_rounds_user_played
  ON public.virtual_rounds (user_id, played_at DESC);

ALTER TABLE public.virtual_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.virtual_rounds FORCE ROW LEVEL SECURITY;

CREATE POLICY virtual_rounds_select_own ON public.virtual_rounds
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY virtual_rounds_insert_own ON public.virtual_rounds
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY virtual_rounds_update_own ON public.virtual_rounds
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY virtual_rounds_delete_own ON public.virtual_rounds
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 6. round_shots
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.round_shots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  round_id uuid NOT NULL REFERENCES public.virtual_rounds(id) ON DELETE CASCADE,
  hole_no integer NOT NULL CHECK (hole_no BETWEEN 1 AND 18),
  shot_no integer NOT NULL CHECK (shot_no >= 1),
  club text NOT NULL,
  start_dist_yds numeric(6, 2),
  end_dist_yds numeric(6, 2),
  start_lie text NOT NULL DEFAULT 'fairway',
  end_lie text NOT NULL DEFAULT 'fairway',
  penalty_strokes integer NOT NULL DEFAULT 0 CHECK (penalty_strokes >= 0),
  gimme_given boolean NOT NULL DEFAULT false,
  reduced_accuracy boolean NOT NULL DEFAULT false,
  measurement_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_round_shots_user_round
  ON public.round_shots (user_id, round_id, hole_no, shot_no);

ALTER TABLE public.round_shots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.round_shots FORCE ROW LEVEL SECURITY;

CREATE POLICY round_shots_select_own ON public.round_shots
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY round_shots_insert_own ON public.round_shots
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY round_shots_update_own ON public.round_shots
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY round_shots_delete_own ON public.round_shots
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 7. coaching_arcs (focus_rules_json protected across INSERT, UPDATE, AND DELETE)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.coaching_arcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  slot text NOT NULL CHECK (slot IN ('primary_impact', 'short_game')),
  title text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'graduated', 'archived')),
  baseline_metrics_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  target_metrics_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  noise_gate_sessions_count integer NOT NULL DEFAULT 0 CHECK (noise_gate_sessions_count >= 0),
  focus_rules_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_coaching_arcs_user_status
  ON public.coaching_arcs (user_id, status);

ALTER TABLE public.coaching_arcs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coaching_arcs FORCE ROW LEVEL SECURITY;

CREATE POLICY coaching_arcs_select_own ON public.coaching_arcs
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY coaching_arcs_insert_own ON public.coaching_arcs
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND (NOT public.is_oauth_client_jwt() OR focus_rules_json = '{}'::jsonb)
  );
CREATE POLICY coaching_arcs_update_own ON public.coaching_arcs
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY coaching_arcs_delete_own ON public.coaching_arcs
  FOR DELETE TO authenticated USING (
    user_id = auth.uid()
    AND (NOT public.is_oauth_client_jwt() OR focus_rules_json = '{}'::jsonb)
  );

-- =============================================================================
-- 8. coaching_journal (tsvector GIN + immutable first_tested_at + 48h gate)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.coaching_journal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  entry_type text NOT NULL
    CHECK (entry_type IN ('session_note', 'homework', 'feel_cue', 'drill', 'equipment_change', 'physical_note')),
  club text,
  session_id uuid REFERENCES public.sessions(id) ON DELETE SET NULL,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'testing', 'keeper_48h', 'completed', 'archived')),
  first_tested_at timestamptz,
  retention_verified_at timestamptz,
  youtube_video_id text CHECK (youtube_video_id IS NULL OR youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  timestamp_sec integer CHECK (timestamp_sec IS NULL OR timestamp_sec >= 0),
  telemetry_delta_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(entry_type, '') || ' ' || coalesce(club, '') || ' ' || coalesce(content, '')
    )
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_coaching_journal_user_created
  ON public.coaching_journal (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_coaching_journal_search_tsv
  ON public.coaching_journal USING GIN (search_tsv);

ALTER TABLE public.coaching_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coaching_journal FORCE ROW LEVEL SECURITY;

CREATE POLICY coaching_journal_select_own ON public.coaching_journal
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY coaching_journal_insert_own ON public.coaching_journal
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY coaching_journal_update_own ON public.coaching_journal
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY coaching_journal_delete_own ON public.coaching_journal
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 9. coach_knowledge (deterministic sentinel '__model__' prevents NULL dupes)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.coach_knowledge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  channel_handle text NOT NULL,
  coach_name text NOT NULL,
  record_type text NOT NULL CHECK (record_type IN ('transcript_chunk', 'coach_model_summary')),
  video_id text NOT NULL DEFAULT '__model__' CHECK (
    (record_type = 'coach_model_summary' AND video_id = '__model__')
    OR (record_type = 'transcript_chunk' AND video_id ~ '^[A-Za-z0-9_-]{11}$')
  ),
  video_title text NOT NULL DEFAULT '',
  start_sec integer NOT NULL DEFAULT 0 CHECK (start_sec >= 0),
  end_sec integer NOT NULL DEFAULT 0 CHECK (end_sec >= start_sec),
  chunk_text text NOT NULL DEFAULT '',
  distilled_model_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(coach_name, '') || ' ' || coalesce(channel_handle, '') || ' '
      || coalesce(video_title, '') || ' ' || coalesce(chunk_text, '')
    )
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, channel_handle, record_type, video_id, start_sec)
);

CREATE INDEX IF NOT EXISTS idx_coach_knowledge_user_channel
  ON public.coach_knowledge (user_id, channel_handle);
CREATE UNIQUE INDEX IF NOT EXISTS uq_coach_knowledge_model_summary
  ON public.coach_knowledge (user_id, channel_handle)
  WHERE record_type = 'coach_model_summary';
CREATE INDEX IF NOT EXISTS idx_coach_knowledge_search_tsv
  ON public.coach_knowledge USING GIN (search_tsv);

ALTER TABLE public.coach_knowledge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coach_knowledge FORCE ROW LEVEL SECURITY;

CREATE POLICY coach_knowledge_select_own ON public.coach_knowledge
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY coach_knowledge_insert_own ON public.coach_knowledge
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY coach_knowledge_update_own ON public.coach_knowledge
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY coach_knowledge_delete_own ON public.coach_knowledge
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 10. bay_camera_profiles
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.bay_camera_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  facility_key text NOT NULL,
  bay_key text NOT NULL,
  camera_role text NOT NULL CHECK (camera_role IN ('FO', 'DL')),
  roll_deg numeric(6, 3) NOT NULL DEFAULT 0,
  vp_xy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  bg_structural_fingerprint text NOT NULL DEFAULT '',
  sensor_model text NOT NULL DEFAULT 'trackman_io',
  manual_override_at timestamptz,
  rolling_physics_baseline_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, facility_key, bay_key, camera_role)
);

ALTER TABLE public.bay_camera_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bay_camera_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY bay_camera_profiles_select_own ON public.bay_camera_profiles
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY bay_camera_profiles_insert_own ON public.bay_camera_profiles
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY bay_camera_profiles_update_own ON public.bay_camera_profiles
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY bay_camera_profiles_delete_own ON public.bay_camera_profiles
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 11. course_yardage_guides (authenticated-only reads of shared + own rows)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.course_yardage_guides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  course_name text NOT NULL,
  hole_no integer NOT NULL CHECK (hole_no BETWEEN 1 AND 18),
  green_slope_summary text NOT NULL DEFAULT '',
  false_fronts text[] NOT NULL DEFAULT ARRAY[]::text[],
  dead_zones text[] NOT NULL DEFAULT ARRAY[]::text[],
  safe_miss_quadrants text[] NOT NULL DEFAULT ARRAY[]::text[],
  personal_notes text NOT NULL DEFAULT '',
  green_grid_storage_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_course_yardage_course_hole
  ON public.course_yardage_guides (course_name, hole_no);

ALTER TABLE public.course_yardage_guides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.course_yardage_guides FORCE ROW LEVEL SECURITY;

CREATE POLICY course_yardage_guides_select_shared_or_own ON public.course_yardage_guides
  FOR SELECT TO authenticated USING (user_id IS NULL OR user_id = auth.uid());
CREATE POLICY course_yardage_guides_insert_own ON public.course_yardage_guides
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY course_yardage_guides_update_own ON public.course_yardage_guides
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY course_yardage_guides_delete_own ON public.course_yardage_guides
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- =============================================================================
-- 12. team_links (Non-forgeable teammate consent + strictly web-session-only)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.team_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  teammate_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  teammate_label text NOT NULL DEFAULT '',
  imported_stats_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  share_scope text NOT NULL DEFAULT 'aggregated_stats_only'
    CHECK (share_scope = 'aggregated_stats_only'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (teammate_user_id IS NULL OR teammate_user_id <> owner_user_id)
);

CREATE INDEX IF NOT EXISTS idx_team_links_owner_teammate
  ON public.team_links (owner_user_id, teammate_user_id, status);

ALTER TABLE public.team_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_links FORCE ROW LEVEL SECURITY;

CREATE POLICY team_links_select_participant ON public.team_links
  FOR SELECT TO authenticated USING (
    owner_user_id = auth.uid() OR teammate_user_id = auth.uid()
  );

-- Owners inviting another user (teammate_user_id IS NOT NULL) MUST start in 'pending'.
-- External imported-stats links (teammate_user_id IS NULL) may start 'pending' or 'active'.
CREATE POLICY team_links_insert_web_only ON public.team_links
  FOR INSERT TO authenticated WITH CHECK (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
    AND (
      (teammate_user_id IS NOT NULL AND status = 'pending')
      OR (teammate_user_id IS NULL AND status IN ('pending', 'active'))
    )
  );

-- ONLY the target teammate (web session) can approve ('pending' -> 'active') or revoke consent.
CREATE POLICY team_links_update_teammate_consent ON public.team_links
  FOR UPDATE TO authenticated
  USING (
    teammate_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
  )
  WITH CHECK (
    teammate_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
    AND status IN ('active', 'revoked')
  );

-- Owners may update imported_stats_json / label or revoke, NEVER self-activate a user link.
CREATE POLICY team_links_update_owner_web_only ON public.team_links
  FOR UPDATE TO authenticated
  USING (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
  )
  WITH CHECK (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
    AND (teammate_user_id IS NULL OR status IN ('pending', 'revoked'))
  );

CREATE POLICY team_links_delete_web_only ON public.team_links
  FOR DELETE TO authenticated USING (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
  );

-- =============================================================================
-- Revoke all anon table privileges explicitly (least-privilege posture)
-- =============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;

-- =============================================================================
-- Security Triggers (All hardened with SET search_path = '')
-- =============================================================================

CREATE OR REPLACE FUNCTION public.enforce_team_links_consent_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF public.is_oauth_client_jwt() THEN
    RAISE EXCEPTION 'Forbidden: third-party OAuth clients cannot modify team_links'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.teammate_user_id IS NOT NULL AND NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'Forbidden: links referencing a teammate_user_id must start in pending status until approved by the teammate'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: immutable identity and scope columns
  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.teammate_user_id IS DISTINCT FROM OLD.teammate_user_id
     OR NEW.share_scope IS DISTINCT FROM OLD.share_scope THEN
    RAISE EXCEPTION 'Forbidden: team_links participant IDs and share_scope are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.teammate_user_id IS NOT NULL THEN
    -- Only the target teammate may transition pending -> active
    IF NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active' THEN
      IF auth.uid() IS DISTINCT FROM OLD.teammate_user_id OR OLD.status <> 'pending' THEN
        RAISE EXCEPTION 'Forbidden: only the invited teammate may activate a pending team link'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    -- Teammate updates may only change status/updated_at (not owner metadata)
    IF auth.uid() = OLD.teammate_user_id AND auth.uid() IS DISTINCT FROM OLD.owner_user_id THEN
      IF NEW.teammate_label IS DISTINCT FROM OLD.teammate_label
         OR NEW.imported_stats_json IS DISTINCT FROM OLD.imported_stats_json THEN
        RAISE EXCEPTION 'Forbidden: teammates may only approve or revoke consent status'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_team_links_consent_guard ON public.team_links;
CREATE TRIGGER trg_team_links_consent_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.team_links
  FOR EACH ROW EXECUTE FUNCTION public.enforce_team_links_consent_transition();

CREATE OR REPLACE FUNCTION public.enforce_coaching_arc_focus_rules_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF public.is_oauth_client_jwt() THEN
    IF TG_OP = 'INSERT' AND NEW.focus_rules_json IS DISTINCT FROM '{}'::jsonb THEN
      RAISE EXCEPTION 'Forbidden: third-party OAuth clients cannot set coaching_arcs.focus_rules_json'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.focus_rules_json IS DISTINCT FROM OLD.focus_rules_json THEN
      RAISE EXCEPTION 'Forbidden: third-party OAuth clients cannot modify coaching_arcs.focus_rules_json'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' AND OLD.focus_rules_json IS DISTINCT FROM '{}'::jsonb THEN
      RAISE EXCEPTION 'Forbidden: third-party OAuth clients cannot delete coaching_arcs with locked focus_rules_json'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_coaching_arcs_focus_rules_guard ON public.coaching_arcs;
CREATE TRIGGER trg_coaching_arcs_focus_rules_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.coaching_arcs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_coaching_arc_focus_rules_guard();

CREATE OR REPLACE FUNCTION public.enforce_feel_cue_48h_retention()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.first_tested_at IS DISTINCT FROM OLD.first_tested_at THEN
    RAISE EXCEPTION 'Forbidden: first_tested_at is immutable and cannot be backdated'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.entry_type = 'feel_cue' AND NEW.status = 'keeper_48h' THEN
    IF NEW.first_tested_at IS NULL OR (now() - NEW.first_tested_at) < interval '48 hours' THEN
      RAISE EXCEPTION '48-hour cold-start retention gate: feel_cue cannot be promoted to keeper_48h before 48 hours have elapsed'
        USING ERRCODE = '22023';
    END IF;
    IF NEW.retention_verified_at IS NULL THEN
      NEW.retention_verified_at := now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_coaching_journal_48h_retention ON public.coaching_journal;
CREATE TRIGGER trg_coaching_journal_48h_retention
  BEFORE INSERT OR UPDATE ON public.coaching_journal
  FOR EACH ROW EXECUTE FUNCTION public.enforce_feel_cue_48h_retention();

CREATE OR REPLACE FUNCTION public.enforce_daily_session_quota()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_recent_count integer;
BEGIN
  SELECT count(*) INTO v_recent_count
  FROM public.sessions
  WHERE user_id = NEW.user_id
    AND created_at >= now() - interval '24 hours';

  IF v_recent_count >= 50 THEN
    RAISE EXCEPTION 'Daily session ingest quota exceeded (max 50 sessions per 24 hours)'
      USING ERRCODE = '54000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sessions_daily_quota ON public.sessions;
CREATE TRIGGER trg_sessions_daily_quota
  BEFORE INSERT ON public.sessions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_daily_session_quota();

-- =============================================================================
-- Auth Hook: before_user_created allowlist enforcement (SEC-01)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.before_user_created_allowlist(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text;
  v_allowed boolean;
BEGIN
  v_email := lower(trim(coalesce(event->'user'->>'email', '')));
  IF v_email = '' THEN
    RETURN jsonb_build_object(
      'error',
      jsonb_build_object(
        'http_code', 403,
        'message', 'Signup rejected: email address is required'
      )
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.auth_allowlist_emails
    WHERE lower(email) = v_email
      AND is_active = true
  ) INTO v_allowed;

  IF NOT v_allowed THEN
    RETURN jsonb_build_object(
      'error',
      jsonb_build_object(
        'http_code', 403,
        'message', 'Signup restricted to allowlisted golfers'
      )
    );
  END IF;

  RETURN '{}'::jsonb;
END;
$$;

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
REVOKE ALL ON FUNCTION public.before_user_created_allowlist(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.before_user_created_allowlist(jsonb) TO supabase_auth_admin;

-- =============================================================================
-- Aggregated-Only Teammate Stats RPC (SEC-06 / AC-28)
-- Verifies non-forgeable active consent approved by p_teammate_user_id.
-- Strictly numeric club rollups ONLY: zero video URLs, bay/facility names, or raw timestamps.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_teammate_aggregated_stats(p_teammate_user_id uuid)
RETURNS TABLE (
  club_name text,
  shot_count bigint,
  p25_carry_yds numeric,
  median_carry_yds numeric,
  p75_carry_yds numeric,
  median_total_yds numeric,
  median_land_angle_deg numeric,
  median_smash_factor numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_has_consent boolean;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.team_links tl
    WHERE tl.owner_user_id = v_caller
      AND tl.teammate_user_id = p_teammate_user_id
      AND tl.status = 'active'
      AND tl.share_scope = 'aggregated_stats_only'
  ) INTO v_has_consent;

  IF NOT v_has_consent THEN
    RAISE EXCEPTION 'No active aggregated_stats_only team_links consent approved by requested teammate'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT agg.*
  FROM (
    SELECT
      s.club_name,
      count(*)::bigint AS shot_count,
      round((percentile_cont(0.25) WITHIN GROUP (ORDER BY s.carry_yds))::numeric, 1) AS p25_carry_yds,
      round((percentile_cont(0.50) WITHIN GROUP (ORDER BY s.carry_yds))::numeric, 1) AS median_carry_yds,
      round((percentile_cont(0.75) WITHIN GROUP (ORDER BY s.carry_yds))::numeric, 1) AS p75_carry_yds,
      round((percentile_cont(0.50) WITHIN GROUP (ORDER BY s.total_yds))::numeric, 1) AS median_total_yds,
      round((percentile_cont(0.50) WITHIN GROUP (ORDER BY s.land_angle_deg))::numeric, 1) AS median_land_angle_deg,
      round((percentile_cont(0.50) WITHIN GROUP (ORDER BY s.smash_factor))::numeric, 3) AS median_smash_factor
    FROM public.shots s
    WHERE s.user_id = p_teammate_user_id
      AND s.exclude_reason IS NULL
      AND s.reduced_accuracy = false
      AND s.carry_yds IS NOT NULL
    GROUP BY s.club_name
  ) AS agg
  ORDER BY agg.median_carry_yds DESC NULLS LAST;
END;
$$;

REVOKE ALL ON FUNCTION public.get_teammate_aggregated_stats(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_teammate_aggregated_stats(uuid) TO authenticated;

-- =============================================================================
-- Keepalive Health Probe RPC (Explicitly granted to anon for secret-gated /keepalive)
-- Executes strictly SELECT 1 without accessing any table data.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.keepalive_ping()
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT 1;
$$;

REVOKE ALL ON FUNCTION public.keepalive_ping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.keepalive_ping() TO anon, authenticated;

-- =============================================================================
-- Private Supabase Storage Bucket & User-Folder RLS Policies (SEC-06)
-- =============================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'swing-visuals',
  'swing-visuals',
  false,
  10485760,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY swing_visuals_select_own ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'swing-visuals'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY swing_visuals_insert_own ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'swing-visuals'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY swing_visuals_update_own ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'swing-visuals'
    AND (storage.foldername(name))[1] = auth.uid()::text
  )
  WITH CHECK (
    bucket_id = 'swing-visuals'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY swing_visuals_delete_own ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'swing-visuals'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

COMMIT;
