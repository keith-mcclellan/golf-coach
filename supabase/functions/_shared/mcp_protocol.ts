// Pure Web Standard HTTP protocol handlers for:
//   1. /functions/v1/mcp (StreamableHTTP JSON-RPC 2.0 + RFC 9728 OAuth 2.1 metadata)
//   2. /functions/v1/keepalive (constant-time secret auth + SELECT 1 RPC)
//   3. /functions/v1/batch-import (ES256 JWT + bounded TrackMan/YouTube schema upserts)
// Runs identically in Node 26 (node --test) and Deno (Supabase Edge Functions).

import {
  AuthError,
  PayloadTooLargeError,
  readJsonWithByteLimit,
  sanitizeExternalText,
  timingSafeEqualStrings,
  UUID_REGEX,
  validateYouTubeVideoId,
  verifySupabaseJwt,
  type JwksCacheEntry,
} from "./security.ts";
import {
  pingSupabaseKeepalive,
  SupabaseHttpError,
  UserSupabaseClient,
} from "./supabase_client.ts";
import { executeMcpTool, MCP_TOOLS, ToolExecutionError } from "./mcp_tools.ts";
import { classifyMatLieFromImperial, parseValidIsoTimestamp } from "./trackman_adapter.ts";

export const MAX_MCP_BODY_BYTES = 512 * 1024; // 512 KB
export const MAX_BATCH_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_BATCH_ROUNDS = 50;
const MAX_SHOTS_PER_ROUND = 200;
const MAX_SHOTS_PER_PRACTICE_SESSION = 250;
const MAX_YOUTUBE_CHUNKS = 500;

const ALLOWED_MEASUREMENT_KEYS = new Set([
  "carry_yds",
  "total_yds",
  "club_speed_mph",
  "ball_speed_mph",
  "smash_factor",
  "spin_rate_rpm",
  "launch_angle_deg",
  "land_angle_deg",
  "attack_angle_deg",
  "club_path_deg",
  "face_angle_deg",
  "face_to_path_deg",
  "carry_side_yds",
  "total_side_yds",
  "curve_yds",
  "max_height_ft",
  "impact_offset_mm",
  "impact_height_mm",
  "low_point_distance_in",
  "strokes_gained",
]);

export interface EdgeHandlerConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  webAppBaseUrl: string;
  allowedOAuthClientIds?: string[];
  allowedUserEmails?: string[];
  keepaliveSecret?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  jwksCache?: Map<string, JwksCacheEntry>;
}

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, HEAD, OPTIONS",
  "access-control-allow-headers":
    "authorization, apikey, content-type, mcp-session-id, mcp-protocol-version, x-keepalive-secret",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
};

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function getResourceMetadataUrl(supabaseUrl: string): string {
  const base = supabaseUrl.replace(/\/+$/, "");
  return `${base}/functions/v1/mcp/oauth-protected-resource`;
}

function unauthorizedMcpResponse(
  supabaseUrl: string,
  detail: string,
  method = "POST",
): Response {
  const metadataUrl = getResourceMetadataUrl(supabaseUrl);
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "www-authenticate": `Bearer resource_metadata="${metadataUrl}"`,
  };
  if (method === "HEAD") {
    return new Response(null, { status: 401, headers });
  }
  return new Response(
    JSON.stringify({ error: "unauthorized", error_description: detail }),
    { status: 401, headers },
  );
}

function sanitizeClientErrorMessage(err: unknown): string {
  if (err instanceof ToolExecutionError) {
    return err.message;
  }
  if (err instanceof PayloadTooLargeError) {
    return err.message;
  }
  if (err instanceof SupabaseHttpError) {
    // Never echo raw Postgres schema/table/constraint diagnostics back to external MCP clients
    if (err.status === 401 || err.status === 403) {
      return "Database access denied by Row-Level Security policy";
    }
    if (err.status === 400 || err.status === 409 || err.status === 422) {
      return "Database rejected request due to validation or constraint violation";
    }
    return `Database service unavailable (HTTP ${err.status})`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "Tool execution failed";
}

function sanitizeMeasurementJson(raw: unknown): Record<string, number | string | boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Record<string, number | string | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_MEASUREMENT_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      cleaned[key] = value;
    } else if (typeof value === "boolean") {
      cleaned[key] = value;
    } else if (typeof value === "string") {
      cleaned[key] = sanitizeExternalText(value, 64);
    }
  }
  return cleaned;
}

function parseValidTimestampOrFallback(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "string" && raw.trim() !== "") {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallbackIso;
}

// =============================================================================
// 1. MCP StreamableHTTP + RFC 9728 OAuth 2.1 Protected Resource Handler
// =============================================================================

export async function handleMcpRequest(
  req: Request,
  config: EdgeHandlerConfig,
): Promise<Response> {
  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const base = config.supabaseUrl.replace(/\/+$/, "");

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // RFC 9728 Protected Resource Metadata discovery endpoint
  // Matches both official Supabase Edge path (/oauth-protected-resource) and /.well-known/oauth-protected-resource
  if (
    (method === "GET" || method === "HEAD") &&
    normalizedPath.endsWith("/oauth-protected-resource")
  ) {
    const metadata = {
      resource: `${base}/functions/v1/mcp`,
      authorization_servers: [`${base}/auth/v1`],
      bearer_methods_supported: ["header"],
      scopes_supported: ["openid", "email", "profile"],
    };
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
      });
    }
    return jsonResponse(metadata);
  }

  // Run OAuth Bearer challenge BEFORE method-not-allowed so HEAD/GET/POST discovery probes
  // all receive 401 + WWW-Authenticate: Bearer resource_metadata="..." (matching @supabase/server)
  const token = extractBearerToken(req);
  if (!token) {
    return unauthorizedMcpResponse(config.supabaseUrl, "Missing Bearer access token", method);
  }

  const now = config.now ?? Date.now;
  let user;
  try {
    user = await verifySupabaseJwt(token, {
      jwksUrl: `${base}/auth/v1/.well-known/jwks.json`,
      expectedIssuer: `${base}/auth/v1`,
      allowedOAuthClientIds: config.allowedOAuthClientIds,
      allowedUserEmails: config.allowedUserEmails,
      fetchImpl: config.fetchImpl,
      nowMs: now(),
      jwksCache: config.jwksCache,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      if (err.status === 403) {
        return jsonResponse({ error: err.code, error_description: err.message }, 403);
      }
      return unauthorizedMcpResponse(config.supabaseUrl, err.message, method);
    }
    return unauthorizedMcpResponse(config.supabaseUrl, "Token verification failed", method);
  }

  if (method === "GET") {
    return jsonResponse(
      { error: "method_not_allowed", error_description: "Use POST for MCP JSON-RPC requests" },
      405,
      { allow: "POST, OPTIONS" },
    );
  }

  if (method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST, OPTIONS" });
  }

  let rpcReq: Record<string, unknown>;
  try {
    const parsed = await readJsonWithByteLimit(req, MAX_MCP_BODY_BYTES);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Body must be a JSON-RPC object");
    }
    rpcReq = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32000, message: err.message } },
        413,
      );
    }
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400,
    );
  }

  const id = rpcReq.id ?? null;
  const rpcMethod = typeof rpcReq.method === "string" ? rpcReq.method : "";
  const params = (rpcReq.params && typeof rpcReq.params === "object"
    ? rpcReq.params
    : {}) as Record<string, unknown>;

  if (rpcMethod === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (rpcMethod === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "holistic-golf-coach-mcp",
          version: "5.0.0",
        },
      },
    });
  }

  if (rpcMethod === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} });
  }

  if (rpcMethod === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    });
  }

  if (rpcMethod === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    const db = new UserSupabaseClient({
      supabaseUrl: config.supabaseUrl,
      supabaseAnonKey: config.supabaseAnonKey,
      userJwt: user.rawToken,
      userId: user.sub,
      fetchImpl: config.fetchImpl,
    });

    try {
      const output = await executeMcpTool(toolName, toolArgs, {
        user,
        db,
        webAppBaseUrl: config.webAppBaseUrl,
        fetchImpl: config.fetchImpl ?? fetch,
        now,
      });
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output) }],
          structuredContent: output,
          isError: false,
        },
      });
    } catch (err) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: sanitizeClientErrorMessage(err) }],
          isError: true,
        },
      });
    }
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${rpcMethod}` },
  });
}

// =============================================================================
// 2. Keepalive Handler (Prevents Supabase Free 7-day auto-pause)
// =============================================================================

export async function handleKeepaliveRequest(
  req: Request,
  config: EdgeHandlerConfig,
): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (method !== "POST" && method !== "GET") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }

  const expected = config.keepaliveSecret ?? "";
  const provided = req.headers.get("x-keepalive-secret") ?? "";
  if (!expected || !provided || !timingSafeEqualStrings(provided, expected)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }

  const alive = await pingSupabaseKeepalive(
    config.supabaseUrl,
    config.supabaseAnonKey,
    config.fetchImpl ?? fetch,
  );
  if (!alive) {
    return jsonResponse({ ok: false, db: "unreachable" }, 503);
  }
  return jsonResponse({ ok: true, db: "alive" }, 200);
}

// =============================================================================
// 3. Batch-Import Handler (Local Python CLIs -> User-JWT RLS Upserts)
// =============================================================================

export async function handleBatchImportRequest(
  req: Request,
  config: EdgeHandlerConfig,
): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }

  const token = extractBearerToken(req);
  if (!token) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }

  const base = config.supabaseUrl.replace(/\/+$/, "");
  const now = config.now ?? Date.now;
  let user;
  try {
    user = await verifySupabaseJwt(token, {
      jwksUrl: `${base}/auth/v1/.well-known/jwks.json`,
      expectedIssuer: `${base}/auth/v1`,
      allowedOAuthClientIds: config.allowedOAuthClientIds,
      allowedUserEmails: config.allowedUserEmails,
      fetchImpl: config.fetchImpl,
      nowMs: now(),
      jwksCache: config.jwksCache,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return jsonResponse({ ok: false, error: err.code, message: err.message }, err.status);
    }
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await readJsonWithByteLimit(req, MAX_BATCH_BODY_BYTES);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid JSON body");
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ ok: false, error: "payload_too_large", message: err.message }, 413);
    }
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  const db = new UserSupabaseClient({
    supabaseUrl: config.supabaseUrl,
    supabaseAnonKey: config.supabaseAnonKey,
    userJwt: user.rawToken,
    userId: user.sub,
    fetchImpl: config.fetchImpl,
  });

  const importType = String(body.import_type ?? "");

  try {
    if (importType === "youtube_chunks") {
      const channelHandle = sanitizeExternalText(String(body.channel_handle ?? ""), 64);
      const coachName = sanitizeExternalText(String(body.coach_name ?? ""), 80);
      const chunks = body.chunks;
      if (
        !channelHandle ||
        !coachName ||
        !Array.isArray(chunks) ||
        chunks.length === 0 ||
        chunks.length > MAX_YOUTUBE_CHUNKS
      ) {
        return jsonResponse(
          {
            ok: false,
            error: "invalid_schema",
            message: `youtube_chunks requires channel_handle, coach_name, and 1..${MAX_YOUTUBE_CHUNKS} chunks`,
          },
          400,
        );
      }

      const sanitizedRows: Array<Record<string, unknown>> = [];
      for (const raw of chunks) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return jsonResponse({ ok: false, error: "invalid_chunk" }, 400);
        }
        const chunk = raw as Record<string, unknown>;
        let videoId: string;
        try {
          videoId = validateYouTubeVideoId(String(chunk.video_id ?? ""));
        } catch (err) {
          return jsonResponse(
            {
              ok: false,
              error: "invalid_video_id",
              message: err instanceof Error ? err.message : "Invalid video_id",
            },
            400,
          );
        }
        const startSec = Number(chunk.start_sec);
        const endSec = Number(chunk.end_sec);
        if (
          !Number.isFinite(startSec) ||
          startSec < 0 ||
          !Number.isFinite(endSec) ||
          endSec < startSec
        ) {
          return jsonResponse({ ok: false, error: "invalid_timestamps" }, 400);
        }
        const videoTitle = sanitizeExternalText(String(chunk.video_title ?? ""), 200);
        const chunkText = sanitizeExternalText(String(chunk.chunk_text ?? ""), 4000);
        if (!chunkText) {
          return jsonResponse({ ok: false, error: "empty_chunk_text" }, 400);
        }
        sanitizedRows.push({
          user_id: user.sub,
          channel_handle: channelHandle,
          coach_name: coachName,
          record_type: "transcript_chunk",
          video_id: videoId,
          video_title: videoTitle,
          start_sec: Math.floor(startSec),
          end_sec: Math.floor(endSec),
          chunk_text: chunkText,
        });
      }

      const upserted = await db.insert("coach_knowledge", sanitizedRows, {
        upsert: true,
        onConflict: "user_id,channel_handle,record_type,video_id,start_sec",
      });
      return jsonResponse({ ok: true, import_type: importType, upserted_count: upserted.length });
    }

    if (importType === "trackman_practice") {
      const sessions = body.sessions;
      if (!Array.isArray(sessions) || sessions.length === 0 || sessions.length > MAX_BATCH_ROUNDS) {
        return jsonResponse(
          {
            ok: false,
            error: "invalid_schema",
            message: `trackman_practice requires 1..${MAX_BATCH_ROUNDS} sessions`,
          },
          400,
        );
      }

      const allowedMatRisks = new Set(["clean_turf", "mat_forgiven_heavy", "turf_fat_risk"]);
      const allowedExcludeReasons = new Set([
        "guest_shot",
        "sensor_misread",
        "speed_training",
        "warm_up",
      ]);

      const cleanPos = (v: unknown, decimals = 2): number | null => {
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
        const factor = decimals === 3 ? 1000 : 100;
        return Math.round(v * factor) / factor;
      };
      const cleanSigned = (v: unknown): number | null => {
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
        return Math.round(v * 100) / 100;
      };

      let sessionsSaved = 0;
      let shotsSaved = 0;
      let skippedDuplicates = 0;
      const seenReportUuids = new Set<string>();
      const nowIso = new Date(now()).toISOString();

      for (const rawSession of sessions) {
        if (!rawSession || typeof rawSession !== "object" || Array.isArray(rawSession)) {
          return jsonResponse({ ok: false, error: "invalid_session" }, 400);
        }
        const sess = rawSession as Record<string, unknown>;
        if (Array.isArray(sess.shots) && sess.shots.length > MAX_SHOTS_PER_PRACTICE_SESSION) {
          return jsonResponse(
            {
              ok: false,
              error: "too_many_shots",
              message: `Each practice session may contain at most ${MAX_SHOTS_PER_PRACTICE_SESSION} shots`,
            },
            400,
          );
        }

        let reportUuid: string | null = null;
        if (typeof sess.report_uuid === "string" && sess.report_uuid.trim() !== "") {
          const trimmedUuid = sess.report_uuid.trim().toLowerCase();
          if (!UUID_REGEX.test(trimmedUuid)) {
            return jsonResponse({ ok: false, error: "invalid_report_uuid" }, 400);
          }
          reportUuid = trimmedUuid;
          if (seenReportUuids.has(reportUuid)) {
            skippedDuplicates += 1;
            continue;
          }
          const existing = await db.select("sessions", {
            select: "id,report_uuid",
            report_uuid: `eq.${reportUuid}`,
            limit: "1",
          });
          seenReportUuids.add(reportUuid);
          if (existing.length > 0) {
            skippedDuplicates += 1;
            continue;
          }
        }

        const envContext = sess.env_context === "outdoor_grass" ? "outdoor_grass" : "indoor_mat";
        const practiceStage =
          sess.practice_stage === "differential" || sess.practice_stage === "random_transfer"
            ? sess.practice_stage
            : "blocked";

        const insertedSession = await db.insert("sessions", {
          user_id: user.sub,
          source_type: "batch_import",
          report_uuid: reportUuid,
          env_context: envContext,
          sensor_model: sanitizeExternalText(String(sess.sensor_model ?? "trackman_io"), 48) ||
            "trackman_io",
          facility_key: typeof sess.facility_key === "string" && sess.facility_key.trim() !== ""
            ? sanitizeExternalText(sess.facility_key, 80) || null
            : null,
          bay_key: typeof sess.bay_key === "string" && sess.bay_key.trim() !== ""
            ? sanitizeExternalText(sess.bay_key, 80) || null
            : null,
          session_mode: sanitizeExternalText(String(sess.session_mode ?? "practice"), 48) ||
            "practice",
          practice_stage: practiceStage,
          subjective_notes: sanitizeExternalText(String(sess.subjective_notes ?? ""), 500),
          started_at: parseValidTimestampOrFallback(sess.started_at, nowIso),
        });
        sessionsSaved += 1;

        const sessionId = String(insertedSession[0]?.id ?? "");
        if (Array.isArray(sess.shots) && sess.shots.length > 0 && sessionId) {
          const shotRows: Array<Record<string, unknown>> = [];
          for (const rawShot of sess.shots) {
            if (!rawShot || typeof rawShot !== "object" || Array.isArray(rawShot)) {
              return jsonResponse({ ok: false, error: "invalid_practice_shot" }, 400);
            }
            const s = rawShot as Record<string, unknown>;
            const m = s.measurement_json &&
                typeof s.measurement_json === "object" &&
                !Array.isArray(s.measurement_json)
              ? (s.measurement_json as Record<string, unknown>)
              : {};

            const rawClubName = s.club_name ?? s.club ?? m.club_name ?? m.club ?? "Unknown";
            const clubName = sanitizeExternalText(String(rawClubName), 48) || "Unknown";

            const lowPointIn = cleanSigned(
              s.low_point_distance_in ??
                s.low_point_in ??
                m.low_point_distance_in ??
                m.low_point_in,
            );
            const rawMatRiskVal = s.mat_fat_risk ?? m.mat_fat_risk;
            const rawMatRisk = typeof rawMatRiskVal === "string" ? rawMatRiskVal.trim() : "";
            const matFatRisk = allowedMatRisks.has(rawMatRisk)
              ? rawMatRisk
              : classifyMatLieFromImperial(clubName, lowPointIn);
            const rawExclude = typeof s.exclude_reason === "string" ? s.exclude_reason.trim() : "";
            const excludeReason = allowedExcludeReasons.has(rawExclude) ? rawExclude : null;

            let carrySideYds = cleanSigned(s.carry_side_yds ?? m.carry_side_yds);
            if (carrySideYds === null) {
              const carrySideFt = cleanSigned(s.carry_side_ft ?? m.carry_side_ft);
              if (carrySideFt !== null) {
                carrySideYds = Math.round((carrySideFt / 3) * 100) / 100;
              }
            }

            const rawTempo = s.tempo_3_to_1 ?? s.tempo ?? m.tempo_3_to_1 ?? m.tempo;
            const rawExtId = s.external_shot_id ?? s.id;

            shotRows.push({
              user_id: user.sub,
              session_id: sessionId,
              external_shot_id: typeof rawExtId === "string" && rawExtId.trim() !== ""
                ? sanitizeExternalText(rawExtId, 80)
                : null,
              shot_time: parseValidIsoTimestamp(s.shot_time ?? s.time ?? m.shot_time),
              club_name: clubName,
              carry_yds: cleanPos(s.carry_yds ?? m.carry_yds, 2),
              total_yds: cleanPos(s.total_yds ?? m.total_yds, 2),
              club_speed_mph: cleanPos(s.club_speed_mph ?? m.club_speed_mph, 2),
              ball_speed_mph: cleanPos(s.ball_speed_mph ?? m.ball_speed_mph, 2),
              smash_factor: cleanPos(s.smash_factor ?? m.smash_factor, 3),
              spin_rate_rpm: cleanPos(s.spin_rate_rpm ?? m.spin_rate_rpm, 2),
              launch_angle_deg: cleanSigned(s.launch_angle_deg ?? m.launch_angle_deg),
              attack_angle_deg: cleanSigned(s.attack_angle_deg ?? m.attack_angle_deg),
              club_path_deg: cleanSigned(s.club_path_deg ?? m.club_path_deg),
              face_angle_deg: cleanSigned(s.face_angle_deg ?? m.face_angle_deg),
              face_to_path_deg: cleanSigned(s.face_to_path_deg ?? m.face_to_path_deg),
              land_angle_deg: cleanPos(
                s.land_angle_deg ?? s.landing_angle_deg ?? m.land_angle_deg ?? m.landing_angle_deg,
                2,
              ),
              carry_side_yds: carrySideYds,
              impact_offset_mm: cleanSigned(s.impact_offset_mm ?? m.impact_offset_mm),
              impact_height_mm: cleanSigned(s.impact_height_mm ?? m.impact_height_mm),
              low_point_distance_in: lowPointIn,
              mat_fat_risk: matFatRisk,
              tempo_3_to_1: cleanPos(rawTempo, 2),
              reduced_accuracy: s.reduced_accuracy === true || m.reduced_accuracy === true,
              drill_tag: typeof s.drill_tag === "string" && s.drill_tag.trim() !== ""
                ? sanitizeExternalText(s.drill_tag, 120)
                : null,
              exclude_reason: excludeReason,
              pose_and_visual_json: {},
            });
          }
          const insertedShots = await db.insert("shots", shotRows);
          shotsSaved += insertedShots.length;
        }
      }

      return jsonResponse({
        ok: true,
        import_type: importType,
        sessions_saved: sessionsSaved,
        shots_saved: shotsSaved,
        skipped_duplicates: skippedDuplicates,
      });
    }

    if (importType === "trackman_rounds") {
      const rounds = body.rounds;
      if (!Array.isArray(rounds) || rounds.length === 0 || rounds.length > MAX_BATCH_ROUNDS) {
        return jsonResponse(
          {
            ok: false,
            error: "invalid_schema",
            message: `trackman_rounds requires 1..${MAX_BATCH_ROUNDS} rounds`,
          },
          400,
        );
      }

      let roundsSaved = 0;
      let shotsSaved = 0;
      let skippedDuplicates = 0;
      const seenExternalRoundIds = new Set<string>();
      const nowIso = new Date(now()).toISOString();

      for (const rawRound of rounds) {
        if (!rawRound || typeof rawRound !== "object" || Array.isArray(rawRound)) {
          return jsonResponse({ ok: false, error: "invalid_round" }, 400);
        }
        const round = rawRound as Record<string, unknown>;
        const courseName = sanitizeExternalText(String(round.course_name ?? ""), 120);
        if (!courseName) {
          return jsonResponse({ ok: false, error: "missing_course_name" }, 400);
        }
        if (Array.isArray(round.shots) && round.shots.length > MAX_SHOTS_PER_ROUND) {
          return jsonResponse(
            {
              ok: false,
              error: "too_many_shots",
              message: `Each round may contain at most ${MAX_SHOTS_PER_ROUND} shots`,
            },
            400,
          );
        }

        const externalRoundId =
          typeof round.external_round_id === "string" && round.external_round_id.trim() !== ""
            ? sanitizeExternalText(round.external_round_id, 80) || null
            : null;

        if (externalRoundId) {
          if (seenExternalRoundIds.has(externalRoundId)) {
            skippedDuplicates += 1;
            continue;
          }
          const existingRounds = await db.select("virtual_rounds", {
            select: "id,external_round_id",
            external_round_id: `eq.${externalRoundId}`,
            limit: "1",
          });
          seenExternalRoundIds.add(externalRoundId);
          if (existingRounds.length > 0) {
            skippedDuplicates += 1;
            continue;
          }
        }

        const envContext = round.env_context === "outdoor_grass" ? "outdoor_grass" : "indoor_mat";
        const grossScore = typeof round.gross_score === "number" && Number.isInteger(round.gross_score)
          ? round.gross_score
          : null;

        const insertedRound = await db.insert("virtual_rounds", {
          user_id: user.sub,
          external_round_id: externalRoundId,
          course_name: courseName,
          tee_name: sanitizeExternalText(String(round.tee_name ?? ""), 48),
          env_context: envContext,
          gross_score: grossScore,
          played_at: parseValidTimestampOrFallback(round.played_at, nowIso),
        });
        roundsSaved += 1;

        const roundId = String(insertedRound[0]?.id ?? "");
        if (Array.isArray(round.shots) && round.shots.length > 0 && roundId) {
          const shotRows: Array<Record<string, unknown>> = [];
          for (const rawShot of round.shots) {
            if (!rawShot || typeof rawShot !== "object" || Array.isArray(rawShot)) {
              return jsonResponse({ ok: false, error: "invalid_round_shot" }, 400);
            }
            const s = rawShot as Record<string, unknown>;
            const holeNo = Number(s.hole_no);
            const shotNo = Number(s.shot_no);
            if (
              !Number.isInteger(holeNo) ||
              holeNo < 1 ||
              holeNo > 18 ||
              !Number.isInteger(shotNo) ||
              shotNo < 1
            ) {
              return jsonResponse({ ok: false, error: "invalid_hole_or_shot_no" }, 400);
            }
            const cleanDist = (v: unknown) =>
              typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

            shotRows.push({
              user_id: user.sub,
              round_id: roundId,
              hole_no: holeNo,
              shot_no: shotNo,
              club: sanitizeExternalText(String(s.club ?? "Unknown"), 48) || "Unknown",
              start_dist_yds: cleanDist(s.start_dist_yds),
              end_dist_yds: cleanDist(s.end_dist_yds),
              start_lie: sanitizeExternalText(String(s.start_lie ?? "fairway"), 32) || "fairway",
              end_lie: sanitizeExternalText(String(s.end_lie ?? "fairway"), 32) || "fairway",
              penalty_strokes: typeof s.penalty_strokes === "number" && s.penalty_strokes >= 0
                ? Math.floor(s.penalty_strokes)
                : 0,
              gimme_given: s.gimme_given === true,
              reduced_accuracy: s.reduced_accuracy === true,
              measurement_json: sanitizeMeasurementJson(s.measurement_json),
            });
          }
          const insertedShots = await db.insert("round_shots", shotRows);
          shotsSaved += insertedShots.length;
        }
      }

      return jsonResponse({
        ok: true,
        import_type: importType,
        rounds_saved: roundsSaved,
        shots_saved: shotsSaved,
        skipped_duplicates: skippedDuplicates,
      });
    }

    return jsonResponse({ ok: false, error: "unsupported_import_type" }, 400);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "import_failed", message: sanitizeClientErrorMessage(err) },
      502,
    );
  }
}
