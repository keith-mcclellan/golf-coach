-- Paired Rollback for supabase/migrations/20261229000100_initial_schema.sql
-- Stored in supabase/rollbacks/ so `supabase db push` does not auto-execute it.

BEGIN;

-- 1. Drop Storage RLS policies
DROP POLICY IF EXISTS swing_visuals_select_own ON storage.objects;
DROP POLICY IF EXISTS swing_visuals_insert_own ON storage.objects;
DROP POLICY IF EXISTS swing_visuals_update_own ON storage.objects;
DROP POLICY IF EXISTS swing_visuals_delete_own ON storage.objects;

-- 2. Drop triggers explicitly
DROP TRIGGER IF EXISTS trg_team_links_consent_guard ON public.team_links;
DROP TRIGGER IF EXISTS trg_coaching_arcs_focus_rules_guard ON public.coaching_arcs;
DROP TRIGGER IF EXISTS trg_coaching_journal_48h_retention ON public.coaching_journal;
DROP TRIGGER IF EXISTS trg_sessions_daily_quota ON public.sessions;

-- 3. Drop tables in reverse foreign-key dependency order
DROP TABLE IF EXISTS public.team_links;
DROP TABLE IF EXISTS public.course_yardage_guides;
DROP TABLE IF EXISTS public.bay_camera_profiles;
DROP TABLE IF EXISTS public.coach_knowledge;
DROP TABLE IF EXISTS public.coaching_journal;
DROP TABLE IF EXISTS public.coaching_arcs;
DROP TABLE IF EXISTS public.round_shots;
DROP TABLE IF EXISTS public.virtual_rounds;
DROP TABLE IF EXISTS public.shots;
DROP TABLE IF EXISTS public.sessions;
DROP TABLE IF EXISTS public.clubs_and_shots;
DROP TABLE IF EXISTS public.golfer_profiles;
DROP TABLE IF EXISTS public.auth_allowlist_emails;

-- 4. Drop functions & RPCs (after tables/policies that reference them)
DROP FUNCTION IF EXISTS public.keepalive_ping();
DROP FUNCTION IF EXISTS public.get_teammate_aggregated_stats(uuid);
DROP FUNCTION IF EXISTS public.before_user_created_allowlist(jsonb);
DROP FUNCTION IF EXISTS public.enforce_daily_session_quota();
DROP FUNCTION IF EXISTS public.enforce_feel_cue_48h_retention();
DROP FUNCTION IF EXISTS public.enforce_coaching_arc_focus_rules_guard();
DROP FUNCTION IF EXISTS public.enforce_team_links_consent_transition();
DROP FUNCTION IF EXISTS public.is_oauth_client_jwt();

COMMIT;
