// Public client configuration for Holistic Golf Coach static GitHub Pages app.
// Contains ONLY public Supabase project URL and publishable anon key (populated
// at Pages deploy time via repository variables). Zero privileged keys.

const runtimeOverrides =
  typeof window !== "undefined" &&
  window.__GOLF_COACH_CONFIG__ &&
  typeof window.__GOLF_COACH_CONFIG__ === "object"
    ? window.__GOLF_COACH_CONFIG__
    : {};

export const APP_CONFIG = Object.freeze({
  SUPABASE_URL:
    typeof runtimeOverrides.SUPABASE_URL === "string" && runtimeOverrides.SUPABASE_URL.trim() !== ""
      ? runtimeOverrides.SUPABASE_URL.trim().replace(/\/+$/, "")
      : "https://agqjpytysbszxbidloen.supabase.co",
  SUPABASE_ANON_KEY:
    typeof runtimeOverrides.SUPABASE_ANON_KEY === "string"
      ? runtimeOverrides.SUPABASE_ANON_KEY.trim()
      : "",
});
