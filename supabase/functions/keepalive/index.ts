// Supabase Edge Function entrypoint: /functions/v1/keepalive
// Triggered every 4 days by GitHub Actions with x-keepalive-secret header
// to execute keepalive_ping() (SELECT 1) without using elevated DB credentials.

import {
  CORS_HEADERS,
  handleKeepaliveRequest,
  type EdgeHandlerConfig,
} from "../_shared/mcp_protocol.ts";

function loadConfig(): EdgeHandlerConfig {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const keepaliveSecret = Deno.env.get("KEEPALIVE_SECRET") ?? "";
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Missing required SUPABASE_URL or SUPABASE_ANON_KEY environment variables");
  }
  return {
    supabaseUrl,
    supabaseAnonKey,
    webAppBaseUrl: "",
    keepaliveSecret,
  };
}

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handleKeepaliveRequest(req, loadConfig());
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Internal server error" }), {
      status: 500,
      headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
    });
  }
});
