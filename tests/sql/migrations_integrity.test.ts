import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  "supabase/migrations/20261229000100_initial_schema.sql",
);
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  "supabase/rollbacks/20261229000100_initial_schema_rollback.sql",
);
const CONFIG_TOML_PATH = path.join(REPO_ROOT, "supabase/config.toml");

const TWELVE_CORE_TABLES = [
  "golfer_profiles",
  "clubs_and_shots",
  "sessions",
  "shots",
  "virtual_rounds",
  "round_shots",
  "coaching_arcs",
  "coaching_journal",
  "coach_knowledge",
  "bay_camera_profiles",
  "course_yardage_guides",
  "team_links",
];

function readSql(filePath: string): string {
  assert.ok(fs.existsSync(filePath), `Missing SQL file: ${path.relative(REPO_ROOT, filePath)}`);
  return fs.readFileSync(filePath, "utf8");
}

function extractPoliciesForTable(sql: string, table: string): string[] {
  const regex = new RegExp(
    `CREATE\\s+POLICY\\s+[^;]+\\bON\\s+public\\.${table}\\b[^;]*;`,
    "gi",
  );
  return [...sql.matchAll(regex)].map((m) => m[0]);
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const regex = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${fnName}\\s*\\([^)]*\\)[\\s\\S]*?AS\\s+\\$\\$[\\s\\S]*?\\$\\$;`,
    "i",
  );
  const match = sql.match(regex);
  assert.ok(match, `Missing function public.${fnName}`);
  return match[0];
}

test("P1: rollback SQL is stored in supabase/rollbacks/ (not supabase/migrations/) and migration uses 14-digit UTC prefix", () => {
  const migrationsDir = path.join(REPO_ROOT, "supabase/migrations");
  assert.ok(fs.existsSync(MIGRATION_PATH), "Missing 14-digit UTC migration 20261229000100_initial_schema.sql");
  assert.ok(fs.existsSync(ROLLBACK_PATH), "Missing rollback under supabase/rollbacks/");
  const migrationFiles = fs.readdirSync(migrationsDir);
  for (const f of migrationFiles) {
    assert.equal(f.toLowerCase().includes("rollback"), false, `Rollback file must NOT live inside supabase/migrations/: ${f}`);
  }
});

test("initial schema creates all 12 core tables plus auth_allowlist_emails", () => {
  const sql = readSql(MIGRATION_PATH);
  for (const table of [...TWELVE_CORE_TABLES, "auth_allowlist_emails"]) {
    assert.match(
      sql,
      new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?public\\.${table}\\b`, "i"),
      `Missing CREATE TABLE for ${table}`,
    );
  }
});

test("initial schema enables BOTH ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY on all 12 core tables", () => {
  const sql = readSql(MIGRATION_PATH);
  for (const table of TWELVE_CORE_TABLES) {
    assert.match(
      sql,
      new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\s*;`, "i"),
      `Missing ENABLE ROW LEVEL SECURITY on ${table}`,
    );
    assert.match(
      sql,
      new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY\\s*;`, "i"),
      `Missing FORCE ROW LEVEL SECURITY on ${table}`,
    );
  }
});

test("P0-3: every RLS policy on all 12 tables scopes strictly TO authenticated, checks auth.uid(), and revokes anon table grants", () => {
  const sql = readSql(MIGRATION_PATH);
  for (const table of TWELVE_CORE_TABLES) {
    const policies = extractPoliciesForTable(sql, table);
    assert.ok(policies.length >= 4, `Expected SELECT/INSERT/UPDATE/DELETE policies on ${table}, got ${policies.length}`);
    for (const pol of policies) {
      assert.match(pol, /\bTO\s+authenticated\b/i, `Policy on ${table} missing TO authenticated:\n${pol}`);
      assert.match(pol, /auth\.uid\(\)/i, `Policy on ${table} missing auth.uid():\n${pol}`);
    }
  }
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+public\s+FROM\s+anon\s*;/i);
});

test("initial schema creates tsvector search_tsv columns and GIN indexes on coaching_journal and coach_knowledge", () => {
  const sql = readSql(MIGRATION_PATH);
  for (const table of ["coaching_journal", "coach_knowledge"]) {
    const tableBlock = sql.match(
      new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?public\\.${table}\\b[^;]*;`, "i"),
    );
    assert.ok(tableBlock, `Missing table block for ${table}`);
    assert.match(tableBlock[0], /\bsearch_tsv\s+tsvector\b/i);
    assert.match(
      sql,
      new RegExp(`CREATE\\s+INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?\\w+\\s+ON\\s+public\\.${table}\\s+USING\\s+GIN\\s*\\(\\s*search_tsv\\s*\\)\\s*;`, "i"),
    );
  }
});

test("P0-3 & P1: before_user_created_allowlist uses SET search_path = '' and grants USAGE ON SCHEMA public to supabase_auth_admin", () => {
  const sql = readSql(MIGRATION_PATH);
  const fnSql = extractFunctionBlock(sql, "before_user_created_allowlist");
  assert.match(fnSql, /SECURITY\s+DEFINER/i);
  assert.match(fnSql, /SET\s+search_path\s*=\s*''/i);
  assert.match(fnSql, /public\.auth_allowlist_emails/i);
  assert.match(sql, /GRANT\s+USAGE\s+ON\s+SCHEMA\s+public\s+TO\s+supabase_auth_admin\s*;/i);
  assert.match(
    sql,
    /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.before_user_created_allowlist\s*\(\s*jsonb\s*\)\s+TO\s+supabase_auth_admin\s*;/i,
  );
});

test("P0-1: team_links prevents cross-tenant self-activation IDOR (pending on insert, teammate-only consent approval)", () => {
  const sql = readSql(MIGRATION_PATH);
  const policies = extractPoliciesForTable(sql, "team_links");

  const insertPol = policies.find((p) => /\bFOR\s+INSERT\b/i.test(p));
  assert.ok(insertPol, "Missing team_links INSERT policy");
  assert.match(insertPol, /is_oauth_client_jwt\(\)/i);
  assert.match(insertPol, /teammate_user_id\s+IS\s+NOT\s+NULL\s+AND\s+status\s*=\s*'pending'/i);

  const updatePolicies = policies.filter((p) => /\bFOR\s+UPDATE\b/i.test(p));
  assert.ok(updatePolicies.length >= 2, "Expected separate owner and teammate UPDATE policies on team_links");
  const teammatePol = updatePolicies.find((p) => /teammate_user_id\s*=\s*auth\.uid\(\)/i.test(p));
  assert.ok(teammatePol, "Missing teammate consent UPDATE policy on team_links");
  assert.match(teammatePol, /is_oauth_client_jwt\(\)/i);

  const ownerPol = updatePolicies.find((p) => /owner_user_id\s*=\s*auth\.uid\(\)/i.test(p));
  assert.ok(ownerPol, "Missing owner UPDATE policy on team_links");
  assert.match(ownerPol, /teammate_user_id\s+IS\s+NULL\s+OR\s+status\s+IN\s*\(\s*'pending'\s*,\s*'revoked'\s*\)/i);

  // Trigger must also guard consent state transition and block OAuth writes
  const trigFn = extractFunctionBlock(sql, "enforce_team_links_consent_transition");
  assert.match(trigFn, /is_oauth_client_jwt\(\)/i);
  assert.match(trigFn, /OLD\.teammate_user_id/i);
  assert.match(trigFn, /SET\s+search_path\s*=\s*''/i);
});

test("P0-2: is_oauth_client_jwt() blocks OAuth client INSERT, UPDATE, AND DELETE on locked coaching_arcs.focus_rules_json", () => {
  const sql = readSql(MIGRATION_PATH);
  const helperFn = extractFunctionBlock(sql, "is_oauth_client_jwt");
  assert.match(helperFn, /auth\.jwt\(\)\s*->>\s*'client_id'/i);
  assert.match(helperFn, /SET\s+search_path\s*=\s*''/i);

  const arcPolicies = extractPoliciesForTable(sql, "coaching_arcs");
  const deletePol = arcPolicies.find((p) => /\bFOR\s+DELETE\b/i.test(p));
  assert.ok(deletePol, "Missing coaching_arcs DELETE policy");
  assert.match(deletePol, /NOT\s+public\.is_oauth_client_jwt\(\)\s+OR\s+focus_rules_json\s*=\s*'\{\}'::jsonb/i);

  const guardFn = extractFunctionBlock(sql, "enforce_coaching_arc_focus_rules_guard");
  assert.match(guardFn, /TG_OP\s*=\s*'DELETE'/i);
  assert.match(guardFn, /OLD\.focus_rules_json/i);
  assert.match(guardFn, /SET\s+search_path\s*=\s*''/i);

  assert.match(
    sql,
    /CREATE\s+TRIGGER\s+trg_coaching_arcs_focus_rules_guard\s+BEFORE\s+INSERT\s+OR\s+UPDATE\s+OR\s+DELETE\s+ON\s+public\.coaching_arcs\b/i,
  );
});

test("P0-4: coaching_journal trigger locks first_tested_at immutable on UPDATE and enforces 48h cold-start gate", () => {
  const sql = readSql(MIGRATION_PATH);
  const fnSql = extractFunctionBlock(sql, "enforce_feel_cue_48h_retention");
  assert.match(fnSql, /TG_OP\s*=\s*'UPDATE'/i);
  assert.match(fnSql, /NEW\.first_tested_at\s+IS\s+DISTINCT\s+FROM\s+OLD\.first_tested_at/i);
  assert.match(fnSql, /interval\s+'48 hours'/i);
  assert.match(fnSql, /SET\s+search_path\s*=\s*''/i);
});

test("P0-9: coach_knowledge prevents duplicate coach_model_summary rows with deterministic sentinel and unique index", () => {
  const sql = readSql(MIGRATION_PATH);
  assert.match(
    sql,
    /CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?uq_coach_knowledge_model_summary\s+ON\s+public\.coach_knowledge\s*\(\s*user_id\s*,\s*channel_handle\s*\)\s+WHERE\s+record_type\s*=\s*'coach_model_summary'\s*;/i,
  );
  assert.match(sql, /'__model__'/);
});

test("initial schema creates private swing-visuals Storage bucket and user-scoped storage.objects RLS policies", () => {
  const sql = readSql(MIGRATION_PATH);
  assert.match(
    sql,
    /INSERT\s+INTO\s+storage\.buckets\s*\([^)]+\)\s*VALUES\s*\(\s*'swing-visuals'\s*,\s*'swing-visuals'\s*,\s*false\b/i,
  );
  const storagePolicies = [...sql.matchAll(/CREATE\s+POLICY\s+[^;]+\bON\s+storage\.objects\b[^;]*;/gi)].map(
    (m) => m[0],
  );
  assert.equal(storagePolicies.length, 4, "Expected SELECT/INSERT/UPDATE/DELETE storage.objects policies");
  for (const pol of storagePolicies) {
    assert.match(pol, /'swing-visuals'/i);
    assert.match(pol, /\(storage\.foldername\(name\)\)\[1\]\s*=\s*auth\.uid\(\)::text/i);
  }
});

test("P0-1 & P1: get_teammate_aggregated_stats(uuid) uses SECURITY DEFINER, SET search_path = '', non-forgeable consent direction, and numeric-only columns", () => {
  const sql = readSql(MIGRATION_PATH);
  const fnSql = extractFunctionBlock(sql, "get_teammate_aggregated_stats");

  assert.match(fnSql, /SECURITY\s+DEFINER/i);
  assert.match(fnSql, /SET\s+search_path\s*=\s*''/i);
  assert.match(fnSql, /public\.team_links/i);
  assert.match(fnSql, /tl\.owner_user_id\s*=\s*v_caller\s+AND\s+tl\.teammate_user_id\s*=\s*p_teammate_user_id/i);
  assert.doesNotMatch(
    fnSql,
    /tl\.owner_user_id\s*=\s*p_teammate_user_id\s+AND\s+tl\.teammate_user_id\s*=\s*v_caller/i,
    "Consent must strictly be granted by p_teammate_user_id (non-forgeable direction)",
  );
  // Prevent PL/pgSQL ERROR 42702 column/variable ambiguity with RETURNS TABLE output param
  assert.doesNotMatch(
    fnSql,
    /ORDER\s+BY\s+median_carry_yds\b/i,
    "get_teammate_aggregated_stats must qualify ORDER BY via subquery alias (avoid PL/pgSQL ERROR 42702)",
  );
  assert.match(
    fnSql,
    /ORDER\s+BY\s+agg\.median_carry_yds\b/i,
    "get_teammate_aggregated_stats must order via qualified subquery alias agg.median_carry_yds",
  );

  const returnsMatch = fnSql.match(/RETURNS\s+TABLE\s*\(([\s\S]*?)\)/i);
  assert.ok(returnsMatch);
  const returnCols = returnsMatch[1].toLowerCase();
  for (const forbiddenCol of ["video", "facility", "bay", "timestamp", "created_at", "shot_time", "email"]) {
    assert.equal(returnCols.includes(forbiddenCol), false);
  }
});

test("initial schema creates keepalive_ping() RPC executing SELECT 1 with SET search_path = ''", () => {
  const sql = readSql(MIGRATION_PATH);
  const fnSql = extractFunctionBlock(sql, "keepalive_ping");
  assert.match(fnSql, /SET\s+search_path\s*=\s*''/i);
  assert.match(fnSql, /SELECT\s+1\s*;/i);
});

test("rollback migration cleanly drops every function, storage policy, and all 13 tables", () => {
  const rollbackSql = readSql(ROLLBACK_PATH);

  for (const table of [...TWELVE_CORE_TABLES, "auth_allowlist_emails"]) {
    assert.match(
      rollbackSql,
      new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+public\\.${table}\\s*;`, "i"),
      `Rollback missing DROP TABLE IF EXISTS public.${table}`,
    );
  }

  for (const fn of [
    "keepalive_ping",
    "get_teammate_aggregated_stats",
    "before_user_created_allowlist",
    "enforce_team_links_consent_transition",
    "enforce_coaching_arc_focus_rules_guard",
    "enforce_feel_cue_48h_retention",
    "enforce_daily_session_quota",
    "is_oauth_client_jwt",
  ]) {
    assert.match(
      rollbackSql,
      new RegExp(`DROP\\s+FUNCTION\\s+IF\\s+EXISTS\\s+public\\.${fn}\\b`, "i"),
      `Rollback missing DROP FUNCTION IF EXISTS public.${fn}`,
    );
  }

  assert.match(rollbackSql, /DROP\s+POLICY\s+IF\s+EXISTS\s+[^;]+\bON\s+storage\.objects\s*;/i);
});

test("P0-3: supabase/config.toml disables public signup, uses authorization_url_path, and sets verify_jwt = false for Edge MCP gateway", () => {
  assert.ok(fs.existsSync(CONFIG_TOML_PATH), "Missing supabase/config.toml");
  const toml = fs.readFileSync(CONFIG_TOML_PATH, "utf8");
  assert.match(toml, /enable_signup\s*=\s*false/);
  assert.match(toml, /authorization_url_path\s*=\s*"\/oauth\/consent"/);
  assert.doesNotMatch(toml, /\bauthorization_path\s*=/);
  assert.match(toml, /\[functions\.mcp\]\s+verify_jwt\s*=\s*false/);
  assert.match(toml, /\[functions\.batch-import\]\s+verify_jwt\s*=\s*false/);
  assert.match(toml, /\[functions\.keepalive\]\s+verify_jwt\s*=\s*false/);
});

test("forward migration 20261230000100 unlocks MCP focus_rules_json & owner team_links while strictly preserving non-forgeable cross-user teammate consent", () => {
  const forwardPath = path.join(
    REPO_ROOT,
    "supabase/migrations/20261230000100_unlock_mcp_focus_rules_and_team_links.sql",
  );
  const forwardRollbackPath = path.join(
    REPO_ROOT,
    "supabase/rollbacks/20261230000100_unlock_mcp_focus_rules_and_team_links_rollback.sql",
  );
  const sql = readSql(forwardPath);
  const rollbackSql = readSql(forwardRollbackPath);

  // 1. Unlocks coaching_arcs.focus_rules_json for authenticated owner (including MCP OAuth JWTs)
  assert.match(
    sql,
    /DROP\s+TRIGGER\s+IF\s+EXISTS\s+trg_coaching_arcs_focus_rules_guard\s+ON\s+public\.coaching_arcs\s*;/i,
  );
  const arcPolicies = extractPoliciesForTable(sql, "coaching_arcs");
  const arcInsert = arcPolicies.find((p) => /\bFOR\s+INSERT\b/i.test(p));
  const arcDelete = arcPolicies.find((p) => /\bFOR\s+DELETE\b/i.test(p));
  assert.ok(arcInsert, "Forward migration must recreate coaching_arcs INSERT policy");
  assert.ok(arcDelete, "Forward migration must recreate coaching_arcs DELETE policy");
  for (const pol of [arcInsert, arcDelete]) {
    assert.match(pol, /\bTO\s+authenticated\b/i);
    assert.match(pol, /user_id\s*=\s*auth\.uid\(\)/i);
    assert.doesNotMatch(pol, /is_oauth_client_jwt\(\)/i, "coaching_arcs policy must allow authenticated MCP OAuth writes");
  }

  // 2. Unlocks owner team_links writes while preserving non-forgeable teammate consent invariants
  const teamPolicies = extractPoliciesForTable(sql, "team_links");
  const teamInsert = teamPolicies.find((p) => /\bFOR\s+INSERT\b/i.test(p));
  const teamOwnerUpdate = teamPolicies.find((p) => /\bFOR\s+UPDATE\b/i.test(p) && /owner_user_id\s*=\s*auth\.uid\(\)/i.test(p));
  const teamDelete = teamPolicies.find((p) => /\bFOR\s+DELETE\b/i.test(p));
  assert.ok(teamInsert && teamOwnerUpdate && teamDelete, "Forward migration must recreate owner team_links INSERT/UPDATE/DELETE policies");
  for (const pol of [teamInsert, teamOwnerUpdate, teamDelete]) {
    assert.match(pol, /\bTO\s+authenticated\b/i);
    assert.match(pol, /owner_user_id\s*=\s*auth\.uid\(\)/i);
    assert.doesNotMatch(pol, /is_oauth_client_jwt\(\)/i, "Owner team_links policies must allow authenticated MCP OAuth writes");
  }
  assert.match(teamInsert, /teammate_user_id\s+IS\s+NOT\s+NULL\s+AND\s+status\s*=\s*'pending'/i);
  assert.match(teamOwnerUpdate, /teammate_user_id\s+IS\s+NULL\s+OR\s+status\s+IN\s*\(\s*'pending'\s*,\s*'revoked'\s*\)/i);

  // Trigger must allow owner OAuth writes while STILL forbidding non-teammate or OAuth pending->active consent forging
  const trigFn = extractFunctionBlock(sql, "enforce_team_links_consent_transition");
  assert.match(trigFn, /SET\s+search_path\s*=\s*''/i);
  assert.match(trigFn, /NEW\.teammate_user_id\s+IS\s+NOT\s+NULL\s+AND\s+NEW\.status\s*<>\s*'pending'/i);
  assert.match(trigFn, /OLD\.teammate_user_id/i);
  assert.match(trigFn, /public\.is_oauth_client_jwt\(\)/i, "Cross-user teammate consent approval (pending->active) must still block OAuth forging");
  assert.doesNotMatch(
    trigFn,
    /BEGIN\s+IF\s+public\.is_oauth_client_jwt\(\)\s+THEN\s+RAISE\s+EXCEPTION/i,
    "Must not blanket-block owner OAuth writes at trigger entry",
  );

  // 3. Rollback cleanly restores previous OAuth locks on coaching_arcs and team_links
  assert.match(rollbackSql, /CREATE\s+TRIGGER\s+trg_coaching_arcs_focus_rules_guard/i);
  assert.match(rollbackSql, /team_links_insert_web_only/i);
  assert.match(rollbackSql, /team_links_update_owner_web_only/i);
  assert.match(rollbackSql, /team_links_delete_web_only/i);
});

test("forward migration 20261230000200 adds holes_json, par, total_distance_yds, and round_format to virtual_rounds with paired rollback", () => {
  const forwardPath = path.join(
    REPO_ROOT,
    "supabase/migrations/20261230000200_virtual_rounds_holes_scorecard.sql",
  );
  const forwardRollbackPath = path.join(
    REPO_ROOT,
    "supabase/rollbacks/20261230000200_virtual_rounds_holes_scorecard_rollback.sql",
  );
  const sql = readSql(forwardPath);
  const rollbackSql = readSql(forwardRollbackPath);

  assert.match(sql, /ALTER\s+TABLE\s+public\.virtual_rounds/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+holes_json\s+jsonb\s+NOT\s+NULL\s+DEFAULT\s+'\[\]'::jsonb/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+par\s+integer/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+total_distance_yds\s+integer/i);
  assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+round_format\s+text\s+NOT\s+NULL\s+DEFAULT\s+'individual'/i);

  assert.match(rollbackSql, /DROP\s+COLUMN\s+IF\s+EXISTS\s+holes_json/i);
  assert.match(rollbackSql, /DROP\s+COLUMN\s+IF\s+EXISTS\s+par/i);
  assert.match(rollbackSql, /DROP\s+COLUMN\s+IF\s+EXISTS\s+total_distance_yds/i);
  assert.match(rollbackSql, /DROP\s+COLUMN\s+IF\s+EXISTS\s+round_format/i);
});
