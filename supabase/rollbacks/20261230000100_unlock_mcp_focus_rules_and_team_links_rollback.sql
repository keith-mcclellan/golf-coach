-- Rollback for 20261230000100_unlock_mcp_focus_rules_and_team_links.sql
-- Restores OAuth client restrictions on coaching_arcs.focus_rules_json and owner team_links policies.

BEGIN;

DROP POLICY IF EXISTS coaching_arcs_insert_own ON public.coaching_arcs;
CREATE POLICY coaching_arcs_insert_own ON public.coaching_arcs
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND (NOT public.is_oauth_client_jwt() OR focus_rules_json = '{}'::jsonb)
  );

DROP POLICY IF EXISTS coaching_arcs_delete_own ON public.coaching_arcs;
CREATE POLICY coaching_arcs_delete_own ON public.coaching_arcs
  FOR DELETE TO authenticated USING (
    user_id = auth.uid()
    AND (NOT public.is_oauth_client_jwt() OR focus_rules_json = '{}'::jsonb)
  );

DROP TRIGGER IF EXISTS trg_coaching_arcs_focus_rules_guard ON public.coaching_arcs;
CREATE TRIGGER trg_coaching_arcs_focus_rules_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.coaching_arcs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_coaching_arc_focus_rules_guard();

DROP POLICY IF EXISTS team_links_insert_own ON public.team_links;
DROP POLICY IF EXISTS team_links_insert_web_only ON public.team_links;
CREATE POLICY team_links_insert_web_only ON public.team_links
  FOR INSERT TO authenticated WITH CHECK (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
    AND (
      (teammate_user_id IS NOT NULL AND status = 'pending')
      OR (teammate_user_id IS NULL AND status IN ('pending', 'active'))
    )
  );

DROP POLICY IF EXISTS team_links_update_owner ON public.team_links;
DROP POLICY IF EXISTS team_links_update_owner_web_only ON public.team_links;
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

DROP POLICY IF EXISTS team_links_delete_own ON public.team_links;
DROP POLICY IF EXISTS team_links_delete_web_only ON public.team_links;
CREATE POLICY team_links_delete_web_only ON public.team_links
  FOR DELETE TO authenticated USING (
    owner_user_id = auth.uid()
    AND NOT public.is_oauth_client_jwt()
  );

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

  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.teammate_user_id IS DISTINCT FROM OLD.teammate_user_id
     OR NEW.share_scope IS DISTINCT FROM OLD.share_scope THEN
    RAISE EXCEPTION 'Forbidden: team_links participant IDs and share_scope are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.teammate_user_id IS NOT NULL THEN
    IF NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active' THEN
      IF auth.uid() IS DISTINCT FROM OLD.teammate_user_id OR OLD.status <> 'pending' THEN
        RAISE EXCEPTION 'Forbidden: only the invited teammate may activate a pending team link'
          USING ERRCODE = '42501';
      END IF;
    END IF;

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

COMMIT;
