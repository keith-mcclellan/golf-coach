// Supabase Edge Function entrypoint: /functions/v1/mcp
// Gateway verify_jwt = false so RFC 9728 401 discovery reaches handler;
// every tool call cryptographically verifies ES256 JWT and runs under user-JWT RLS.

import {
  CORS_HEADERS,
  handleMcpRequest,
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
    return await handleMcpRequest(req, loadConfig());
  } catch {
    return new Response(
      JSON.stringify({ error: "server_error", error_description: "Internal server error" }),
      {
        status: 500,
        headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
      },
    );
  }
});
