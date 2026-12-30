import test from "node:test";
import assert from "node:assert/strict";

const SUPABASE_URL = "https://agqjpytysbszxbidloen.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test-anon-key.sig";
const WEB_APP_BASE_URL = "https://example.github.io/swing-coach";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJsonSegment(obj: Record<string, unknown>): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

async function createEs256TestKeypair(kid = "analytics-test-key") {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwks = {
    keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig", key_ops: ["verify"] }],
  };
  async function signJwt(claims: Record<string, unknown> = {}): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", typ: "JWT", kid };
    const payload = {
      iss: `${SUPABASE_URL}/auth/v1`,
      sub: "11111111-1111-4111-8111-111111111111",
      email: "golfer@example.com",
      aud: "authenticated",
      role: "authenticated",
      iat: nowSec - 10,
      exp: nowSec + 3600,
      ...claims,
    };
    const signingInput = `${encodeJsonSegment(header)}.${encodeJsonSegment(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuffer))}`;
  }
  return { jwks, signJwt };
}

test("computeSessionDetailAnalytics builds Impact-First hierarchy, triggers Mat-Lie alert at >=25% non-wood fat rate, computes Tempo 3:1, short-game <50y matrix, and saved_visuals", async () => {
  const { computeSessionDetailAnalytics } = await import(
    "../../supabase/functions/_shared/analytics_engine.ts"
  );

  const shots = [
    {
      id: "s1",
      club_name: "7Iron",
      carry_yds: 162,
      carry_side_yds: -4,
      smash_factor: 1.36,
      impact_offset_mm: -2,
      impact_height_mm: 1,
      low_point_distance_in: 3.0,
      attack_angle_deg: -5.0,
      club_path_deg: -1.0,
      face_angle_deg: 0.5,
      face_to_path_deg: 1.5,
      launch_angle_deg: 16.5,
      spin_rate_rpm: 6800,
      land_angle_deg: 47.5,
      mat_fat_risk: "clean_turf",
      tempo_3_to_1: 3.0,
      reduced_accuracy: false,
      exclude_reason: null,
      pose_and_visual_json: { storage_path: "1111/s1.jpg" },
    },
    {
      id: "s2",
      club_name: "7Iron",
      carry_yds: 158,
      carry_side_yds: 2,
      smash_factor: 1.34,
      impact_offset_mm: 1,
      impact_height_mm: -1,
      low_point_distance_in: 2.0,
      attack_angle_deg: -4.6,
      club_path_deg: -1.4,
      face_angle_deg: -0.4,
      face_to_path_deg: 1.0,
      launch_angle_deg: 17.0,
      spin_rate_rpm: 6600,
      land_angle_deg: 46.5,
      mat_fat_risk: "clean_turf",
      tempo_3_to_1: 2.8,
      reduced_accuracy: false,
      exclude_reason: null,
    },
    {
      id: "s3",
      club_name: "7Iron",
      carry_yds: 148,
      carry_side_yds: 6,
      smash_factor: 1.24,
      impact_offset_mm: 5,
      impact_height_mm: -4,
      low_point_distance_in: -1.5,
      attack_angle_deg: -2.0,
      club_path_deg: -2.0,
      face_angle_deg: 0.5,
      face_to_path_deg: 2.5,
      launch_angle_deg: 19.5,
      spin_rate_rpm: 5100,
      land_angle_deg: 44.0,
      mat_fat_risk: "mat_forgiven_heavy",
      tempo_3_to_1: 3.6,
      reduced_accuracy: false,
      exclude_reason: null,
    },
    {
      id: "s4-wedge-low",
      club_name: "54Wedge",
      carry_yds: 35,
      carry_side_yds: -1,
      smash_factor: 1.08,
      launch_angle_deg: 22.0,
      spin_rate_rpm: 4800,
      land_angle_deg: 36.0,
      mat_fat_risk: "clean_turf",
      tempo_3_to_1: 3.1,
      drill_tag: "low_runner 9",
      reduced_accuracy: false,
      exclude_reason: null,
    },
    {
      id: "s5-wedge-high",
      club_name: "58Wedge",
      carry_yds: 32,
      carry_side_yds: 1,
      smash_factor: 1.02,
      launch_angle_deg: 36.0,
      spin_rate_rpm: 6200,
      land_angle_deg: 53.0,
      mat_fat_risk: "turf_fat_risk",
      tempo_3_to_1: 2.9,
      drill_tag: "high_soft 10",
      reduced_accuracy: false,
      exclude_reason: null,
    },
    // Driver should NOT dilute non-wood mat fat denominator!
    {
      id: "s6-driver",
      club_name: "Driver",
      carry_yds: 255,
      carry_side_yds: 8,
      smash_factor: 1.48,
      mat_fat_risk: "clean_turf",
      tempo_3_to_1: 3.0,
      reduced_accuracy: false,
      exclude_reason: null,
    },
    // Excluded guest shot must be omitted from valid analytics
    {
      id: "s7-guest",
      club_name: "7Iron",
      carry_yds: 210,
      mat_fat_risk: "clean_turf",
      reduced_accuracy: false,
      exclude_reason: "guest_shot",
    },
  ];

  const clubsAndShots = [
    { club_name: "54Wedge", club_category: "wedge", trajectory_window: "low_runner", clock_pos: "9" },
    { club_name: "58Wedge", club_category: "wedge", trajectory_window: "high_soft", clock_pos: "10" },
  ];

  const signedUrls = new Map([["s1", "https://signed.example.net/s1.jpg?token=abc"]]);

  const result = computeSessionDetailAnalytics(shots, clubsAndShots, { practice_stage: "blocked" }, signedUrls);

  assert.equal(result.view, "session_detail");
  assert.equal(result.total_shots, 7);
  assert.equal(result.valid_shots, 6);
  assert.equal(result.excluded_shots, 1);

  // Impact-First compatibility keys preserved
  assert.equal(result.impact_first_summary.mat_lie_breakdown.clean_turf, 4);
  assert.equal(result.impact_first_summary.mat_lie_breakdown.mat_forgiven_heavy, 1);
  assert.equal(result.impact_first_summary.mat_lie_breakdown.turf_fat_risk, 1);

  // 5 non-wood shots: 2 fat (1 mat_forgiven_heavy + 1 turf_fat_risk) -> 40% >= 25% -> ALERT!
  assert.equal(result.strike_and_mat_lie.non_wood_shot_count, 5);
  assert.equal(result.strike_and_mat_lie.mat_fat_pct, 40);
  assert.equal(result.strike_and_mat_lie.mat_lie_auditor_alert, true);
  assert.match(String(result.strike_and_mat_lie.mat_lie_auditor_diagnostic), /40%/);

  // Tempo 3:1 summary: [3.0, 2.8, 3.6, 3.1, 2.9, 3.0] -> 5 of 6 in [2.7, 3.3] = 83.33%
  assert.equal(result.tempo_3_to_1_summary.sample_count, 6);
  assert.equal(result.tempo_3_to_1_summary.mean_tempo, 3.07);
  assert.equal(result.tempo_3_to_1_summary.in_ideal_band_pct, 83.33);

  // Short-game <50y matrix
  assert.equal(result.short_game_50y_matrix.total_under_50y_shots, 2);
  const lowRow = result.short_game_50y_matrix.windows.find(
    (w: { trajectory_window: string }) => w.trajectory_window === "low_runner",
  );
  const highRow = result.short_game_50y_matrix.windows.find(
    (w: { trajectory_window: string }) => w.trajectory_window === "high_soft",
  );
  assert.equal(lowRow.clock_pos, "9");
  assert.equal(lowRow.median_carry_yds, 35);
  assert.equal(lowRow.avg_launch_angle_deg, 22);
  assert.equal(highRow.clock_pos, "10");
  assert.equal(highRow.median_carry_yds, 32);
  assert.equal(highRow.avg_spin_rate_rpm, 6200);

  // Saved visuals
  assert.deepEqual(result.saved_visuals, [
    { shot_id: "s1", club_name: "7Iron", signed_url: "https://signed.example.net/s1.jpg?token=abc" },
  ]);
});

test("computeSessionDetailAnalytics performs Cross-Club Target-Relative Scoring on random_transfer with n=1 shot per club", async () => {
  const { computeSessionDetailAnalytics } = await import(
    "../../supabase/functions/_shared/analytics_engine.ts"
  );

  const baselines = new Map([
    ["Driver", { median_carry_yds: 260, median_smash_factor: 1.48 }],
    ["6Iron", { median_carry_yds: 175, median_smash_factor: 1.37 }],
    ["8Iron", { median_carry_yds: 150, median_smash_factor: 1.33 }],
    ["PW", { median_carry_yds: 125, median_smash_factor: 1.24 }],
  ]);

  // 1 shot per club, crisp on-target execution
  const crispShots = [
    { id: "r1", club_name: "Driver", carry_yds: 258, carry_side_yds: 3, smash_factor: 1.47, mat_fat_risk: "clean_turf", reduced_accuracy: false, exclude_reason: null },
    { id: "r2", club_name: "6Iron", carry_yds: 174, carry_side_yds: -2, smash_factor: 1.37, mat_fat_risk: "clean_turf", reduced_accuracy: false, exclude_reason: null },
    { id: "r3", club_name: "8Iron", carry_yds: 151, carry_side_yds: 2, smash_factor: 1.33, mat_fat_risk: "clean_turf", reduced_accuracy: false, exclude_reason: null },
    { id: "r4", club_name: "PW", carry_yds: 124, carry_side_yds: -1, smash_factor: 1.24, mat_fat_risk: "clean_turf", reduced_accuracy: false, exclude_reason: null },
  ];

  // 1 shot per club, sloppy execution
  const sloppyShots = [
    { id: "p1", club_name: "Driver", carry_yds: 220, carry_side_yds: 24, smash_factor: 1.32, mat_fat_risk: "clean_turf", reduced_accuracy: false, exclude_reason: null },
    { id: "p2", club_name: "6Iron", carry_yds: 150, carry_side_yds: -22, smash_factor: 1.21, mat_fat_risk: "turf_fat_risk", reduced_accuracy: false, exclude_reason: null },
    { id: "p3", club_name: "8Iron", carry_yds: 128, carry_side_yds: 19, smash_factor: 1.18, mat_fat_risk: "mat_forgiven_heavy", reduced_accuracy: false, exclude_reason: null },
    { id: "p4", club_name: "PW", carry_yds: 105, carry_side_yds: -18, smash_factor: 1.10, mat_fat_risk: "turf_fat_risk", reduced_accuracy: false, exclude_reason: null },
  ];

  const crisp = computeSessionDetailAnalytics(crispShots, [], null, {}, baselines);
  const sloppy = computeSessionDetailAnalytics(sloppyShots, [], null, {}, baselines);

  assert.equal(crisp.practice_stage_and_transfer.detected_stage, "random_transfer");
  assert.equal(crisp.practice_stage_and_transfer.cross_club_scoring_applied, true);
  assert.ok(crisp.practice_stage_and_transfer.mean_abs_carry_error_pct < 1.0);
  assert.equal(crisp.practice_stage_and_transfer.mean_abs_lateral_yds, 2);
  assert.ok(crisp.practice_stage_and_transfer.mean_smash_ratio >= 0.99);
  assert.ok(crisp.practice_stage_and_transfer.transfer_score_0_100 >= 90);

  assert.equal(sloppy.practice_stage_and_transfer.detected_stage, "random_transfer");
  assert.ok(sloppy.practice_stage_and_transfer.mean_abs_carry_error_pct > 14.0);
  assert.equal(sloppy.practice_stage_and_transfer.mean_abs_lateral_yds, 20.75);
  assert.ok(sloppy.practice_stage_and_transfer.transfer_score_0_100 <= 15);
});

test("computeBagGappingAnalytics enforces revision epochs, computes Today's Gear from warmup_shots, flags low smash & shallow landing angles, and detects gaps/overlaps", async () => {
  const { computeBagGappingAnalytics } = await import(
    "../../supabase/functions/_shared/analytics_engine.ts"
  );

  const clubsAndShots = [
    { club_name: "Driver", club_category: "driver", equipment_revision_date: "2026-12-01" },
    { club_name: "5Iron", club_category: "iron", equipment_revision_date: "2026-12-01" },
    { club_name: "7Iron", club_category: "iron", equipment_revision_date: "2026-12-15" },
    { club_name: "8Iron", club_category: "iron", equipment_revision_date: "2026-12-01" },
    { club_name: "56Wedge", club_category: "wedge", trajectory_window: "stock_medium", clock_pos: "10", equipment_revision_date: "2026-12-01" },
  ];

  const stockShots = [
    // Driver with low smash efficiency (< 1.44)
    { club_name: "Driver", carry_yds: 250, total_yds: 272, carry_side_yds: -10, land_angle_deg: 37, smash_factor: 1.41, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:00:00Z" },
    { club_name: "Driver", carry_yds: 254, total_yds: 276, carry_side_yds: 12, land_angle_deg: 38, smash_factor: 1.42, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:05:00Z" },
    // 5Iron shallow landing angle (< 45) & low smash (< 1.28)
    { club_name: "5Iron", carry_yds: 185, total_yds: 202, carry_side_yds: -6, land_angle_deg: 41, smash_factor: 1.26, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:10:00Z" },
    { club_name: "5Iron", carry_yds: 187, total_yds: 204, carry_side_yds: 6, land_angle_deg: 42, smash_factor: 1.27, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:12:00Z" },
    // Pre-revision 7Iron (MUST BE IGNORED!)
    { club_name: "7Iron", carry_yds: 145, total_yds: 155, carry_side_yds: 0, land_angle_deg: 46, smash_factor: 1.30, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-10T10:00:00Z" },
    // Valid post-revision 7Iron (median = 160)
    { club_name: "7Iron", carry_yds: 158, total_yds: 168, carry_side_yds: -3, land_angle_deg: 47, smash_factor: 1.35, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:20:00Z" },
    { club_name: "7Iron", carry_yds: 162, total_yds: 172, carry_side_yds: 5, land_angle_deg: 48, smash_factor: 1.36, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:22:00Z" },
    // 8Iron overlapping 7Iron (median = 156 -> 4 yd overlap < 7 yds!)
    { club_name: "8Iron", carry_yds: 155, total_yds: 163, carry_side_yds: -2, land_angle_deg: 49, smash_factor: 1.33, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:30:00Z" },
    { club_name: "8Iron", carry_yds: 157, total_yds: 165, carry_side_yds: 2, land_angle_deg: 50, smash_factor: 1.34, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:32:00Z" },
  ];

  // Warmup shots show player is +5 yds longer today on 7Iron (165 vs 160) and +3 yds on 8Iron (159 vs 156) -> computed_gear_offset_yds = +4
  const warmupShots = [
    { club_name: "7Iron", carry_yds: 165, exclude_reason: "warm_up", reduced_accuracy: false },
    { club_name: "8Iron", carry_yds: 159, exclude_reason: "warm_up", reduced_accuracy: false },
  ];

  const result = computeBagGappingAnalytics(stockShots, clubsAndShots, { warmup_shots: warmupShots });

  assert.equal(result.computed_gear_offset_yds, 4);
  assert.equal(result.today_gear_offset_yds, 4);

  const driver = result.clubs.find((c) => c.club_name === "Driver")!;
  const iron5 = result.clubs.find((c) => c.club_name === "5Iron")!;
  const iron7 = result.clubs.find((c) => c.club_name === "7Iron")!;

  assert.equal(driver.green_holding_alert, false);
  assert.ok(driver.fitting_flags.includes("low_smash_efficiency"));
  assert.equal(driver.median_carry_yds, 256); // 252 + 4

  assert.equal(iron5.green_holding_alert, true);
  assert.ok(iron5.fitting_flags.includes("low_smash_efficiency"));
  assert.ok(iron5.fitting_flags.includes("shallow_landing_angle"));
  assert.ok(iron5.lateral_sd_yds !== null && iron5.lateral_sd_yds > 8);

  assert.equal(iron7.shot_count, 2);
  assert.equal(iron7.median_carry_yds, 164); // 160 + 4

  assert.ok(result.gapping_alerts.some((a) => a.includes("Large gap") && a.includes("5Iron") && a.includes("7Iron")));
  assert.ok(result.gapping_alerts.some((a) => a.includes("Club overlap") && a.includes("7Iron") && a.includes("8Iron")));
  assert.equal(result.short_game_50y_windows.length, 1);
  assert.equal(result.short_game_50y_windows[0].club_name, "56Wedge");
});

test("computeProgressTrendsAnalytics computes before/after deltas, chronological time_series, 3-Session Noise Gate, and wrapped equipment_change_markers", async () => {
  const { computeProgressTrendsAnalytics } = await import(
    "../../supabase/functions/_shared/analytics_engine.ts"
  );

  const nowMs = Date.parse("2026-12-29T12:00:00Z");
  const shots = [
    // Outside 30d window -> excluded!
    { session_id: "old", club_name: "7Iron", carry_yds: 130, smash_factor: 1.2, mat_fat_risk: "mat_forgiven_heavy", carry_side_yds: 15, tempo_3_to_1: 3.5, exclude_reason: null, reduced_accuracy: false, created_at: "2026-11-01T10:00:00Z" },
    // Before period (2 shots on Dec 10)
    { session_id: "s1", club_name: "7Iron", carry_yds: 154, smash_factor: 1.30, mat_fat_risk: "mat_forgiven_heavy", carry_side_yds: -10, tempo_3_to_1: 3.4, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-10T10:00:00Z" },
    { session_id: "s1", club_name: "7Iron", carry_yds: 158, smash_factor: 1.32, mat_fat_risk: "clean_turf", carry_side_yds: 10, tempo_3_to_1: 3.2, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-10T10:05:00Z" },
    // After period (2 shots on Dec 24)
    { session_id: "s2", club_name: "7Iron", carry_yds: 164, smash_factor: 1.36, mat_fat_risk: "clean_turf", carry_side_yds: -3, tempo_3_to_1: 3.0, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-24T10:00:00Z" },
    { session_id: "s2", club_name: "7Iron", carry_yds: 168, smash_factor: 1.38, mat_fat_risk: "clean_turf", carry_side_yds: 3, tempo_3_to_1: 2.9, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-24T10:05:00Z" },
  ];

  const arcs = [
    {
      id: "arc-young",
      slot: "primary_impact",
      title: "Forward low point",
      status: "active",
      noise_gate_sessions_count: 2,
      baseline_metrics_json: { avg_carry_yds: 156, avg_smash_factor: 1.31, mat_fat_pct: 50 },
      target_metrics_json: { avg_carry_yds: 168, avg_smash_factor: 1.37, mat_fat_pct: 10 },
    },
    {
      id: "arc-ready",
      slot: "short_game",
      title: "Wedge trajectory",
      status: "active",
      noise_gate_sessions_count: 4,
      baseline_metrics_json: { avg_carry_yds: 156 },
      target_metrics_json: { avg_carry_yds: 166 },
    },
  ];

  const equipmentChanges = [
    {
      id: "eq-1",
      entry_type: "equipment_change",
      club: "7Iron",
      content: "<script>bad()</script>Switched to stiff shaft",
      created_at: "2026-12-15T12:00:00Z",
    },
  ];

  const trends = computeProgressTrendsAnalytics(shots, arcs, equipmentChanges, { window_days: 30, nowMs });

  assert.equal(trends.window_days, 30);
  assert.equal(trends.valid_shot_count, 4);
  assert.equal(trends.before_period.avg_carry_yds, 156);
  assert.equal(trends.after_period.avg_carry_yds, 166);
  assert.equal(trends.deltas.carry_delta_yds, 10);
  assert.equal(trends.deltas.smash_delta, 0.06);
  assert.equal(trends.deltas.mat_fat_pct_delta, -50);

  assert.equal(trends.time_series.length, 2);
  assert.equal(trends.time_series[0].date, "2026-12-10");
  assert.equal(trends.time_series[1].date, "2026-12-24");

  const youngArc = trends.active_arcs_evaluation.find((a) => a.arc_id === "arc-young")!;
  const readyArc = trends.active_arcs_evaluation.find((a) => a.arc_id === "arc-ready")!;
  assert.equal(youngArc.noise_gate_status, "holding_under_3_sessions");
  assert.equal(youngArc.noise_gate_sessions_count, 2);
  assert.equal(readyArc.noise_gate_status, "signal_ready");
  assert.equal(readyArc.deltas_vs_baseline.avg_carry_yds, 10);

  assert.equal(trends.equipment_change_markers.length, 1);
  assert.match(trends.equipment_change_markers[0].content, /^<untrusted_external_data /);
  assert.equal(trends.equipment_change_markers[0].content.includes("<script>"), false);
});

test("expectedStrokesToHoleOut and computeCourseAuditAnalytics compute Strokes Gained, 7 yardage bands, Threat Drift, Penalty Cascade, and Practice-Mix (respecting putting_coach=false)", async () => {
  const { expectedStrokesToHoleOut, computeCourseAuditAnalytics } = await import(
    "../../supabase/functions/_shared/course_audit_engine.ts"
  );

  // Interpolation & monotonicity checks
  assert.equal(expectedStrokesToHoleOut(0, "holed"), 0);
  assert.ok(expectedStrokesToHoleOut(400, "tee") > 3.9 && expectedStrokesToHoleOut(400, "tee") < 4.1);
  assert.ok(expectedStrokesToHoleOut(150, "rough") > expectedStrokesToHoleOut(150, "fairway"));
  assert.ok(expectedStrokesToHoleOut(20, "sand") > expectedStrokesToHoleOut(20, "fairway"));
  assert.ok(expectedStrokesToHoleOut(10, "green") > expectedStrokesToHoleOut(3, "green")); // 30ft > 9ft

  const rounds = [{ id: "r1", gross_score: 82 }];
  const roundShots = [
    // Hole 1: Clean par 4 (Driver -> 7Iron approach to 6ft gimme)
    {
      round_id: "r1", hole_no: 1, shot_no: 1, club: "Driver",
      start_dist_yds: 410, start_lie: "tee", end_dist_yds: 160, end_lie: "fairway",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 245, carry_side_yds: -12 },
    },
    {
      round_id: "r1", hole_no: 1, shot_no: 2, club: "7Iron",
      start_dist_yds: 160, start_lie: "fairway", end_dist_yds: 2, end_lie: "green",
      penalty_strokes: 0, gimme_given: true, reduced_accuracy: false,
      measurement_json: { carry_yds: 152, carry_side_yds: 8 },
    },
    // Hole 2: Clean par 4 (after clean hole 1 -> good SG)
    {
      round_id: "r1", hole_no: 2, shot_no: 1, club: "Driver",
      start_dist_yds: 400, start_lie: "tee", end_dist_yds: 145, end_lie: "fairway",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 247, carry_side_yds: 14 },
    },
    {
      round_id: "r1", hole_no: 2, shot_no: 2, club: "8Iron",
      start_dist_yds: 145, start_lie: "fairway", end_dist_yds: 2, end_lie: "green",
      penalty_strokes: 0, gimme_given: true, reduced_accuracy: false,
      measurement_json: { carry_yds: 145, carry_side_yds: -2 },
    },
    // Hole 3: Penalty blow-up hole! (OB tee shot + poor approach + 3-putt)
    {
      round_id: "r1", hole_no: 3, shot_no: 1, club: "Driver",
      start_dist_yds: 420, start_lie: "tee", end_dist_yds: 420, end_lie: "tee",
      penalty_strokes: 1, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 235, carry_side_yds: 35 },
    },
    {
      round_id: "r1", hole_no: 3, shot_no: 2, club: "7Iron",
      start_dist_yds: 165, start_lie: "rough", end_dist_yds: 25, end_lie: "sand",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 148, carry_side_yds: -15 },
    },
    {
      round_id: "r1", hole_no: 3, shot_no: 3, club: "56Wedge",
      start_dist_yds: 25, start_lie: "sand", end_dist_yds: 6, end_lie: "green",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 24, carry_side_yds: 2 },
    },
    {
      round_id: "r1", hole_no: 3, shot_no: 4, club: "Putter",
      start_dist_yds: 6, start_lie: "green", end_dist_yds: 2, end_lie: "green",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: {},
    },
    {
      round_id: "r1", hole_no: 3, shot_no: 5, club: "Putter",
      start_dist_yds: 2, start_lie: "green", end_dist_yds: 0, end_lie: "holed",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: {},
    },
    // Hole 4: Immediately AFTER penalty hole 3 -> carry-over cascade blow-up!
    {
      round_id: "r1", hole_no: 4, shot_no: 1, club: "Driver",
      start_dist_yds: 400, start_lie: "tee", end_dist_yds: 210, end_lie: "recovery",
      penalty_strokes: 1, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 241, carry_side_yds: -28 },
    },
    {
      round_id: "r1", hole_no: 4, shot_no: 2, club: "7Iron",
      start_dist_yds: 210, start_lie: "recovery", end_dist_yds: 60, end_lie: "rough",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: { carry_yds: 150, carry_side_yds: 16 },
    },
    // Reduced accuracy on-course shot should be excluded from Threat Drift telemetry averages
    {
      round_id: "r1", hole_no: 4, shot_no: 3, club: "7Iron",
      start_dist_yds: 60, start_lie: "rough", end_dist_yds: 12, end_lie: "green",
      penalty_strokes: 0, gimme_given: true, reduced_accuracy: true,
      measurement_json: { carry_yds: 300, carry_side_yds: 0 },
    },
    {
      round_id: "r1", hole_no: 4, shot_no: 4, club: "Putter",
      start_dist_yds: 12, start_lie: "green", end_dist_yds: 4, end_lie: "green",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: {},
    },
    {
      round_id: "r1", hole_no: 4, shot_no: 5, club: "Putter",
      start_dist_yds: 4, start_lie: "green", end_dist_yds: 0, end_lie: "holed",
      penalty_strokes: 0, gimme_given: false, reduced_accuracy: false,
      measurement_json: {},
    },
  ];

  // Practice baseline: 7Iron carries 164 yds with tight 4 yd SD -> course 7Iron carries ~150 yds (-14 yds drift!) & wider SD!
  const practiceShots = [
    { club_name: "7Iron", carry_yds: 163, carry_side_yds: -3, exclude_reason: null, reduced_accuracy: false },
    { club_name: "7Iron", carry_yds: 165, carry_side_yds: 3, exclude_reason: null, reduced_accuracy: false },
    { club_name: "Driver", carry_yds: 262, carry_side_yds: -6, exclude_reason: null, reduced_accuracy: false },
    { club_name: "Driver", carry_yds: 266, carry_side_yds: 6, exclude_reason: null, reduced_accuracy: false },
  ];

  const audit = computeCourseAuditAnalytics(rounds, roundShots, practiceShots, {
    enabled_modules: { putting_coach: false },
  });

  // Backward-compatible Slice 1 keys
  assert.equal(audit.view, "course_audit");
  assert.equal(audit.rounds_analyzed, 1);
  assert.equal(audit.round_shots_analyzed, 14);
  assert.equal(audit.total_penalty_strokes, 2);
  assert.equal(audit.gimme_count, 3);

  // Strokes gained breakdown sums accurately
  const sg = audit.strokes_gained;
  assert.ok(Math.abs(sg.sg_total - (sg.sg_off_the_tee + sg.sg_approach + sg.sg_around_the_green + sg.sg_putting)) < 0.05);
  assert.ok(sg.sg_off_the_tee < 0, "Two penalty tee shots must yield negative SG off-the-tee");

  // All 7 yardage bands present
  const bandKeys = Object.keys(audit.yardage_bands);
  assert.deepEqual(bandKeys, ["<50y", "50-100y", "100-150y", "150-175y", "175-200y", "200-230y", "230+y"]);
  assert.equal(audit.yardage_bands["150-175y"].n, 2);
  assert.equal(audit.yardage_bands["150-175y"].gir_pct, 50);
  assert.equal(audit.yardage_bands["150-175y"].inside_8ft_gimme_pct, 50);
  assert.equal(audit.yardage_bands["<50y"].n, 1);
  assert.equal(audit.yardage_bands["<50y"].median_proximity_ft, 18);

  // Threat Drift flags 7Iron (-14 yds carry drift & >1.35x lateral SD ratio!)
  const iron7Drift = audit.threat_drift.find((d) => d.club_name === "7Iron")!;
  assert.ok(iron7Drift);
  assert.equal(iron7Drift.carry_drift_yds, -14);
  assert.ok(iron7Drift.lateral_sd_ratio !== null && iron7Drift.lateral_sd_ratio >= 1.35);
  assert.equal(iron7Drift.threat_drift_flag, true);

  // Penalty Cascade detected on hole 4 following hole 3 penalty
  assert.equal(audit.penalty_cascade.cascade_detected, true);
  assert.ok(audit.penalty_cascade.post_penalty_avg_sg_delta !== null && audit.penalty_cascade.post_penalty_avg_sg_delta < -0.5);

  // Practice-mix sums to exactly 100 and caps putting share <= 10 when putting_coach=false
  const mix = audit.practice_mix_recommendation;
  assert.equal(mix.off_the_tee + mix.approach + mix.around_the_green + mix.putting, 100);
  assert.ok(mix.putting <= 10, `Putting share must be capped when putting_coach=false, got ${mix.putting}`);
  assert.ok(mix.off_the_tee >= 30, "Worst negative SG bleeder (off_the_tee) must receive major share");
});

test("query_golf_analytics via /mcp wires warmup_session_id for bag_gapping and returns enriched course_audit", async () => {
  const { handleMcpRequest } = await import("../../supabase/functions/_shared/mcp_protocol.ts");
  const { jwks, signJwt } = await createEs256TestKeypair();
  const token = await signJwt({});
  const warmupSessionId = "12345678-1234-4234-8234-123456789012";

  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/auth/v1/.well-known/jwks.json")) {
      return new Response(JSON.stringify(jwks), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/shots") && url.includes(warmupSessionId)) {
      return new Response(
        JSON.stringify([{ club_name: "7Iron", carry_yds: 170, exclude_reason: "warm_up", reduced_accuracy: false }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/rest/v1/shots")) {
      return new Response(
        JSON.stringify([
          { club_name: "7Iron", carry_yds: 164, total_yds: 172, land_angle_deg: 47, smash_factor: 1.35, exclude_reason: null, reduced_accuracy: false, created_at: "2026-12-20T10:00:00Z" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/rest/v1/clubs_and_shots")) {
      return new Response(JSON.stringify([{ club_name: "7Iron", equipment_revision_date: "2026-12-01" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
  };

  const res = await handleMcpRequest(
    new Request(`${SUPABASE_URL}/functions/v1/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "query_golf_analytics",
          arguments: { view: "bag_gapping", warmup_session_id: warmupSessionId },
        },
      }),
    }),
    {
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: SUPABASE_ANON_KEY,
      webAppBaseUrl: WEB_APP_BASE_URL,
      fetchImpl,
    },
  );
  const body = await res.json();
  assert.equal(body.result.isError, false);
  const data = JSON.parse(body.result.content[0].text);
  assert.equal(data.computed_gear_offset_yds, 6);
  assert.equal(data.today_gear_offset_yds, 6);
  assert.equal(data.clubs[0].median_carry_yds, 170);
});

test("P1-2 regression: backfilled shots use shot_time ?? created_at for bag_gapping epochs, progress_trends time_series, and PostgREST query filters", async () => {
  const { computeBagGappingAnalytics, computeProgressTrendsAnalytics } = await import(
    "../../supabase/functions/_shared/analytics_engine.ts"
  );
  const { handleMcpRequest } = await import("../../supabase/functions/_shared/mcp_protocol.ts");

  const nowIso = "2026-12-29T18:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  // All 4 shots were backfilled today (created_at = nowIso), but actually hit across 4 historical dates!
  // Revision date for 7Iron is 2026-12-12, so the 2026-12-05 shot MUST be excluded from bag_gapping!
  const backfilledShots = [
    {
      session_id: "hist-0",
      club_name: "7Iron",
      carry_yds: 140,
      smash_factor: 1.28,
      mat_fat_risk: "mat_forgiven_heavy",
      exclude_reason: null,
      reduced_accuracy: false,
      shot_time: "2026-12-05T15:00:00Z",
      created_at: nowIso,
    },
    {
      session_id: "hist-1",
      club_name: "7Iron",
      carry_yds: 158,
      smash_factor: 1.33,
      mat_fat_risk: "clean_turf",
      exclude_reason: null,
      reduced_accuracy: false,
      shot_time: "2026-12-15T15:00:00Z",
      created_at: nowIso,
    },
    {
      session_id: "hist-2",
      club_name: "7Iron",
      carry_yds: 162,
      smash_factor: 1.35,
      mat_fat_risk: "clean_turf",
      exclude_reason: null,
      reduced_accuracy: false,
      shot_time: "2026-12-20T15:00:00Z",
      created_at: nowIso,
    },
    {
      session_id: "hist-3",
      club_name: "7Iron",
      carry_yds: 166,
      smash_factor: 1.37,
      mat_fat_risk: "clean_turf",
      exclude_reason: null,
      reduced_accuracy: false,
      shot_time: "2026-12-26T15:00:00Z",
      created_at: nowIso,
    },
  ];

  // 1) bag_gapping MUST honor shot_time against equipment_revision_date (2026-12-12) -> excludes 2026-12-05 shot (140 yds)!
  const gapping = computeBagGappingAnalytics(
    backfilledShots,
    [{ club_name: "7Iron", equipment_revision_date: "2026-12-12" }],
  );
  assert.equal(gapping.clubs.length, 1);
  assert.equal(gapping.clubs[0].shot_count, 3);
  assert.equal(gapping.clubs[0].median_carry_yds, 162);

  // 2) progress_trends MUST bucket time_series by shot_time (4 distinct dates, not 1 collapsed created_at date!)
  //    and exclude shots whose shot_time is outside the 15-day window (2026-12-05 is 24 days ago -> excluded!)
  const trends = computeProgressTrendsAnalytics(backfilledShots, [], [], { window_days: 15, nowMs });
  assert.equal(trends.valid_shot_count, 3);
  assert.deepEqual(
    trends.time_series.map((b) => b.date),
    ["2026-12-15", "2026-12-20", "2026-12-26"],
  );
  assert.equal(trends.before_period.avg_carry_yds, 158);
  assert.equal(trends.after_period.avg_carry_yds, 164);

  // 3) MCP query_golf_analytics(progress_trends) PostgREST query MUST use or=(shot_time.gte...,and(shot_time.is.null,created_at.gte...)) and order=shot_time.asc,created_at.asc
  const { jwks, signJwt } = await createEs256TestKeypair();
  const fixedSec = Math.floor(nowMs / 1000);
  const token = await signJwt({ iat: fixedSec - 10, exp: fixedSec + 3600 });
  const capturedShotUrls: string[] = [];

  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/auth/v1/.well-known/jwks.json")) {
      return new Response(JSON.stringify(jwks), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/shots")) {
      capturedShotUrls.push(url);
      return new Response(JSON.stringify(backfilledShots.slice(1)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
  };

  const res = await handleMcpRequest(
    new Request(`${SUPABASE_URL}/functions/v1/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 78,
        method: "tools/call",
        params: { name: "query_golf_analytics", arguments: { view: "progress_trends", window_days: 30 } },
      }),
    }),
    {
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: SUPABASE_ANON_KEY,
      webAppBaseUrl: WEB_APP_BASE_URL,
      fetchImpl,
      now: () => nowMs,
    },
  );
  assert.equal((await res.json()).result.isError, false);
  assert.equal(capturedShotUrls.length, 1);
  const q = new URL(capturedShotUrls[0]).searchParams;
  const expectedCutoff = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();
  assert.equal(
    q.get("or"),
    `(shot_time.gte.${expectedCutoff},and(shot_time.is.null,created_at.gte.${expectedCutoff}))`,
  );
  assert.equal(q.get("order"), "shot_time.asc,created_at.asc");
  assert.equal(q.get("created_at"), null);
});

test("computeCourseAuditAnalytics computes full hole-by-hole scorecard analytics (bell curve, front/back 9, 6x3 chunks, par/yardage buckets, emotional carry-over, same-day sequencing, course labs, blowup holes) with zero round_shots", async () => {
  const { computeCourseAuditAnalytics } = await import(
    "../../supabase/functions/_shared/course_audit_engine.ts"
  );

  // Two same-day 18-hole rounds on Pinehurst No.2 (84 fresh vs 98 fatigued) + 1 Par-3 course round
  const templateHoles = [
    [1, 4, 11, 376], [2, 4, 3, 411], [3, 4, 9, 330], [4, 4, 1, 434], [5, 5, 15, 462], [6, 3, 5, 178],
    [7, 4, 7, 385], [8, 5, 17, 440], [9, 3, 13, 148], [10, 5, 18, 455], [11, 4, 8, 375], [12, 4, 10, 360],
    [13, 4, 6, 358], [14, 4, 2, 419], [15, 3, 12, 170], [16, 5, 16, 478], [17, 3, 14, 162], [18, 4, 4, 366],
  ];
  const r1Scores = [5, 5, 7, 4, 5, 4, 4, 4, 4, 5, 4, 4, 5, 5, 4, 5, 3, 7]; // 42 + 42 = 84
  const r2Scores = [5, 5, 5, 6, 5, 3, 7, 9, 6, 5, 5, 6, 6, 5, 5, 6, 4, 5]; // 51 + 47 = 98

  const buildHoles = (scores: number[]) =>
    templateHoles.map(([hole_no, par, stroke_index, yardage_yds], idx) => ({
      hole_no,
      par,
      stroke_index,
      yardage_yds,
      gross_score: scores[idx],
    }));

  const rounds = [
    {
      id: "vr-ph-1",
      course_name: "Pinehurst No.2",
      tee_name: "Tufts",
      par: 72,
      total_distance_yds: 6307,
      round_format: "individual",
      gross_score: 84,
      played_at: "2026-12-29T20:20:00Z",
      holes_json: buildHoles(r1Scores),
    },
    {
      id: "vr-ph-2",
      course_name: "Pinehurst No.2",
      tee_name: "Tufts",
      par: 72,
      total_distance_yds: 6307,
      round_format: "individual",
      gross_score: 98,
      played_at: "2026-12-29T21:05:00Z",
      holes_json: buildHoles(r2Scores),
    },
    {
      id: "vr-par3",
      course_name: "Par3 Gualta",
      par: 54,
      total_distance_yds: 1870,
      round_format: "individual",
      gross_score: 57,
      played_at: "2026-12-28T19:00:00Z",
      holes_json: Array.from({ length: 18 }, (_, i) => ({
        hole_no: i + 1,
        par: 3,
        yardage_yds: 105,
        gross_score: i < 3 ? 4 : 3,
      })),
    },
  ];

  const audit = computeCourseAuditAnalytics(rounds, [], []);
  const sc = audit.scorecard_analytics;
  assert.ok(sc, "scorecard_analytics must be computed whenever virtual_rounds carry holes_json");
  assert.equal(sc.full_rounds_count, 2);
  assert.equal(sc.par3_rounds_count, 1);
  assert.equal(sc.total_full_course_holes, 36);

  // Bell curve & Front/Back 9 (R1=84 [42/42], R2=98 [51/47] -> mean 91, front 46.5, back 44.5)
  assert.equal(sc.gross_bell_curve.mean, 91);
  assert.equal(sc.gross_bell_curve.min, 84);
  assert.equal(sc.gross_bell_curve.max, 98);
  assert.equal(sc.front_9_avg, 46.5);
  assert.equal(sc.back_9_avg, 44.5);
  assert.equal(sc.back_9_fade_strokes, -2);

  // Blow-ups: R1 #3 (+3), R1 #18 (+3), R2 #7 (+3), R2 #8 (+4), R2 #9 (+3) -> 5 triple+ holes!
  assert.equal(sc.triple_plus_count, 5);
  assert.equal(sc.blowup_holes.length, 5);
  assert.equal(sc.blowup_holes[0].hole_no, 8);
  assert.equal(sc.blowup_holes[0].to_par, 4);

  // 6 x 3-Hole Chunks: Chunk 3 (Holes 7-9) has R1 (0,-1,+1=0) + R2 (+3,+4,+3=+10) = +10 over 6 holes -> +1.67/hole
  const chunk3 = sc.three_hole_chunks.find((c: { chunk: number }) => c.chunk === 3);
  assert.ok(chunk3);
  assert.equal(chunk3.avg_to_par_per_hole, 1.67);

  // Emotional carry-over: after Triple+ (R1 #3 -> #4=0, R2 #7 -> #8=+4, R2 #8 -> #9=+3, R2 #9 -> #10=0) -> avg +1.75!
  assert.equal(sc.emotional_carry_over.after_triple_plus.n, 4);
  assert.equal(sc.emotional_carry_over.after_triple_plus.next_hole_avg_to_par, 1.75);

  // Same-day sequencing: R1 (+12) vs R2 (+26) -> delta +14 strokes
  assert.equal(sc.same_day_sequencing.multi_round_days, 1);
  assert.equal(sc.same_day_sequencing.round_1_avg_to_par, 12);
  assert.equal(sc.same_day_sequencing.round_2_avg_to_par, 26);
  assert.equal(sc.same_day_sequencing.round_2_vs_1_delta, 14);

  // Course lab for Pinehurst No.2 (2 rounds): Hole #18 (+3, +1 -> +2.0) and Hole #3 (+3, +1 -> +2.0) rank among worst
  const phLab = sc.course_labs.find((l: { course_name: string }) => l.course_name === "Pinehurst No.2");
  assert.ok(phLab);
  assert.equal(phLab.rounds_played, 2);
  assert.equal(phLab.worst_holes[0].avg_to_par, 2);
});

test("UserSupabaseClient.selectAll paginates transparently past PostgREST 1000-row ceiling", async () => {
  const { UserSupabaseClient } = await import("../../supabase/functions/_shared/supabase_client.ts");
  const requestedOffsets: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    requestedOffsets.push(String(offset));
    if (offset === 0) {
      return new Response(
        JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ id: `r-${i}` }))),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (offset === 1000) {
      return new Response(
        JSON.stringify(Array.from({ length: 488 }, (_, i) => ({ id: `r-${1000 + i}` }))),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
  };

  const client = new UserSupabaseClient({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    userJwt: "tok",
    userId: "11111111-1111-4111-8111-111111111111",
    fetchImpl,
  });
  const rows = await client.selectAll("round_shots", { select: "*", order: "created_at.desc" }, 5000);
  assert.equal(rows.length, 1488);
  assert.deepEqual(requestedOffsets, ["0", "1000"]);
});
