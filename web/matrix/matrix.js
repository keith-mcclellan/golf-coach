// Holistic Golf Coach v5.0 — Direct First-Party Web Session Controller for /matrix.
// Strictly builds all dynamic DOM via document.createElement, textContent, and replaceChildren.

import { APP_CONFIG } from "../config.js";

const SESSION_STORAGE_KEY = "hgc_web_session";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETENTION_WINDOW_HOURS = 48;
const RETENTION_WINDOW_MS = RETENTION_WINDOW_HOURS * 60 * 60 * 1000;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function stripControlChars(raw, maxLen) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]);
  const idx = (sorted.length - 1) * p;
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return round2(sorted[lower]);
  return round2(sorted[lower] + (sorted[upper] - sorted[lower]) * (idx - lower));
}

function isDriverOrWood(clubName, clubCategory) {
  if (clubCategory === "driver" || clubCategory === "wood") return true;
  const lower = String(clubName ?? "").toLowerCase();
  return lower.includes("driver") || lower.includes("wood") || /^\d+w\b/.test(lower);
}

export function isFramedWindow(win = typeof window !== "undefined" ? window : undefined) {
  if (!win) return false;
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

export function computeBagGappingRows(shots, clubSpecs, todayGearOffsetYds = 0) {
  const offset = Number.isFinite(Number(todayGearOffsetYds)) ? Number(todayGearOffsetYds) : 0;
  const safeShots = Array.isArray(shots) ? shots : [];
  const safeSpecs = Array.isArray(clubSpecs) ? clubSpecs : [];

  const revisionCutoffByClub = new Map();
  const categoryByClub = new Map();

  for (const spec of safeSpecs) {
    if (!spec || typeof spec !== "object") continue;
    const club = String(spec.club_name ?? "").trim();
    if (!club) continue;
    if (typeof spec.club_category === "string" && spec.club_category.trim()) {
      categoryByClub.set(club, spec.club_category.trim().toLowerCase());
    }
    if (typeof spec.equipment_revision_date === "string" && spec.equipment_revision_date.trim()) {
      const revMs = Date.parse(spec.equipment_revision_date.trim());
      if (Number.isFinite(revMs)) {
        const existing = revisionCutoffByClub.get(club) ?? -Infinity;
        if (revMs > existing) {
          revisionCutoffByClub.set(club, revMs);
        }
      }
    }
  }

  const byClub = new Map();
  for (const shot of safeShots) {
    if (!shot || typeof shot !== "object") continue;
    if (shot.exclude_reason != null && String(shot.exclude_reason).trim() !== "") continue;
    if (shot.reduced_accuracy === true) continue;

    const club = String(shot.club_name ?? "Unknown").trim() || "Unknown";
    const cutoffMs = revisionCutoffByClub.get(club);
    const rawTime = shot.shot_time ?? shot.created_at;
    if (cutoffMs !== undefined && typeof rawTime === "string" && rawTime.trim() !== "") {
      const shotMs = Date.parse(rawTime);
      if (Number.isFinite(shotMs) && shotMs < cutoffMs) continue;
    }

    const list = byClub.get(club) ?? [];
    list.push(shot);
    byClub.set(club, list);
  }

  const rows = [...byClub.entries()]
    .map(([clubName, clubShots]) => {
      const carries = clubShots
        .map((r) => Number(r.carry_yds))
        .filter((v) => Number.isFinite(v) && v > 0)
        .map((v) => round2(v + offset));
      const totals = clubShots
        .map((r) => Number(r.total_yds))
        .filter((v) => Number.isFinite(v) && v > 0)
        .map((v) => round2(v + offset));
      const landAngles = clubShots
        .map((r) => Number(r.land_angle_deg))
        .filter((v) => Number.isFinite(v) && v > 0);
      const smashes = clubShots
        .map((r) => Number(r.smash_factor))
        .filter((v) => Number.isFinite(v) && v > 0);

      const medianLand = percentile(landAngles, 0.5);
      const category = categoryByClub.get(clubName) ?? "";

      return {
        club_name: clubName,
        shot_count: clubShots.length,
        p25_carry_yds: percentile(carries, 0.25),
        median_carry_yds: percentile(carries, 0.5),
        p75_carry_yds: percentile(carries, 0.75),
        median_total_yds: percentile(totals, 0.5),
        median_land_angle_deg: medianLand,
        median_smash_factor: percentile(smashes, 0.5),
        green_holding_alert: !isDriverOrWood(clubName, category) && medianLand !== null && medianLand < 45,
      };
    })
    .sort((a, b) => {
      const diff = (b.median_carry_yds ?? -Infinity) - (a.median_carry_yds ?? -Infinity);
      if (diff !== 0) return diff;
      return a.club_name.localeCompare(b.club_name);
    });

  const gappingAlerts = [];
  for (let i = 0; i < rows.length - 1; i += 1) {
    const longer = rows[i];
    const shorter = rows[i + 1];
    if (longer.median_carry_yds !== null && shorter.median_carry_yds !== null) {
      const gap = round2(longer.median_carry_yds - shorter.median_carry_yds);
      if (gap > 15) {
        gappingAlerts.push(
          `Large gap (${gap} yds) between ${longer.club_name} and ${shorter.club_name}`,
        );
      } else if (gap < 7) {
        gappingAlerts.push(
          `Club overlap (${gap} yds) between ${longer.club_name} and ${shorter.club_name}`,
        );
      }
    }
  }

  return {
    today_gear_offset_yds: offset,
    rows,
    gapping_alerts: gappingAlerts,
  };
}

export function computeFeelCueRetentionStatus(cue, nowMs = Date.now()) {
  const rawTimestamp = cue && typeof cue === "object" ? cue.first_tested_at : null;
  const testedMs = typeof rawTimestamp === "string" ? Date.parse(rawTimestamp) : Number(rawTimestamp);
  const effectiveNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  if (!Number.isFinite(testedMs)) {
    return {
      hoursElapsed: 0,
      remainingHours: RETENTION_WINDOW_HOURS,
      readyForKeeper48h: false,
    };
  }

  const elapsedMs = Math.max(0, effectiveNow - testedMs);
  const remainingMs = Math.max(0, RETENTION_WINDOW_MS - elapsedMs);

  return {
    hoursElapsed: round2(elapsedMs / 3_600_000),
    remainingHours: round2(remainingMs / 3_600_000),
    readyForKeeper48h: elapsedMs >= RETENTION_WINDOW_MS,
  };
}

export function validateTeamLinkInput({
  mode,
  teammateUserId = "",
  teammateLabel = "",
  importedStatsText = "",
  currentUserId = "",
} = {}) {
  const cleanLabel = stripControlChars(teammateLabel, 80);

  if (mode === "user_invite") {
    const trimmedUuid = String(teammateUserId ?? "").trim();
    if (!UUID_REGEX.test(trimmedUuid)) {
      return {
        valid: false,
        error: "Enter a valid teammate UUID (format: 8-4-4-4-12 hexadecimal).",
      };
    }
    const normalizedUuid = trimmedUuid.toLowerCase();
    if (
      typeof currentUserId === "string" &&
      currentUserId.trim() !== "" &&
      normalizedUuid === currentUserId.trim().toLowerCase()
    ) {
      return {
        valid: false,
        error: "You cannot link yourself as a teammate.",
      };
    }

    return {
      valid: true,
      payload: {
        teammate_user_id: normalizedUuid,
        teammate_label: cleanLabel,
        imported_stats_json: {},
        share_scope: "aggregated_stats_only",
        status: "pending",
      },
    };
  }

  if (mode === "external_partner") {
    if (!cleanLabel) {
      return {
        valid: false,
        error: "Enter a teammate label for the external partner.",
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(String(importedStatsText ?? ""));
    } catch {
      return {
        valid: false,
        error: "Imported partner stats must be valid JSON.",
      };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        valid: false,
        error: "Imported partner stats JSON must be a club-keyed object.",
      };
    }

    const entries = Object.entries(parsed);
    if (entries.length === 0) {
      return {
        valid: false,
        error: "Imported partner stats must include at least one club with numeric values.",
      };
    }

    const sanitizedStats = {};
    for (const [rawClub, rawMetrics] of entries) {
      const clubKey = stripControlChars(rawClub, 48);
      if (!clubKey) {
        return {
          valid: false,
          error: "Every club key in imported partner stats must be non-empty.",
        };
      }

      if (typeof rawMetrics === "number") {
        if (!Number.isFinite(rawMetrics) || rawMetrics <= 0) {
          return {
            valid: false,
            error: `Club "${clubKey}" must have a positive finite numeric value.`,
          };
        }
        sanitizedStats[clubKey] = round2(rawMetrics);
      } else if (rawMetrics && typeof rawMetrics === "object" && !Array.isArray(rawMetrics)) {
        const metricEntries = Object.entries(rawMetrics);
        if (metricEntries.length === 0) {
          return {
            valid: false,
            error: `Club "${clubKey}" must contain at least one numeric stat.`,
          };
        }
        const cleanMetrics = {};
        for (const [rawMetricKey, rawMetricVal] of metricEntries) {
          const metricKey = stripControlChars(rawMetricKey, 48);
          if (!metricKey || typeof rawMetricVal !== "number" || !Number.isFinite(rawMetricVal)) {
            return {
              valid: false,
              error: `Imported stats for "${clubKey}" must contain strictly numeric values.`,
            };
          }
          cleanMetrics[metricKey] = round2(rawMetricVal);
        }
        sanitizedStats[clubKey] = cleanMetrics;
      } else {
        return {
          valid: false,
          error: `Imported stats for "${clubKey}" must contain strictly numeric values.`,
        };
      }
    }

    return {
      valid: true,
      payload: {
        teammate_user_id: null,
        teammate_label: cleanLabel,
        imported_stats_json: sanitizedStats,
        share_scope: "aggregated_stats_only",
        status: "active",
      },
    };
  }

  return {
    valid: false,
    error: "Invalid team link mode.",
  };
}

export function buildFocusRulesPayload({
  maxCues = 2,
  lockedDrillFocus = "",
  coachOverrideNotes = "",
  bannedTopicsCsv = "",
} = {}) {
  const parsedMax = Number.parseInt(String(maxCues), 10);
  const clampedMax = Number.isFinite(parsedMax) ? Math.min(5, Math.max(1, parsedMax)) : 2;

  const seenLower = new Set();
  const bannedTopics = [];
  for (const part of String(bannedTopicsCsv ?? "").split(/[,\n]+/)) {
    const cleaned = stripControlChars(part, 64);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    bannedTopics.push(cleaned);
    if (bannedTopics.length >= 20) break;
  }

  return {
    max_cues: clampedMax,
    locked_drill_focus: stripControlChars(lockedDrillFocus, 240),
    coach_override_notes: stripControlChars(coachOverrideNotes, 600),
    banned_topics: bannedTopics,
  };
}

// =============================================================================
// Browser Controller (Guarded so Node 26 unit tests import cleanly without DOM)
// =============================================================================

function initMatrixPage() {
  const statusBanner = document.getElementById("status-banner");
  const signinSection = document.getElementById("signin-section");
  const workspaceSection = document.getElementById("workspace-section");
  const signinForm = document.getElementById("signin-form");
  const emailInput = document.getElementById("email-input");
  const passwordInput = document.getElementById("password-input");
  const emailError = document.getElementById("email-error");
  const passwordError = document.getElementById("password-error");
  const togglePasswordBtn = document.getElementById("toggle-password-btn");
  const signinBtn = document.getElementById("signin-btn");
  const accountEmailEl = document.getElementById("account-email");
  const accountUidEl = document.getElementById("account-uid");
  const refreshAllBtn = document.getElementById("refresh-all-btn");
  const signoutBtn = document.getElementById("signout-btn");

  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const panels = [...document.querySelectorAll('[role="tabpanel"]')];

  const gearOffsetInput = document.getElementById("gear-offset-input");
  const gappingAlertsBox = document.getElementById("gapping-alerts-box");
  const gappingAlertsList = document.getElementById("gapping-alerts-list");
  const gappingTbody = document.getElementById("gapping-tbody");
  const clubsTbody = document.getElementById("clubs-tbody");
  const clubForm = document.getElementById("club-form");
  const clubIdInput = document.getElementById("club-id-input");
  const clubNameInput = document.getElementById("club-name-input");
  const clubCategorySelect = document.getElementById("club-category-select");
  const clubLoftInput = document.getElementById("club-loft-input");
  const clubRevDateInput = document.getElementById("club-rev-date-input");
  const clubShotTypeInput = document.getElementById("club-shot-type-input");
  const clubClockSelect = document.getElementById("club-clock-select");
  const clubWindowSelect = document.getElementById("club-window-select");
  const clubNotesInput = document.getElementById("club-notes-input");
  const clubStockDefaultCb = document.getElementById("club-stock-default-cb");
  const clubEnabledCb = document.getElementById("club-enabled-cb");
  const cancelClubEditBtn = document.getElementById("cancel-club-edit-btn");

  const shotClubFilter = document.getElementById("shot-club-filter");
  const shotsTbody = document.getElementById("shots-tbody");

  const journalForm = document.getElementById("journal-form");
  const journalTypeSelect = document.getElementById("journal-type-select");
  const journalClubInput = document.getElementById("journal-club-input");
  const journalStatusSelect = document.getElementById("journal-status-select");
  const journalContentInput = document.getElementById("journal-content-input");
  const journalTbody = document.getElementById("journal-tbody");

  const arcSelect = document.getElementById("arc-select");
  const focusRulesForm = document.getElementById("focus-rules-form");
  const focusMaxCuesInput = document.getElementById("focus-max-cues-input");
  const focusDrillInput = document.getElementById("focus-drill-input");
  const focusBannedInput = document.getElementById("focus-banned-input");
  const focusNotesInput = document.getElementById("focus-notes-input");

  const incomingTeamTbody = document.getElementById("incoming-team-tbody");
  const outgoingTeamTbody = document.getElementById("outgoing-team-tbody");
  const teamForm = document.getElementById("team-form");
  const teamEditIdInput = document.getElementById("team-edit-id-input");
  const teamModeSelect = document.getElementById("team-mode-select");
  const teamLabelInput = document.getElementById("team-label-input");
  const teamUuidGroup = document.getElementById("team-uuid-group");
  const teamUuidInput = document.getElementById("team-uuid-input");
  const teamStatsGroup = document.getElementById("team-stats-group");
  const teamStatsInput = document.getElementById("team-stats-input");
  const cancelTeamEditBtn = document.getElementById("cancel-team-edit-btn");

  const confirmDialog = document.getElementById("confirm-dialog");
  const confirmTitleEl = document.getElementById("confirm-dialog-title");
  const confirmMessageEl = document.getElementById("confirm-dialog-message");
  const confirmCancelBtn = document.getElementById("confirm-cancel-btn");
  const confirmProceedBtn = document.getElementById("confirm-proceed-btn");

  let session = { access_token: "", refresh_token: "", user_id: "", email: "" };
  let inflightRefresh = null;
  let state = {
    clubs: [],
    shots: [],
    journal: [],
    arcs: [],
    teamLinks: [],
  };
  let pendingConfirmHandler = null;

  function setBanner(message, stateKind = "info") {
    if (!statusBanner) return;
    if (!message) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
      statusBanner.removeAttribute("data-state");
      return;
    }
    statusBanner.hidden = false;
    statusBanner.textContent = message;
    statusBanner.setAttribute("data-state", stateKind);
  }

  // Clickjacking protection: block embedded framing for sensitive web-only RLS mutations
  if (isFramedWindow(window)) {
    if (signinSection) signinSection.hidden = true;
    if (workspaceSection) workspaceSection.hidden = true;
    setBanner(
      "Security block: Bag Matrix & Coaching Controls cannot be used inside an embedded frame. Open this page in a top-level browser tab.",
      "error",
    );
    return;
  }

  function ensureConfigReady() {
    if (!APP_CONFIG.SUPABASE_URL || !APP_CONFIG.SUPABASE_ANON_KEY) {
      setBanner("Configuration incomplete: public Supabase anon key is not injected yet.", "error");
      return false;
    }
    return true;
  }

  function saveSessionToStorage() {
    if (session.access_token) {
      sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    } else {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }

  function loadSessionFromStorage() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || "null");
      if (raw && typeof raw.access_token === "string" && raw.access_token) {
        session = {
          access_token: raw.access_token,
          refresh_token: typeof raw.refresh_token === "string" ? raw.refresh_token : "",
          user_id: typeof raw.user_id === "string" ? raw.user_id : "",
          email: typeof raw.email === "string" ? raw.email : "",
        };
      }
    } catch {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }

  async function tryRefreshSession() {
    if (!session.refresh_token) return false;
    if (inflightRefresh) return await inflightRefresh;
    inflightRefresh = (async () => {
      try {
        const res = await fetch(`${APP_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: {
            apikey: APP_CONFIG.SUPABASE_ANON_KEY,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ refresh_token: session.refresh_token }),
          credentials: "omit",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.access_token) return false;
        session = {
          access_token: data.access_token,
          refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : session.refresh_token,
          user_id: data.user?.id || session.user_id,
          email: data.user?.email || session.email,
        };
        saveSessionToStorage();
        return true;
      } catch {
        return false;
      } finally {
        inflightRefresh = null;
      }
    })();
    return await inflightRefresh;
  }

  async function apiFetch(pathAndQuery, options = {}, isRetry = false) {
    const headers = new Headers(options.headers || {});
    headers.set("apikey", APP_CONFIG.SUPABASE_ANON_KEY);
    headers.set("accept", "application/json");
    if (session.access_token) {
      headers.set("authorization", `Bearer ${session.access_token}`);
    }
    if (options.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await fetch(`${APP_CONFIG.SUPABASE_URL}${pathAndQuery}`, {
      ...options,
      headers,
      credentials: "omit",
    });
    if (res.status === 401) {
      if (!isRetry && (await tryRefreshSession())) {
        return await apiFetch(pathAndQuery, options, true);
      }
      handleSignOut("Your browser session expired. Please sign in again.");
      throw new Error("Session expired");
    }
    return res;
  }

  async function restSelect(table, queryParams = {}) {
    const qs = new URLSearchParams(queryParams).toString();
    const res = await apiFetch(`/rest/v1/${table}${qs ? `?${qs}` : ""}`, { method: "GET" });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Failed to read ${table} (${res.status}): ${text}`);
    }
    return await res.json();
  }

  async function restMutate(method, table, queryParams, bodyObj) {
    const qs = new URLSearchParams(queryParams || {}).toString();
    const res = await apiFetch(`/rest/v1/${table}${qs ? `?${qs}` : ""}`, {
      method,
      headers: { Prefer: "return=representation" },
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => null);
      const detail = errData?.message || errData?.error_description || (await res.text().catch(() => ""));
      throw new Error(detail || `Request failed (${res.status})`);
    }
    return await res.json().catch(() => []);
  }

  function makeCell(label, content) {
    const td = document.createElement("td");
    td.setAttribute("data-label", label);
    if (content instanceof Node) {
      td.appendChild(content);
    } else {
      td.textContent = content === null || content === undefined || content === "" ? "—" : String(content);
    }
    return td;
  }

  function makeBadge(text, variant = "") {
    const span = document.createElement("span");
    span.className = variant ? `badge badge--${variant}` : "badge";
    span.textContent = text;
    return span;
  }

  // Native <dialog> confirmation flow
  function openConfirmDialog(title, message, onConfirm) {
    if (!confirmDialog || typeof confirmDialog.showModal !== "function") {
      onConfirm();
      return;
    }
    pendingConfirmHandler = onConfirm;
    if (confirmTitleEl) confirmTitleEl.textContent = title;
    if (confirmMessageEl) confirmMessageEl.textContent = message;
    confirmDialog.returnValue = "";
    confirmDialog.showModal();
  }

  confirmCancelBtn?.addEventListener("click", () => {
    confirmDialog?.close("cancel");
  });

  confirmProceedBtn?.addEventListener("click", () => {
    confirmDialog?.close("confirm");
  });

  confirmDialog?.addEventListener("close", async () => {
    const outcome = confirmDialog.returnValue;
    confirmDialog.returnValue = "";
    const handler = pendingConfirmHandler;
    pendingConfirmHandler = null;
    if (outcome === "confirm" && typeof handler === "function") {
      try {
        await handler();
      } catch (err) {
        setBanner(err instanceof Error ? err.message : String(err), "error");
      }
    }
  });

  // Accessible Tabs + beforematch integration
  function activateTab(tabEl, moveFocus = false) {
    const targetId = tabEl.getAttribute("aria-controls");
    for (const t of tabs) {
      const selected = t === tabEl;
      t.setAttribute("aria-selected", selected ? "true" : "false");
      t.setAttribute("tabindex", selected ? "0" : "-1");
    }
    for (const p of panels) {
      if (p.id === targetId) {
        p.removeAttribute("hidden");
      } else {
        p.setAttribute("hidden", "until-found");
      }
    }
    if (moveFocus) tabEl.focus();
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => activateTab(tab, false));
    tab.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(tab);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        activateTab(tabs[(idx + 1) % tabs.length], true);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        activateTab(tabs[(idx - 1 + tabs.length) % tabs.length], true);
      } else if (event.key === "Home") {
        event.preventDefault();
        activateTab(tabs[0], true);
      } else if (event.key === "End") {
        event.preventDefault();
        activateTab(tabs[tabs.length - 1], true);
      }
    });
  }

  for (const panel of panels) {
    panel.addEventListener("beforematch", () => {
      const tabId = panel.getAttribute("aria-labelledby");
      const matchingTab = tabs.find((t) => t.id === tabId);
      if (matchingTab) activateTab(matchingTab, false);
    });
  }

  // Renderers
  function renderBagGapping() {
    if (!gappingTbody) return;
    const offset = Number(gearOffsetInput?.value || 0);
    const { rows, gapping_alerts: alerts } = computeBagGappingRows(state.shots, state.clubs, offset);

    if (gappingAlertsBox && gappingAlertsList) {
      if (alerts.length > 0) {
        gappingAlertsBox.hidden = false;
        gappingAlertsList.replaceChildren(
          ...alerts.map((msg) => {
            const li = document.createElement("li");
            li.textContent = msg;
            return li;
          }),
        );
      } else {
        gappingAlertsBox.hidden = true;
        gappingAlertsList.replaceChildren();
      }
    }

    if (rows.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 8;
      td.textContent = "No eligible shots found for gapping calculation.";
      tr.appendChild(td);
      gappingTbody.replaceChildren(tr);
      return;
    }

    gappingTbody.replaceChildren(
      ...rows.map((row) => {
        const tr = document.createElement("tr");
        const th = document.createElement("th");
        th.scope = "row";
        th.textContent = row.club_name;
        tr.appendChild(th);
        tr.appendChild(makeCell("Shots", row.shot_count));
        tr.appendChild(makeCell("P25 Carry", row.p25_carry_yds !== null ? `${row.p25_carry_yds} yds` : "—"));
        tr.appendChild(makeCell("Median Carry", row.median_carry_yds !== null ? `${row.median_carry_yds} yds` : "—"));
        tr.appendChild(makeCell("P75 Carry", row.p75_carry_yds !== null ? `${row.p75_carry_yds} yds` : "—"));
        tr.appendChild(makeCell("Median Total", row.median_total_yds !== null ? `${row.median_total_yds} yds` : "—"));
        tr.appendChild(
          makeCell(
            "Land Angle",
            row.median_land_angle_deg !== null ? `${row.median_land_angle_deg}°` : "—",
          ),
        );
        tr.appendChild(
          makeCell(
            "Green Holding",
            row.green_holding_alert
              ? makeBadge("Rollout Risk (<45°)", "warn")
              : makeBadge("Holding OK", "ok"),
          ),
        );
        return tr;
      }),
    );
  }

  function populateClubFormForEdit(club) {
    if (!club) return;
    if (clubIdInput) clubIdInput.value = club.id || "";
    if (clubNameInput) clubNameInput.value = club.club_name || "";
    if (clubCategorySelect) clubCategorySelect.value = club.club_category || "iron";
    if (clubLoftInput) clubLoftInput.value = club.loft_deg != null ? String(club.loft_deg) : "";
    if (clubRevDateInput) clubRevDateInput.value = club.equipment_revision_date || "";
    if (clubShotTypeInput) clubShotTypeInput.value = club.shot_type || "stock";
    if (clubClockSelect) clubClockSelect.value = club.clock_pos || "";
    if (clubWindowSelect) clubWindowSelect.value = club.trajectory_window || "";
    if (clubNotesInput) clubNotesInput.value = club.equipment_notes || "";
    if (clubStockDefaultCb) clubStockDefaultCb.checked = club.is_stock_default === true;
    if (clubEnabledCb) clubEnabledCb.checked = club.enabled !== false;
    if (cancelClubEditBtn) cancelClubEditBtn.hidden = false;
    clubNameInput?.focus();
  }

  function resetClubForm() {
    clubForm?.reset();
    if (clubIdInput) clubIdInput.value = "";
    if (clubRevDateInput) clubRevDateInput.value = new Date().toISOString().slice(0, 10);
    if (clubShotTypeInput) clubShotTypeInput.value = "stock";
    if (clubEnabledCb) clubEnabledCb.checked = true;
    if (cancelClubEditBtn) cancelClubEditBtn.hidden = true;
  }

  function renderClubsTable() {
    if (!clubsTbody) return;
    if (state.clubs.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.textContent = "No clubs configured yet. Use the form below to add your bag.";
      tr.appendChild(td);
      clubsTbody.replaceChildren(tr);
      return;
    }

    clubsTbody.replaceChildren(
      ...state.clubs.map((club) => {
        const tr = document.createElement("tr");
        const th = document.createElement("th");
        th.scope = "row";
        th.textContent = club.club_name;
        tr.appendChild(th);
        tr.appendChild(makeCell("Category", club.club_category));
        tr.appendChild(makeCell("Loft", club.loft_deg != null ? `${club.loft_deg}°` : "—"));
        tr.appendChild(makeCell("Revision Date", club.equipment_revision_date || "—"));
        const combo = [club.shot_type || "stock", club.clock_pos ? `${club.clock_pos}h` : "", club.trajectory_window || ""]
          .filter(Boolean)
          .join(" / ");
        tr.appendChild(makeCell("Shot / Clock / Window", combo));
        const flagWrap = document.createElement("span");
        flagWrap.appendChild(makeBadge(club.enabled ? "Enabled" : "Disabled", club.enabled ? "ok" : "warn"));
        if (club.is_stock_default) {
          flagWrap.appendChild(document.createTextNode(" "));
          flagWrap.appendChild(makeBadge("Stock"));
        }
        tr.appendChild(makeCell("Flags", flagWrap));

        const actions = document.createElement("div");
        actions.className = "control-toolbar";
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "btn-secondary btn-compact";
        editBtn.textContent = "Edit";
        editBtn.addEventListener("click", () => populateClubFormForEdit(club));

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "btn-danger btn-compact";
        deleteBtn.textContent = "Delete";
        deleteBtn.addEventListener("click", () => {
          openConfirmDialog(
            "Delete Club Entry",
            `Remove "${club.club_name}" (${club.shot_type || "stock"}) from your bag matrix?`,
            async () => {
              await restMutate("DELETE", "clubs_and_shots", { id: `eq.${club.id}` });
              setBanner(`Deleted ${club.club_name} from bag matrix.`, "info");
              await loadAllData();
            },
          );
        });
        actions.append(editBtn, deleteBtn);
        tr.appendChild(makeCell("Actions", actions));
        return tr;
      }),
    );
  }

  function renderShotClubFilter() {
    if (!shotClubFilter) return;
    const prev = shotClubFilter.value;
    const uniqueClubs = [...new Set(state.shots.map((s) => s.club_name).filter(Boolean))].sort();
    const options = [
      (() => {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "All clubs";
        return opt;
      })(),
      ...uniqueClubs.map((club) => {
        const opt = document.createElement("option");
        opt.value = club;
        opt.textContent = club;
        return opt;
      }),
    ];
    shotClubFilter.replaceChildren(...options);
    if (uniqueClubs.includes(prev)) shotClubFilter.value = prev;
  }

  function renderShotsTable() {
    if (!shotsTbody) return;
    const filterClub = shotClubFilter?.value || "";
    const visible = filterClub
      ? state.shots.filter((s) => s.club_name === filterClub)
      : state.shots;

    if (visible.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.textContent = "No shots recorded yet.";
      tr.appendChild(td);
      shotsTbody.replaceChildren(tr);
      return;
    }

    const reasonOptions = [
      ["", "Active (Included)"],
      ["guest_shot", "guest_shot"],
      ["sensor_misread", "sensor_misread"],
      ["speed_training", "speed_training"],
      ["warm_up", "warm_up"],
    ];

    shotsTbody.replaceChildren(
      ...visible.slice(0, 100).map((shot) => {
        const tr = document.createElement("tr");
        const th = document.createElement("th");
        th.scope = "row";
        th.textContent = shot.club_name || "Unknown";
        tr.appendChild(th);

        const ts = shot.shot_time || shot.created_at || "";
        tr.appendChild(makeCell("Recorded", ts ? ts.slice(0, 16).replace("T", " ") : "—"));
        tr.appendChild(makeCell("Carry", shot.carry_yds != null ? `${shot.carry_yds}` : "—"));
        tr.appendChild(makeCell("Smash", shot.smash_factor != null ? `${shot.smash_factor}` : "—"));
        tr.appendChild(makeCell("Land Angle", shot.land_angle_deg != null ? `${shot.land_angle_deg}°` : "—"));
        tr.appendChild(
          makeCell(
            "Accuracy",
            shot.reduced_accuracy ? makeBadge("Reduced", "warn") : makeBadge("Clean", "ok"),
          ),
        );

        const select = document.createElement("select");
        select.setAttribute("aria-label", `Exclusion reason for ${shot.club_name} shot`);
        for (const [val, label] of reasonOptions) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = label;
          if ((shot.exclude_reason || "") === val) opt.selected = true;
          select.appendChild(opt);
        }
        select.addEventListener("change", async () => {
          const nextReason = select.value === "" ? null : select.value;
          select.disabled = true;
          try {
            await restMutate("PATCH", "shots", { id: `eq.${shot.id}` }, { exclude_reason: nextReason });
            shot.exclude_reason = nextReason;
            renderBagGapping();
            setBanner(
              nextReason ? `Shot marked as ${nextReason}.` : "Shot restored to active gapping.",
              "info",
            );
          } catch (err) {
            select.value = shot.exclude_reason || "";
            setBanner(err instanceof Error ? err.message : String(err), "error");
          } finally {
            select.disabled = false;
          }
        });
        tr.appendChild(makeCell("Exclusion Status", select));
        return tr;
      }),
    );
  }

  function renderJournalTable() {
    if (!journalTbody) return;
    if (state.journal.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.textContent = "No Coach's Notebook entries yet.";
      tr.appendChild(td);
      journalTbody.replaceChildren(tr);
      return;
    }

    const nowMs = Date.now();
    journalTbody.replaceChildren(
      ...state.journal.map((entry) => {
        const tr = document.createElement("tr");
        const th = document.createElement("th");
        th.scope = "row";
        th.textContent = entry.entry_type;
        tr.appendChild(th);
        tr.appendChild(makeCell("Club", entry.club || "—"));
        tr.appendChild(makeCell("Content", entry.content));
        tr.appendChild(makeCell("Status", makeBadge(entry.status, entry.status === "keeper_48h" ? "ok" : "")));

        if (entry.entry_type === "feel_cue") {
          const retention = computeFeelCueRetentionStatus(entry, nowMs);
          if (entry.status === "keeper_48h") {
            tr.appendChild(makeCell("48h Gate", makeBadge("Verified Keeper", "ok")));
            tr.appendChild(makeCell("Action", "—"));
          } else {
            const gateBadge = retention.readyForKeeper48h
              ? makeBadge(`Ready (${retention.hoursElapsed}h elapsed)`, "ok")
              : makeBadge(`Locked (${retention.remainingHours}h left)`, "warn");
            tr.appendChild(makeCell("48h Gate", gateBadge));

            const promoteBtn = document.createElement("button");
            promoteBtn.type = "button";
            promoteBtn.className = "btn-secondary btn-compact";
            promoteBtn.textContent = "Promote to keeper_48h";
            promoteBtn.disabled = !retention.readyForKeeper48h;
            promoteBtn.addEventListener("click", async () => {
              promoteBtn.disabled = true;
              try {
                const nowIso = new Date().toISOString();
                await restMutate(
                  "PATCH",
                  "coaching_journal",
                  { id: `eq.${entry.id}` },
                  { status: "keeper_48h", retention_verified_at: nowIso, updated_at: nowIso },
                );
                setBanner("Feel cue promoted to keeper_48h.", "info");
                await loadAllData();
              } catch (err) {
                setBanner(err instanceof Error ? err.message : String(err), "error");
              }
            });
            tr.appendChild(makeCell("Action", promoteBtn));
          }
        } else {
          tr.appendChild(makeCell("48h Gate", "N/A"));
          tr.appendChild(makeCell("Action", "—"));
        }
        return tr;
      }),
    );
  }

  function populateFocusRulesForm() {
    const selectedId = arcSelect?.value || "";
    const arc = state.arcs.find((a) => a.id === selectedId) || state.arcs[0];
    const rules = (arc && typeof arc.focus_rules_json === "object" && arc.focus_rules_json) || {};
    if (focusMaxCuesInput) {
      focusMaxCuesInput.value = String(rules.max_cues ?? 2);
    }
    if (focusDrillInput) {
      focusDrillInput.value = typeof rules.locked_drill_focus === "string" ? rules.locked_drill_focus : "";
    }
    if (focusNotesInput) {
      focusNotesInput.value = typeof rules.coach_override_notes === "string" ? rules.coach_override_notes : "";
    }
    if (focusBannedInput) {
      focusBannedInput.value = Array.isArray(rules.banned_topics) ? rules.banned_topics.join(", ") : "";
    }
  }

  function renderArcsSelect() {
    if (!arcSelect) return;
    if (state.arcs.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No coaching arcs yet (create one via MCP or onboarding)";
      arcSelect.replaceChildren(opt);
      populateFocusRulesForm();
      return;
    }

    const prev = arcSelect.value;
    arcSelect.replaceChildren(
      ...state.arcs.map((arc) => {
        const opt = document.createElement("option");
        opt.value = arc.id;
        opt.textContent = `[${arc.status}] ${arc.slot}: ${arc.title}`;
        return opt;
      }),
    );
    if (state.arcs.some((a) => a.id === prev)) arcSelect.value = prev;
    populateFocusRulesForm();
  }

  function renderTeamTables() {
    const incoming = state.teamLinks.filter((l) => l.teammate_user_id === session.user_id);
    const outgoing = state.teamLinks.filter((l) => l.owner_user_id === session.user_id);

    if (incomingTeamTbody) {
      if (incoming.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.textContent = "No incoming teammate consent requests.";
        tr.appendChild(td);
        incomingTeamTbody.replaceChildren(tr);
      } else {
        incomingTeamTbody.replaceChildren(
          ...incoming.map((link) => {
            const tr = document.createElement("tr");
            const th = document.createElement("th");
            th.scope = "row";
            th.textContent = link.owner_user_id;
            tr.appendChild(th);
            tr.appendChild(makeCell("Label", link.teammate_label || "—"));
            tr.appendChild(makeCell("Scope", link.share_scope));
            tr.appendChild(
              makeCell(
                "Status",
                makeBadge(
                  link.status,
                  link.status === "active" ? "ok" : link.status === "revoked" ? "danger" : "warn",
                ),
              ),
            );

            const actions = document.createElement("div");
            actions.className = "control-toolbar";
            if (link.status === "pending") {
              const approveBtn = document.createElement("button");
              approveBtn.type = "button";
              approveBtn.className = "btn-primary btn-compact";
              approveBtn.textContent = "Approve";
              approveBtn.addEventListener("click", async () => {
                try {
                  await restMutate(
                    "PATCH",
                    "team_links",
                    { id: `eq.${link.id}` },
                    { status: "active", updated_at: new Date().toISOString() },
                  );
                  setBanner("Approved aggregated-only teammate sharing link.", "info");
                  await loadAllData();
                } catch (err) {
                  setBanner(err instanceof Error ? err.message : String(err), "error");
                }
              });
              actions.appendChild(approveBtn);
            }
            if (link.status !== "revoked") {
              const revokeBtn = document.createElement("button");
              revokeBtn.type = "button";
              revokeBtn.className = "btn-danger btn-compact";
              revokeBtn.textContent = "Revoke";
              revokeBtn.addEventListener("click", () => {
                openConfirmDialog(
                  "Revoke Teammate Consent",
                  `Revoke aggregated stats access for owner ${link.owner_user_id}?`,
                  async () => {
                    await restMutate(
                      "PATCH",
                      "team_links",
                      { id: `eq.${link.id}` },
                      { status: "revoked", updated_at: new Date().toISOString() },
                    );
                    setBanner("Teammate sharing consent revoked.", "info");
                    await loadAllData();
                  },
                );
              });
              actions.appendChild(revokeBtn);
            }
            tr.appendChild(makeCell("Consent Action", actions.childNodes.length ? actions : "—"));
            return tr;
          }),
        );
      }
    }

    if (outgoingTeamTbody) {
      if (outgoing.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.textContent = "No outgoing teammate links or external partners configured.";
        tr.appendChild(td);
        outgoingTeamTbody.replaceChildren(tr);
      } else {
        outgoingTeamTbody.replaceChildren(
          ...outgoing.map((link) => {
            const isExternal = link.teammate_user_id == null;
            const tr = document.createElement("tr");
            const th = document.createElement("th");
            th.scope = "row";
            th.textContent = link.teammate_label || "(Unnamed partner)";
            tr.appendChild(th);
            tr.appendChild(makeCell("Link Type", isExternal ? "External Partner" : "Registered Golfer"));
            const clubCount =
              link.imported_stats_json && typeof link.imported_stats_json === "object"
                ? Object.keys(link.imported_stats_json).length
                : 0;
            tr.appendChild(
              makeCell(
                "Partner / Summary",
                isExternal ? `${clubCount} club(s) imported` : link.teammate_user_id,
              ),
            );
            tr.appendChild(
              makeCell(
                "Status",
                makeBadge(
                  link.status,
                  link.status === "active" ? "ok" : link.status === "revoked" ? "danger" : "warn",
                ),
              ),
            );

            const actions = document.createElement("div");
            actions.className = "control-toolbar";
            if (isExternal) {
              const editBtn = document.createElement("button");
              editBtn.type = "button";
              editBtn.className = "btn-secondary btn-compact";
              editBtn.textContent = "Edit Stats";
              editBtn.addEventListener("click", () => {
                if (teamEditIdInput) teamEditIdInput.value = link.id;
                if (teamModeSelect) {
                  teamModeSelect.value = "external_partner";
                  syncTeamModeVisibility();
                }
                if (teamLabelInput) teamLabelInput.value = link.teammate_label || "";
                if (teamStatsInput) {
                  teamStatsInput.value = JSON.stringify(link.imported_stats_json || {}, null, 2);
                }
                if (cancelTeamEditBtn) cancelTeamEditBtn.hidden = false;
                teamLabelInput?.focus();
              });
              actions.appendChild(editBtn);
            }

            if (link.status !== "revoked") {
              const revokeBtn = document.createElement("button");
              revokeBtn.type = "button";
              revokeBtn.className = "btn-danger btn-compact";
              revokeBtn.textContent = "Revoke";
              revokeBtn.addEventListener("click", () => {
                openConfirmDialog(
                  "Revoke Team Link",
                  `Revoke team link "${link.teammate_label || link.teammate_user_id}"?`,
                  async () => {
                    await restMutate(
                      "PATCH",
                      "team_links",
                      { id: `eq.${link.id}` },
                      { status: "revoked", updated_at: new Date().toISOString() },
                    );
                    setBanner("Team link revoked.", "info");
                    await loadAllData();
                  },
                );
              });
              actions.appendChild(revokeBtn);
            }

            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "btn-danger btn-compact";
            delBtn.textContent = "Delete";
            delBtn.addEventListener("click", () => {
              openConfirmDialog(
                "Delete Team Link",
                `Permanently delete team link "${link.teammate_label || link.teammate_user_id}"?`,
                async () => {
                  await restMutate("DELETE", "team_links", { id: `eq.${link.id}` });
                  setBanner("Team link deleted.", "info");
                  await loadAllData();
                },
              );
            });
            actions.appendChild(delBtn);

            tr.appendChild(makeCell("Actions", actions));
            return tr;
          }),
        );
      }
    }
  }

  function syncTeamModeVisibility() {
    const mode = teamModeSelect?.value || "user_invite";
    if (teamUuidGroup) teamUuidGroup.hidden = mode !== "user_invite";
    if (teamStatsGroup) teamStatsGroup.hidden = mode !== "external_partner";
  }

  async function loadAllData() {
    if (!session.access_token || !ensureConfigReady()) return;
    setBanner("Syncing coaching workspace...", "info");
    try {
      if (!session.user_id) {
        const userRes = await apiFetch("/auth/v1/user", { method: "GET" });
        if (userRes.ok) {
          const userData = await userRes.json();
          session.user_id = userData.id || "";
          session.email = userData.email || session.email;
          saveSessionToStorage();
        }
      }

      const [clubs, shots, journal, arcs, teamLinks] = await Promise.all([
        restSelect("clubs_and_shots", { select: "*", order: "club_name.asc" }),
        restSelect("shots", { select: "*", order: "created_at.desc", limit: "250" }),
        restSelect("coaching_journal", { select: "*", order: "created_at.desc", limit: "50" }),
        restSelect("coaching_arcs", { select: "*", order: "updated_at.desc", limit: "20" }),
        restSelect("team_links", { select: "*", order: "created_at.desc", limit: "50" }),
      ]);

      state = { clubs, shots, journal, arcs, teamLinks };
      if (accountEmailEl) accountEmailEl.textContent = session.email || "Signed in";
      if (accountUidEl) accountUidEl.textContent = session.user_id ? `UID: ${session.user_id}` : "";
      renderBagGapping();
      renderClubsTable();
      renderShotClubFilter();
      renderShotsTable();
      renderJournalTable();
      renderArcsSelect();
      renderTeamTables();
      setBanner("", "info");
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  }

  function showSignedInUI() {
    if (signinSection) signinSection.hidden = true;
    if (workspaceSection) workspaceSection.hidden = false;
    resetClubForm();
    syncTeamModeVisibility();
    loadAllData();
  }

  function handleSignOut(notice = "Signed out.") {
    session = { access_token: "", refresh_token: "", user_id: "", email: "" };
    state = { clubs: [], shots: [], journal: [], arcs: [], teamLinks: [] };
    saveSessionToStorage();
    if (workspaceSection) workspaceSection.hidden = true;
    if (signinSection) signinSection.hidden = false;
    setBanner(notice, "info");
  }

  // Event listeners
  togglePasswordBtn?.addEventListener("click", () => {
    if (!passwordInput) return;
    const showing = passwordInput.type === "text";
    passwordInput.type = showing ? "password" : "text";
    togglePasswordBtn.setAttribute("aria-pressed", showing ? "false" : "true");
    togglePasswordBtn.textContent = showing ? "Show" : "Hide";
  });

  signinForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const emailVal = emailInput?.value.trim() || "";
    const passwordVal = passwordInput?.value || "";
    let ok = true;
    if (!emailVal || !emailInput?.checkValidity()) {
      emailInput?.setAttribute("aria-invalid", "true");
      if (emailError) emailError.textContent = "Enter a valid email address.";
      ok = false;
    } else {
      emailInput?.setAttribute("aria-invalid", "false");
      if (emailError) emailError.textContent = "";
    }
    if (!passwordVal) {
      passwordInput?.setAttribute("aria-invalid", "true");
      if (passwordError) passwordError.textContent = "Enter your password.";
      ok = false;
    } else {
      passwordInput?.setAttribute("aria-invalid", "false");
      if (passwordError) passwordError.textContent = "";
    }
    if (!ok || !ensureConfigReady()) return;

    if (signinBtn) signinBtn.disabled = true;
    try {
      const res = await fetch(`${APP_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: {
          apikey: APP_CONFIG.SUPABASE_ANON_KEY,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ email: emailVal, password: passwordVal }),
        credentials: "omit",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        setBanner(data.error_description || data.msg || "Sign in failed.", "error");
        return;
      }
      if (passwordInput) passwordInput.value = "";
      session = {
        access_token: data.access_token,
        refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : "",
        user_id: data.user?.id || "",
        email: data.user?.email || emailVal,
      };
      saveSessionToStorage();
      showSignedInUI();
    } finally {
      if (signinBtn) signinBtn.disabled = false;
    }
  });

  refreshAllBtn?.addEventListener("click", () => loadAllData());
  signoutBtn?.addEventListener("click", () => handleSignOut("Signed out cleanly."));
  gearOffsetInput?.addEventListener("input", () => renderBagGapping());
  shotClubFilter?.addEventListener("change", () => renderShotsTable());
  arcSelect?.addEventListener("change", () => populateFocusRulesForm());
  teamModeSelect?.addEventListener("change", () => syncTeamModeVisibility());
  cancelClubEditBtn?.addEventListener("click", () => resetClubForm());

  cancelTeamEditBtn?.addEventListener("click", () => {
    teamForm?.reset();
    if (teamEditIdInput) teamEditIdInput.value = "";
    if (cancelTeamEditBtn) cancelTeamEditBtn.hidden = true;
    syncTeamModeVisibility();
  });

  clubForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const clubName = stripControlChars(clubNameInput?.value || "", 48);
    if (!clubName) {
      setBanner("Enter a club name.", "error");
      clubNameInput?.focus();
      return;
    }
    const loftRaw = clubLoftInput?.value.trim();
    const loftVal = loftRaw ? Number(loftRaw) : null;
    const payload = {
      club_name: clubName,
      club_category: clubCategorySelect?.value || "iron",
      loft_deg: Number.isFinite(loftVal) ? loftVal : null,
      equipment_revision_date: clubRevDateInput?.value || new Date().toISOString().slice(0, 10),
      shot_type: stripControlChars(clubShotTypeInput?.value || "stock", 48) || "stock",
      clock_pos: clubClockSelect?.value || null,
      trajectory_window: clubWindowSelect?.value || null,
      equipment_notes: stripControlChars(clubNotesInput?.value || "", 240),
      is_stock_default: Boolean(clubStockDefaultCb?.checked),
      enabled: Boolean(clubEnabledCb?.checked),
      updated_at: new Date().toISOString(),
    };

    try {
      const editId = clubIdInput?.value.trim();
      if (editId) {
        await restMutate("PATCH", "clubs_and_shots", { id: `eq.${editId}` }, payload);
        setBanner(`Updated ${clubName}.`, "info");
      } else {
        await restMutate("POST", "clubs_and_shots", {}, { ...payload, user_id: session.user_id });
        setBanner(`Added ${clubName} to bag matrix.`, "info");
      }
      resetClubForm();
      await loadAllData();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  journalTypeSelect?.addEventListener("change", () => {
    if (journalTypeSelect.value === "feel_cue" && journalStatusSelect) {
      journalStatusSelect.value = "testing";
    }
  });

  journalForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const entryType = journalTypeSelect?.value || "session_note";
    const content = stripControlChars(journalContentInput?.value || "", 2000);
    if (!content) {
      setBanner("Enter content for the Coach's Notebook entry.", "error");
      journalContentInput?.focus();
      return;
    }
    const nowIso = new Date().toISOString();
    const payload = {
      user_id: session.user_id,
      entry_type: entryType,
      club: stripControlChars(journalClubInput?.value || "", 48) || null,
      content,
      status: entryType === "feel_cue" ? "testing" : journalStatusSelect?.value || "active",
      first_tested_at: entryType === "feel_cue" ? nowIso : null,
      updated_at: nowIso,
    };
    try {
      await restMutate("POST", "coaching_journal", {}, payload);
      journalForm.reset();
      setBanner(`Saved ${entryType} to Coach's Notebook.`, "info");
      await loadAllData();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  focusRulesForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const arcId = arcSelect?.value || "";
    if (!arcId) {
      setBanner("Select an active coaching arc before saving locked focus rules.", "error");
      return;
    }
    const rules = buildFocusRulesPayload({
      maxCues: focusMaxCuesInput?.value,
      lockedDrillFocus: focusDrillInput?.value,
      coachOverrideNotes: focusNotesInput?.value,
      bannedTopicsCsv: focusBannedInput?.value,
    });
    try {
      await restMutate(
        "PATCH",
        "coaching_arcs",
        { id: `eq.${arcId}` },
        { focus_rules_json: rules, updated_at: new Date().toISOString() },
      );
      setBanner("Locked coaching focus rules updated via direct web session.", "info");
      await loadAllData();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  teamForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const mode = teamModeSelect?.value || "user_invite";
    const validated = validateTeamLinkInput({
      mode,
      teammateUserId: teamUuidInput?.value || "",
      teammateLabel: teamLabelInput?.value || "",
      importedStatsText: teamStatsInput?.value || "",
      currentUserId: session.user_id,
    });
    if (!validated.valid) {
      setBanner(validated.error, "error");
      return;
    }
    try {
      const editId = teamEditIdInput?.value.trim();
      const nowIso = new Date().toISOString();
      if (editId && mode === "external_partner") {
        await restMutate(
          "PATCH",
          "team_links",
          { id: `eq.${editId}` },
          {
            teammate_label: validated.payload.teammate_label,
            imported_stats_json: validated.payload.imported_stats_json,
            updated_at: nowIso,
          },
        );
        setBanner("Updated external partner stats.", "info");
      } else {
        await restMutate(
          "POST",
          "team_links",
          {},
          { ...validated.payload, owner_user_id: session.user_id, updated_at: nowIso },
        );
        setBanner(
          mode === "user_invite"
            ? "Teammate invitation sent (pending partner approval)."
            : "External partner added cleanly.",
          "info",
        );
      }
      teamForm.reset();
      if (teamEditIdInput) teamEditIdInput.value = "";
      if (cancelTeamEditBtn) cancelTeamEditBtn.hidden = true;
      syncTeamModeVisibility();
      await loadAllData();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  loadSessionFromStorage();
  if (session.access_token) {
    showSignedInUI();
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  initMatrixPage();
}
