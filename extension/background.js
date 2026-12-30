// Manifest V3 Service Worker for Golf Coach — TrackMan Sync.
// Ephemeral by design: zero global mutable state; all state persists in chrome.storage.

import {
  DEFAULT_PUBLIC_CONFIG_URL,
  DEFAULT_SUPABASE_URL,
  GRAPHQL_URL,
  PRACTICE_TYPENAMES,
  Q_COURSE_ROUNDS_FULL,
  Q_GET_PRACTICE_SESSION,
  Q_LIST_ACTIVITIES,
  Q_PROFILE_AND_HCP,
  normalizeActivitiesToBatchPractice,
  normalizeScorecardsToBatchRounds,
  refreshSupabaseSessionIfNeeded,
  validateSupabaseConfig,
} from "./lib/trackman_sync.js";

async function loadEffectiveSupabaseConfig() {
  const stored = await chrome.storage.local.get(["supabaseUrl", "supabaseAnonKey"]);
  if (stored.supabaseUrl && stored.supabaseAnonKey) {
    return validateSupabaseConfig(stored.supabaseUrl, stored.supabaseAnonKey);
  }

  // Fetch public client config published by GitHub Pages (zero keys hardcoded in git)
  const res = await fetch(DEFAULT_PUBLIC_CONFIG_URL, {
    method: "GET",
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(
      `Could not load public Golf Coach config (HTTP ${res.status}). Set Custom Supabase URL & Anon Key in Settings.`,
    );
  }
  const data = await res.json();
  const cfg = validateSupabaseConfig(
    stored.supabaseUrl || data.supabase_url || DEFAULT_SUPABASE_URL,
    stored.supabaseAnonKey || data.supabase_anon_key || "",
  );
  await chrome.storage.local.set({
    supabaseUrl: cfg.supabaseUrl,
    supabaseAnonKey: cfg.supabaseAnonKey,
  });
  return cfg;
}

async function handleSignIn(msg) {
  const email = String(msg.email ?? "").trim();
  const password = String(msg.password ?? "");
  if (!email || !password) {
    throw new Error("Email and password are required.");
  }

  if (msg.supabaseUrl && msg.supabaseAnonKey) {
    const customCfg = validateSupabaseConfig(msg.supabaseUrl, msg.supabaseAnonKey);
    await chrome.storage.local.set({
      supabaseUrl: customCfg.supabaseUrl,
      supabaseAnonKey: customCfg.supabaseAnonKey,
    });
  }

  const cfg = await loadEffectiveSupabaseConfig();
  const res = await fetch(`${cfg.supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: cfg.supabaseAnonKey,
    },
    body: JSON.stringify({ email, password }),
    redirect: "error",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || body.msg || `Sign-in failed (HTTP ${res.status})`);
  }

  const session = {
    access_token: body.access_token,
    refresh_token: body.refresh_token || "",
    expires_at: body.expires_at || Math.floor(Date.now() / 1000) + Number(body.expires_in || 3600),
    email: body.user?.email || email,
    user_id: body.user?.id || "",
  };
  await chrome.storage.local.set({ session });
  return { ok: true, email: session.email };
}

async function handleSignOut() {
  await chrome.storage.local.remove(["session", "lastSyncAt", "lastSyncSummary"]);
  await chrome.action.setBadgeText({ text: "" });
  return { ok: true };
}

// Executed purely inside the user's already-authenticated portal.trackmangolf.com tab.
// NEVER returns or exposes the TrackMan access token outside the page.
async function fetchTrackManDataInPage(queries) {
  const nowSec = Math.floor(Date.now() / 1000);
  let token = null;

  for (const store of [window.localStorage, window.sessionStorage]) {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i) || "";
        const raw = store.getItem(key) || "";
        if (!raw.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(raw);
          if (
            parsed &&
            typeof parsed.access_token === "string" &&
            parsed.access_token.split(".").length === 3
          ) {
            const exp = Number(parsed.expires_at);
            const valid = !Number.isFinite(exp) || exp > nowSec + 30;
            if (/oidc\.user|trackman/i.test(key) && valid) {
              token = parsed.access_token;
              break;
            }
            if (valid && !token) token = parsed.access_token;
          }
        } catch {
          // Skip non-JSON storage item
        }
      }
    } catch {
      // Ignore storage access failure
    }
    if (token) break;
  }

  if (!token) {
    return {
      ok: false,
      needsLogin: true,
      error: "Please sign in to portal.trackmangolf.com in Chrome, then click Sync again.",
    };
  }

  async function gql(query, variables = {}) {
    const res = await fetch(queries.graphqlUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error("TRACKMAN_AUTH_EXPIRED");
    }
    if (!res.ok) {
      throw new Error(`TrackMan GraphQL returned HTTP ${res.status}`);
    }
    return await res.json();
  }

  try {
    const [hcpRes, roundsRes] = await Promise.all([
      gql(queries.qProfileAndHcp, {}),
      gql(queries.qCourseRoundsFull, { skip: 0, take: queries.roundsTake }),
    ]);

    const cutoffIso = new Date(Date.now() - queries.practiceDays * 24 * 3600 * 1000).toISOString();
    const actListRes = await gql(queries.qListActivities, {
      skip: 0,
      take: 25,
      timeFrom: cutoffIso,
    });
    const actItems = actListRes?.data?.me?.activities?.items || [];
    const practiceIds = actItems
      .filter((item) => item && queries.practiceTypenames.includes(item.__typename) && item.id)
      .slice(0, queries.maxPracticeSessions)
      .map((item) => item.id);

    const practiceNodes = [];
    for (const id of practiceIds) {
      try {
        const nodeRes = await gql(queries.qGetPracticeSession, { id });
        if (nodeRes?.data?.node) practiceNodes.push(nodeRes.data.node);
      } catch {
        // Non-fatal: continue syncing remaining practice sessions
      }
    }

    return {
      ok: true,
      currentHcp: hcpRes?.data?.me?.hcp?.currentHcp ?? null,
      scorecards: roundsRes?.data?.me?.scorecards ?? [],
      practiceNodes,
    };
  } catch (err) {
    if (err instanceof Error && err.message === "TRACKMAN_AUTH_EXPIRED") {
      return {
        ok: false,
        needsLogin: true,
        error: "Your TrackMan Portal session expired. Please refresh or sign into portal.trackmangolf.com and click Sync again.",
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : "TrackMan GraphQL sync failed",
    };
  }
}

async function findOrOpenTrackManTab() {
  const existingTabs = await chrome.tabs.query({ url: "https://portal.trackmangolf.com/*" });
  if (existingTabs.length > 0 && existingTabs[0].id !== undefined) {
    return { tab: existingTabs[0], openedFresh: false };
  }
  const tab = await chrome.tabs.create({
    url: "https://portal.trackmangolf.com/player/activities",
    active: true,
  });
  return { tab, openedFresh: true };
}

async function handleSyncTrackMan() {
  const { syncState = "idle" } = await chrome.storage.session.get("syncState");
  if (syncState === "syncing") {
    return { ok: false, error: "A TrackMan sync is already in progress." };
  }

  await chrome.storage.session.set({ syncState: "syncing" });
  await chrome.action.setBadgeText({ text: "..." });
  await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });

  try {
    const cfg = await loadEffectiveSupabaseConfig();
    const { session: storedSession } = await chrome.storage.local.get("session");
    const { session, refreshed } = await refreshSupabaseSessionIfNeeded(storedSession, cfg);
    if (refreshed) {
      await chrome.storage.local.set({ session });
    }

    const { tab, openedFresh } = await findOrOpenTrackManTab();
    if (openedFresh || !tab?.id) {
      await chrome.action.setBadgeText({ text: "" });
      return {
        ok: false,
        needsLogin: true,
        error: "Opened TrackMan Portal in Chrome. Make sure you're signed in, then click Sync once more.",
      };
    }

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: fetchTrackManDataInPage,
      args: [
        {
          graphqlUrl: GRAPHQL_URL,
          qProfileAndHcp: Q_PROFILE_AND_HCP,
          qCourseRoundsFull: Q_COURSE_ROUNDS_FULL,
          qListActivities: Q_LIST_ACTIVITIES,
          qGetPracticeSession: Q_GET_PRACTICE_SESSION,
          practiceTypenames: [...PRACTICE_TYPENAMES],
          roundsTake: 15,
          practiceDays: 45,
          maxPracticeSessions: 12,
        },
      ],
    });

    const pageResult = execResults?.[0]?.result;
    if (!pageResult || !pageResult.ok) {
      throw new Error(pageResult?.error || "Could not read TrackMan session from portal tab.");
    }

    const rounds = normalizeScorecardsToBatchRounds(pageResult.scorecards);
    const practiceSessions = normalizeActivitiesToBatchPractice(pageResult.practiceNodes);

    const summary = {
      rounds_saved: 0,
      rounds_upgraded: 0,
      round_shots_saved: 0,
      rounds_skipped: 0,
      practice_saved: 0,
      practice_shots_saved: 0,
      practice_skipped: 0,
      handicap_updated: null,
    };

    const batchUrl = `${cfg.supabaseUrl}/functions/v1/batch-import`;
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${session.access_token}`,
      apikey: cfg.supabaseAnonKey,
    };

    if (rounds.length > 0) {
      const rRes = await fetch(batchUrl, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ import_type: "trackman_rounds", rounds }),
        redirect: "error",
      });
      const rData = await rRes.json().catch(() => ({}));
      if (!rRes.ok || !rData.ok) {
        throw new Error(rData.message || `Round sync failed (HTTP ${rRes.status})`);
      }
      summary.rounds_saved = Number(rData.rounds_saved || 0);
      summary.rounds_upgraded = Number(rData.rounds_upgraded || 0);
      summary.round_shots_saved = Number(rData.shots_saved || 0);
      summary.rounds_skipped = Number(rData.skipped_duplicates || 0);
    }

    if (practiceSessions.length > 0) {
      const pRes = await fetch(batchUrl, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ import_type: "trackman_practice", sessions: practiceSessions }),
        redirect: "error",
      });
      const pData = await pRes.json().catch(() => ({}));
      if (!pRes.ok || !pData.ok) {
        throw new Error(pData.message || `Practice sync failed (HTTP ${pRes.status})`);
      }
      summary.practice_saved = Number(pData.sessions_saved || 0);
      summary.practice_shots_saved = Number(pData.shots_saved || 0);
      summary.practice_skipped = Number(pData.skipped_duplicates || 0);
    }

    if (typeof pageResult.currentHcp === "number" && Number.isFinite(pageResult.currentHcp)) {
      const hcpVal = Math.round(pageResult.currentHcp * 10) / 10;
      const hcpRes = await fetch(
        `${cfg.supabaseUrl}/rest/v1/golfer_profiles?user_id=eq.${encodeURIComponent(session.user_id)}`,
        {
          method: "PATCH",
          headers: { ...authHeaders, prefer: "return=minimal" },
          body: JSON.stringify({ handicap_index: hcpVal, updated_at: new Date().toISOString() }),
          redirect: "error",
        },
      );
      if (hcpRes.ok) {
        summary.handicap_updated = hcpVal;
      }
    }

    const lastSyncAt = new Date().toISOString();
    await chrome.storage.local.set({ lastSyncAt, lastSyncSummary: summary });
    await chrome.action.setBadgeText({ text: "OK" });
    await chrome.action.setBadgeBackgroundColor({ color: "#15803d" });

    return { ok: true, lastSyncAt, summary };
  } catch (err) {
    await chrome.action.setBadgeText({ text: "ERR" });
    await chrome.action.setBadgeBackgroundColor({ color: "#b91c1c" });
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Sync failed",
    };
  } finally {
    await chrome.storage.session.set({ syncState: "idle" });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === "SIGN_IN") {
        sendResponse(await handleSignIn(message));
      } else if (message?.type === "SIGN_OUT") {
        sendResponse(await handleSignOut());
      } else if (message?.type === "SYNC_TRACKMAN") {
        sendResponse(await handleSyncTrackMan());
      } else if (message?.type === "GET_STATE") {
        const state = await chrome.storage.local.get([
          "session",
          "lastSyncAt",
          "lastSyncSummary",
          "supabaseUrl",
          "supabaseAnonKey",
        ]);
        sendResponse({
          ok: true,
          signedIn: Boolean(state.session?.access_token),
          email: state.session?.email || "",
          lastSyncAt: state.lastSyncAt || null,
          lastSyncSummary: state.lastSyncSummary || null,
          supabaseUrl: state.supabaseUrl || DEFAULT_SUPABASE_URL,
          hasCustomAnonKey: Boolean(state.supabaseAnonKey),
        });
      } else {
        sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : "Unexpected extension error",
      });
    }
  })();
  return true;
});
