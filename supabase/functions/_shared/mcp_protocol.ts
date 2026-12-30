// Pure Web Standard HTTP protocol handlers for:
//   1. /functions/v1/mcp (StreamableHTTP JSON-RPC 2.0 + RFC 9728 OAuth 2.1 metadata)
//   2. /functions/v1/keepalive (constant-time secret auth + SELECT 1 RPC)
//   3. /functions/v1/batch-import (ES256 JWT + bounded TrackMan/YouTube schema upserts)
// Runs identically in Node 26 (node --test) and Deno (Supabase Edge Functions).

import {
  AuthError,
  PayloadTooLargeError,
  readJsonWithByteLimit,
  timingSafeEqualStrings,
  verifySupabaseJwt,
  type JwksCacheEntry,
} from "./security.ts";
import {
  pingSupabaseKeepalive,
  SupabaseHttpError,
  UserSupabaseClient,
} from "./supabase_client.ts";
import { executeMcpTool, MCP_TOOLS, ToolExecutionError } from "./mcp_tools.ts";
import {
  BatchIngestValidationError,
  DEFAULT_MAX_BATCH_ROUNDS,
  DEFAULT_MAX_SHOTS_PER_PRACTICE_SESSION,
  DEFAULT_MAX_SHOTS_PER_ROUND,
  DEFAULT_MAX_YOUTUBE_CHUNKS,
  ingestTrackManPracticeBatch,
  ingestTrackManRoundsBatch,
  ingestYouTubeChunksBatch,
} from "./batch_ingest.ts";

export const MAX_MCP_BODY_BYTES = 512 * 1024; // 512 KB
export const MAX_BATCH_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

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
  oauthError?: "invalid_token",
): Response {
  const metadataUrl = getResourceMetadataUrl(supabaseUrl);
  const safeDetail = detail.replace(/["\\\r\n]+/g, " ").trim() || "Authentication required";
  const wwwAuth = oauthError
    ? `Bearer error="${oauthError}", error_description="${safeDetail}", resource_metadata="${metadataUrl}"`
    : `Bearer resource_metadata="${metadataUrl}"`;
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "www-authenticate": wwwAuth,
  };
  if (method === "HEAD") {
    return new Response(null, { status: 401, headers });
  }
  return new Response(
    JSON.stringify({ error: oauthError ?? "unauthorized", error_description: detail }),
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
      scopes_supported: ["openid", "email", "profile", "offline_access"],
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
      minRemainingSec: 30,
      jwksCache: config.jwksCache,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      if (err.status === 403) {
        return jsonResponse({ error: err.code, error_description: err.message }, 403);
      }
      return unauthorizedMcpResponse(config.supabaseUrl, err.message, method, "invalid_token");
    }
    return unauthorizedMcpResponse(
      config.supabaseUrl,
      "Token verification failed",
      method,
      "invalid_token",
    );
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
      if (err instanceof SupabaseHttpError && err.status === 401) {
        return unauthorizedMcpResponse(
          config.supabaseUrl,
          "Access token expired during tool execution",
          method,
          "invalid_token",
        );
      }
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
  const nowIso = new Date(now()).toISOString();

  try {
    if (importType === "youtube_chunks") {
      const result = await ingestYouTubeChunksBatch(
        db,
        user.sub,
        {
          channel_handle: body.channel_handle,
          coach_name: body.coach_name,
          chunks: body.chunks,
        },
        { maxChunks: DEFAULT_MAX_YOUTUBE_CHUNKS },
      );
      return jsonResponse({ ok: true, import_type: importType, ...result });
    }

    if (importType === "trackman_practice") {
      const result = await ingestTrackManPracticeBatch(
        db,
        user.sub,
        body.sessions,
        nowIso,
        {
          maxSessions: DEFAULT_MAX_BATCH_ROUNDS,
          maxShotsPerSession: DEFAULT_MAX_SHOTS_PER_PRACTICE_SESSION,
        },
      );
      return jsonResponse({ ok: true, import_type: importType, ...result });
    }

    if (importType === "trackman_rounds") {
      const result = await ingestTrackManRoundsBatch(
        db,
        user.sub,
        body.rounds,
        nowIso,
        {
          maxRounds: DEFAULT_MAX_BATCH_ROUNDS,
          maxShotsPerRound: DEFAULT_MAX_SHOTS_PER_ROUND,
        },
      );
      return jsonResponse({ ok: true, import_type: importType, ...result });
    }

    return jsonResponse({ ok: false, error: "unsupported_import_type" }, 400);
  } catch (err) {
    if (err instanceof BatchIngestValidationError) {
      return jsonResponse({ ok: false, error: err.code, message: err.message }, err.status);
    }
    return jsonResponse(
      { ok: false, error: "import_failed", message: sanitizeClientErrorMessage(err) },
      502,
    );
  }
}
