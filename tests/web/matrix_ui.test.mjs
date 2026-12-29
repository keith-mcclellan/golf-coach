import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const WEB_DIR = path.join(REPO_ROOT, "web");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");

async function loadMatrixModule() {
  return await import("../../web/matrix/matrix.js");
}

test("computeBagGappingRows: excludes exclude_reason and reduced_accuracy, enforces latest equipment_revision_date epoch, applies Today's Gear offset, flags LandAngle < 45° (except Driver/Wood), sorts descending, and emits gap/overlap alerts", async () => {
  const { computeBagGappingRows } = await loadMatrixModule();

  const clubSpecs = [
    { club_name: "Driver", club_category: "driver", equipment_revision_date: "2026-01-01" },
    { club_name: "7 Iron", club_category: "iron", equipment_revision_date: "2026-01-01" },
    // Newer revision date for 7 Iron must supersede older spec
    { club_name: "7 Iron", club_category: "iron", equipment_revision_date: "2026-03-01" },
    { club_name: "8 Iron", club_category: "iron", equipment_revision_date: "2026-01-01" },
    { club_name: "PW", club_category: "wedge", equipment_revision_date: "2026-01-01" },
  ];

  const shots = [
    // Driver: low land angle (38°) must NOT trigger green_holding_alert
    { club_name: "Driver", carry_yds: 245, total_yds: 268, land_angle_deg: 37, smash_factor: 1.48, exclude_reason: null, reduced_accuracy: false, created_at: "2026-04-01T12:00:00Z" },
    { club_name: "Driver", carry_yds: 250, total_yds: 274, land_angle_deg: 38, smash_factor: 1.49, exclude_reason: null, reduced_accuracy: false, created_at: "2026-04-01T12:02:00Z" },
    { club_name: "Driver", carry_yds: 255, total_yds: 280, land_angle_deg: 39, smash_factor: 1.50, exclude_reason: null, reduced_accuracy: false, created_at: "2026-04-01T12:04:00Z" },
    // Excluded shots must never affect stats
    { club_name: "Driver", carry_yds: 310, total_yds: 340, land_angle_deg: 30, smash_factor: 1.52, exclude_reason: "speed_training", reduced_accuracy: false, created_at: "2026-04-01T12:05:00Z" },
    { club_name: "Driver", carry_yds: 190, total_yds: 210, land_angle_deg: 25, smash_factor: 1.30, exclude_reason: null, reduced_accuracy: true, created_at: "2026-04-01T12:06:00Z" },

    // 7 Iron: shot BEFORE 2026-03-01 epoch MUST be ignored!
    { club_name: "7 Iron", carry_yds: 120, total_yds: 130, land_angle_deg: 35, smash_factor: 1.25, exclude_reason: null, reduced_accuracy: false, created_at: "2026-02-15T12:00:00Z" },
    // 7 Iron post-epoch: median carry 160, land angle 42° (< 45° -> green_holding_alert = true!)
    { club_name: "7 Iron", carry_yds: 156, total_yds: 166, land_angle_deg: 41, smash_factor: 1.35, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-10T12:00:00Z" },
    { club_name: "7 Iron", carry_yds: 160, total_yds: 170, land_angle_deg: 42, smash_factor: 1.37, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-10T12:01:00Z" },
    { club_name: "7 Iron", carry_yds: 164, total_yds: 174, land_angle_deg: 43, smash_factor: 1.38, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-10T12:02:00Z" },
    { club_name: "7 Iron", carry_yds: 110, total_yds: 118, land_angle_deg: 32, smash_factor: 1.20, exclude_reason: "guest_shot", reduced_accuracy: false, created_at: "2026-03-10T12:03:00Z" },

    // 8 Iron: median carry 155 (gap from 7 Iron = 5 yds -> overlap < 7 yds!) and land angle 47° (>= 45 -> false)
    { club_name: "8 Iron", carry_yds: 151, total_yds: 158, land_angle_deg: 46, smash_factor: 1.32, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:00:00Z" },
    { club_name: "8 Iron", carry_yds: 155, total_yds: 162, land_angle_deg: 47, smash_factor: 1.33, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:01:00Z" },
    { club_name: "8 Iron", carry_yds: 159, total_yds: 166, land_angle_deg: 48, smash_factor: 1.34, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:02:00Z" },

    // PW: median carry 130 (gap from 8 Iron = 25 yds -> large gap > 15 yds!)
    { club_name: "PW", carry_yds: 126, total_yds: 130, land_angle_deg: 50, smash_factor: 1.24, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:10:00Z" },
    { club_name: "PW", carry_yds: 130, total_yds: 134, land_angle_deg: 51, smash_factor: 1.25, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:11:00Z" },
    { club_name: "PW", carry_yds: 134, total_yds: 138, land_angle_deg: 52, smash_factor: 1.26, exclude_reason: null, reduced_accuracy: false, created_at: "2026-03-12T12:12:00Z" },
  ];

  // Test with Today's Gear offset = -5 yds
  const result = computeBagGappingRows(shots, clubSpecs, -5);
  assert.equal(result.today_gear_offset_yds, -5);
  assert.equal(result.rows.length, 4);

  // Descending order by median_carry_yds
  assert.deepEqual(
    result.rows.map((r) => r.club_name),
    ["Driver", "7 Iron", "8 Iron", "PW"],
  );

  // Exact stats for Driver (245/250/255 shifted by -5 => 240/245/250; P25=242.5, P50=245, P75=247.5)
  const driver = result.rows[0];
  assert.equal(driver.shot_count, 3);
  assert.equal(driver.p25_carry_yds, 242.5);
  assert.equal(driver.median_carry_yds, 245);
  assert.equal(driver.p75_carry_yds, 247.5);
  assert.equal(driver.median_total_yds, 269);
  assert.equal(driver.median_land_angle_deg, 38);
  assert.equal(driver.green_holding_alert, false);

  // Exact stats for 7 Iron (epoch excluded Feb shot, guest_shot excluded; 156/160/164 - 5 => 151/155/159)
  const iron7 = result.rows[1];
  assert.equal(iron7.shot_count, 3);
  assert.equal(iron7.p25_carry_yds, 153);
  assert.equal(iron7.median_carry_yds, 155);
  assert.equal(iron7.p75_carry_yds, 157);
  assert.equal(iron7.median_total_yds, 165);
  assert.equal(iron7.median_land_angle_deg, 42);
  assert.equal(iron7.green_holding_alert, true);

  // Exact stats for 8 Iron (151/155/159 - 5 => 146/150/154)
  const iron8 = result.rows[2];
  assert.equal(iron8.shot_count, 3);
  assert.equal(iron8.median_carry_yds, 150);
  assert.equal(iron8.median_land_angle_deg, 47);
  assert.equal(iron8.green_holding_alert, false);

  // Exact stats for PW (126/130/134 - 5 => 121/125/129)
  const pw = result.rows[3];
  assert.equal(pw.shot_count, 3);
  assert.equal(pw.median_carry_yds, 125);
  assert.equal(pw.green_holding_alert, false);

  // Alerts: Driver -> 7 Iron (90 yds large gap), 7 Iron -> 8 Iron (5 yds overlap), 8 Iron -> PW (25 yds large gap)
  assert.equal(result.gapping_alerts.length, 3);
  assert.match(result.gapping_alerts[0], /Large gap \(90 yds\) between Driver and 7 Iron/);
  assert.match(result.gapping_alerts[1], /Club overlap \(5 yds\) between 7 Iron and 8 Iron/);
  assert.match(result.gapping_alerts[2], /Large gap \(25 yds\) between 8 Iron and PW/);
});

test("computeFeelCueRetentionStatus: enforces exact 48.0h cold-start window (47.9h blocked vs 48.0h/48.1h ready)", async () => {
  const { computeFeelCueRetentionStatus } = await loadMatrixModule();

  const baseMs = Date.parse("2026-04-01T00:00:00.000Z");
  const cue = { id: "cue-1", entry_type: "feel_cue", first_tested_at: "2026-04-01T00:00:00.000Z" };

  const blocked = computeFeelCueRetentionStatus(cue, baseMs + 47.9 * 3600 * 1000);
  assert.equal(blocked.hoursElapsed, 47.9);
  assert.equal(blocked.remainingHours, 0.1);
  assert.equal(blocked.readyForKeeper48h, false);

  const exact = computeFeelCueRetentionStatus(cue, baseMs + 48.0 * 3600 * 1000);
  assert.equal(exact.hoursElapsed, 48);
  assert.equal(exact.remainingHours, 0);
  assert.equal(exact.readyForKeeper48h, true);

  const ready = computeFeelCueRetentionStatus(cue, baseMs + 48.1 * 3600 * 1000);
  assert.equal(ready.hoursElapsed, 48.1);
  assert.equal(ready.remainingHours, 0);
  assert.equal(ready.readyForKeeper48h, true);

  const missing = computeFeelCueRetentionStatus({ entry_type: "feel_cue" }, baseMs + 72 * 3600 * 1000);
  assert.equal(missing.hoursElapsed, 0);
  assert.equal(missing.remainingHours, 48);
  assert.equal(missing.readyForKeeper48h, false);
});

test("validateTeamLinkInput: validates registered UUID invite, blocks self-link & invalid UUID, validates numeric external partner JSON", async () => {
  const { validateTeamLinkInput } = await loadMatrixModule();

  const me = "11111111-2222-4333-8444-555555555555";
  const partner = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  // Valid registered golfer invite (starts pending)
  const validInvite = validateTeamLinkInput({
    mode: "user_invite",
    teammateUserId: partner.toUpperCase(),
    teammateLabel: "League Partner",
    currentUserId: me,
  });
  assert.equal(validInvite.valid, true);
  assert.deepEqual(validInvite.payload, {
    teammate_user_id: partner,
    teammate_label: "League Partner",
    imported_stats_json: {},
    share_scope: "aggregated_stats_only",
    status: "pending",
  });

  // Self-link rejected
  const selfLink = validateTeamLinkInput({
    mode: "user_invite",
    teammateUserId: me,
    teammateLabel: "Self",
    currentUserId: me,
  });
  assert.equal(selfLink.valid, false);
  assert.match(selfLink.error, /yourself/i);

  // Malformed UUID rejected
  const badUuid = validateTeamLinkInput({
    mode: "user_invite",
    teammateUserId: "not-a-uuid",
    teammateLabel: "Partner",
    currentUserId: me,
  });
  assert.equal(badUuid.valid, false);
  assert.match(badUuid.error, /UUID/i);

  // Valid external partner with strictly numeric club stats (starts active, teammate_user_id: null)
  const validExternal = validateTeamLinkInput({
    mode: "external_partner",
    teammateLabel: "Scramble Partner A",
    importedStatsText: JSON.stringify({
      Driver: { median_carry_yds: 255, p25_carry_yds: 245, p75_carry_yds: 265 },
      "7 Iron": { median_carry_yds: 162, median_land_angle_deg: 46.5 },
    }),
  });
  assert.equal(validExternal.valid, true);
  assert.equal(validExternal.payload.teammate_user_id, null);
  assert.equal(validExternal.payload.status, "active");
  assert.equal(validExternal.payload.share_scope, "aggregated_stats_only");
  assert.deepEqual(validExternal.payload.imported_stats_json, {
    Driver: { median_carry_yds: 255, p25_carry_yds: 245, p75_carry_yds: 265 },
    "7 Iron": { median_carry_yds: 162, median_land_angle_deg: 46.5 },
  });

  // External partner with string/XSS/non-numeric payload rejected
  const dirtyExternal = validateTeamLinkInput({
    mode: "external_partner",
    teammateLabel: "Bad Stats",
    importedStatsText: JSON.stringify({
      Driver: { note: "<script>alert(1)</script>" },
    }),
  });
  assert.equal(dirtyExternal.valid, false);
  assert.match(dirtyExternal.error, /numeric/i);

  // External partner with invalid JSON rejected
  const badJson = validateTeamLinkInput({
    mode: "external_partner",
    teammateLabel: "Bad JSON",
    importedStatsText: "{broken",
  });
  assert.equal(badJson.valid, false);
  assert.match(badJson.error, /JSON/i);
});

test("buildFocusRulesPayload: normalizes maxCues bounds, trims strings, and deduplicates bannedTopicsCsv", async () => {
  const { buildFocusRulesPayload } = await loadMatrixModule();

  const payload = buildFocusRulesPayload({
    maxCues: 3,
    lockedDrillFocus: "  Gate drill for low-point control  ",
    coachOverrideNotes: "Keep ball flight window medium.\u0007",
    bannedTopicsCsv: "Grip change, early extension, grip change, , Swing plane overhaul ",
  });

  assert.deepEqual(payload, {
    max_cues: 3,
    locked_drill_focus: "Gate drill for low-point control",
    coach_override_notes: "Keep ball flight window medium.",
    banned_topics: ["Grip change", "early extension", "Swing plane overhaul"],
  });

  const clampedHigh = buildFocusRulesPayload({ maxCues: 99, lockedDrillFocus: "", coachOverrideNotes: "", bannedTopicsCsv: "" });
  assert.equal(clampedHigh.max_cues, 5);
  assert.deepEqual(clampedHigh.banned_topics, []);

  const clampedLow = buildFocusRulesPayload({ maxCues: 0, lockedDrillFocus: "", coachOverrideNotes: "", bannedTopicsCsv: "" });
  assert.equal(clampedLow.max_cues, 1);
});

test("HTML, CSP, Modern Web Guidance, and Pages workflow safety across web/index.html, web/matrix/index.html, web/view/index.html, and web/styles.css", () => {
  const rootHtml = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  const matrixHtml = fs.readFileSync(path.join(WEB_DIR, "matrix/index.html"), "utf8");
  const viewHtml = fs.readFileSync(path.join(WEB_DIR, "view/index.html"), "utf8");
  const css = fs.readFileSync(path.join(WEB_DIR, "styles.css"), "utf8");
  const pagesYml = fs.readFileSync(path.join(WORKFLOWS_DIR, "pages.yml"), "utf8");

  // Navigation links in web/index.html
  assert.match(rootHtml, /href=["']\.\/matrix\/["']/);
  assert.match(rootHtml, /href=["']\.\/view\/["']/);
  assert.match(rootHtml, /href=["']\.\/oauth\/consent\/["']/);

  // Strict zero inline event handlers or inline <script> blocks across new HTML pages
  for (const [label, html] of [
    ["web/index.html", rootHtml],
    ["web/matrix/index.html", matrixHtml],
    ["web/view/index.html", viewHtml],
  ]) {
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `Inline event handler forbidden in ${label}`);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `Inline <script> block forbidden in ${label}`);
    assert.match(html, /class=["'][^"']*skip-link[^"']*["']/i, `Skip link required in ${label}`);
    assert.match(html, /<main[^>]+id=["']main-content["']/i, `Main landmark id="main-content" required in ${label}`);
    const h1Count = (html.match(/<h1\b/gi) || []).length;
    assert.ok(h1Count >= 1, `Expected <h1> in ${label}`);
  }

  // Matrix page specific Modern Web Guidance & a11y checks
  assert.match(matrixHtml, /role=["']tablist["']/);
  assert.equal((matrixHtml.match(/role=["']tab["']/g) || []).length, 5, "Matrix must define exactly 5 tabs");
  assert.equal((matrixHtml.match(/role=["']tabpanel["']/g) || []).length, 5, "Matrix must define exactly 5 tabpanels");
  assert.match(matrixHtml, /hidden=["']until-found["']/);
  assert.match(matrixHtml, /class=["'][^"']*table-wrapper[^"']*["'][^>]*tabindex=["']0["'][^>]*role=["']region["']/i);
  assert.match(matrixHtml, /<caption\b/i);
  assert.match(matrixHtml, /scope=["']col["']/);
  assert.match(matrixHtml, /autocomplete=["']username["']/);
  assert.match(matrixHtml, /autocomplete=["']current-password["']/);
  assert.match(matrixHtml, /aria-live=["']polite["']/);
  assert.match(matrixHtml, /<dialog\b/i);
  assert.doesNotMatch(matrixHtml, /role=["']dialog["']|aria-modal=/i, "Native <dialog> must not set role=dialog or aria-modal");
  assert.match(matrixHtml, /<button[^>]*autofocus[^>]*>/i, "Confirmation dialog safe Cancel button must have autofocus");

  // Matrix CSP check
  const matrixCsp = matrixHtml.match(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]+content="([^"]+)"/i)?.[1] ?? "";
  assert.match(matrixCsp, /connect-src 'self' https:\/\/agqjpytysbszxbidloen\.supabase\.co/);
  assert.match(matrixCsp, /object-src 'none'/);
  assert.match(matrixCsp, /base-uri 'none'/);
  assert.doesNotMatch(matrixCsp, /unsafe-inline|unsafe-eval/i);

  // View page CSP check (must allow TrackMan CORS, Azure Blob MP4, MediaPipe CDN/WASM, and Supabase Storage)
  const viewCsp = viewHtml.match(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]+content="([^"]+)"/i)?.[1] ?? "";
  assert.match(viewCsp, /script-src 'self' https:\/\/cdn\.jsdelivr\.net 'wasm-unsafe-eval'/);
  assert.match(viewCsp, /media-src 'self' blob: https:\/\/tmgolffiles\.blob\.core\.windows\.net/);
  assert.match(viewCsp, /connect-src 'self' https:\/\/agqjpytysbszxbidloen\.supabase\.co https:\/\/golf-player-activities\.trackmangolf\.com https:\/\/tmgolffiles\.blob\.core\.windows\.net https:\/\/cdn\.jsdelivr\.net https:\/\/storage\.googleapis\.com blob: data:/);
  assert.match(viewCsp, /worker-src 'self' blob:/);
  assert.match(viewCsp, /object-src 'none'/);
  assert.match(viewCsp, /base-uri 'none'/);
  assert.doesNotMatch(viewCsp, /'unsafe-inline'|'unsafe-eval'/i);

  // CSS Modern Web Guidance checks
  assert.match(css, /container-type:\s*inline-size/i);
  assert.match(css, /@container\s*\(width\s*<\s*600px\)/i);
  assert.match(css, /dialog:modal[\s\S]*?overscroll-behavior:\s*contain/i);
  assert.match(css, /dialog::backdrop[\s\S]*?overscroll-behavior:\s*contain/i);
  assert.match(css, /border-block-end:\s*3px\s+solid/i);
  assert.doesNotMatch(css, /(?<!user-):invalid\b/, "Must never use raw :invalid");

  // Pages workflow must rewrite across ALL web/**/*.html WITHOUT clobbering extra origins in /view/index.html
  assert.match(pagesYml, /rglob\(["']\*\.html["']\)/);
  const simulatedOrigin = "https://customproject.supabase.co";
  const rewrittenViewCsp = viewCsp
    .replace(/(connect-src\s+'self'\s+)https:\/\/[^\s;"']+/, `$1${simulatedOrigin}`)
    .replace(/(img-src\s+[^;"]*?)https:\/\/[a-z0-9-]+\.supabase\.co/, `$1${simulatedOrigin}`);
  assert.match(rewrittenViewCsp, /connect-src 'self' https:\/\/customproject\.supabase\.co https:\/\/golf-player-activities\.trackmangolf\.com/);
  assert.match(rewrittenViewCsp, /img-src 'self' data: blob: https:\/\/customproject\.supabase\.co https:\/\/tmgolffiles\.blob\.core\.windows\.net/);
});
