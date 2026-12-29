// Supabase Edge Function entrypoint: /functions/v1/batch-import
// Accepts sanitized TrackMan rounds and YouTube transcript chunks from local CLIs,
// strictly authenticated via user ES256 JWT and written under Postgres RLS.

import {
  CORS_HEADERS,
  handleBatchImportRequest,
  type EdgeHandlerConfig,
} from "../_shared/mcp_protocol.ts";

function parseCsvEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadConfig(): EdgeHandlerConfig {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const webAppBaseUrl = Deno.env.get("WEB_APP_BASE_URL") ?? "";
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Missing required SUPABASE_URL or SUPABASE_ANON_KEY environment variables");
  }
  return {
    supabaseUrl,
    supabaseAnonKey,
    webAppBaseUrl,
    allowedOAuthClientIds: parseCsvEnv(Deno.env.get("ALLOWED_OAUTH_CLIENT_IDS")),
    allowedUserEmails: parseCsvEnv(Deno.env.get("ALLOWED_USER_EMAILS")),
  };
}

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handleBatchImportRequest(req, loadConfig());
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Internal server error" }), {
      status: 500,
      headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
    });
  }
});
