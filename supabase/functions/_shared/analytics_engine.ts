// Pure Web Standard Exact Analytics Engine (Slice 3):
// - Impact-First Session Detail (Outcome/Dispersion -> Strike/Mat-Lie -> Delivery -> Tempo 3:1
//   -> Random Transfer Cross-Club Target-Relative Scoring -> <50y Short Game Matrix -> Saved Visuals)
// - Bag Gapping with Equipment Revision Epochs, Warmup Today's Gear Auto-Offset, Fitting Flags
// - 30/60/90d Progress Trends with Chronological Time Series, 3-Session Noise Gate, Equipment Markers

import { sanitizeExternalText, wrapUntrustedData } from "./security.ts";
import { isDriverOrWoodClub } from "./trackman_adapter.ts";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]);
  const idx = (sorted.length - 1) * p;
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return round2(sorted[lower]);
  return round2(sorted[lower] + (sorted[upper] - sorted[lower]) * (idx - lower));
}

function percentile3(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round3(sorted[0]);
  const idx = (sorted.length - 1) * p;
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return round3(sorted[lower]);
  return round3(sorted[lower] + (sorted[upper] - sorted[lower]) * (idx - lower));
}

export function mean(values: number[], decimals = 2): number | null {
  if (values.length === 0) return null;
  const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
  return decimals === 3 ? round3(avg) : round2(avg);
}

export function sampleStdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / (values.length - 1);
  return round2(Math.sqrt(variance));
}

function isDriverClub(clubName: string): boolean {
  return clubName.toLowerCase().includes("driver");
}

function isWedgeOrPutterClub(clubName: string): boolean {
  const lower = clubName.toLowerCase();
  return (
    lower.includes("wedge") ||
    lower.includes("putter") ||
    /^(pw|gw|aw|sw|lw|\d{2}deg|\d{2}w?)$/i.test(lower) ||
    /\b(50|52|54|56|58|60)\b/.test(lower)
  );
}

function extractPosNums(rows: Array<Record<string, unknown>>, key: string): number[] {
  return rows.map((r) => Number(r[key])).filter((v) => Number.isFinite(v) && v > 0);
}

function extractSignedNums(rows: Array<Record<string, unknown>>, key: string): number[] {
  return rows
    .map((r) => (r[key] === null || r[key] === undefined ? NaN : Number(r[key])))
    .filter((v) => Number.isFinite(v));
}

function computeNonWoodMatFatPct(rows: Array<Record<string, unknown>>): {
  nonWoodCount: number;
  fatCount: number;
  pct: number | null;
} {
  const nonWood = rows.filter((s) => !isDriverOrWoodClub(String(s.club_name ?? "")));
  if (nonWood.length === 0) {
    return { nonWoodCount: 0, fatCount: 0, pct: null };
  }
  const fatCount = nonWood.filter((s) => s.mat_fat_risk !== "clean_turf").length;
  return {
    nonWoodCount: nonWood.length,
    fatCount,
    pct: round2((fatCount / nonWood.length) * 100),
  };
}

export interface StockClubBaseline {
  median_carry_yds: number;
  median_smash_factor?: number | null;
}

export function buildStockClubBaselinesFromShots(
  shots: Array<Record<string, unknown>>,
): Map<string, StockClubBaseline> {
  const byClub = new Map<string, { carries: number[]; smashes: number[] }>();
  for (const s of shots) {
    if (s.exclude_reason != null || s.reduced_accuracy === true) continue;
    const club = String(s.club_name ?? "");
    if (!club) continue;
    const carry = Number(s.carry_yds);
    if (!Number.isFinite(carry) || carry <= 0) continue;
    const entry = byClub.get(club) ?? { carries: [], smashes: [] };
    entry.carries.push(carry);
    const smash = Number(s.smash_factor);
    if (Number.isFinite(smash) && smash > 0) entry.smashes.push(smash);
    byClub.set(club, entry);
  }
  const out = new Map<string, StockClubBaseline>();
  for (const [club, data] of byClub.entries()) {
    const medCarry = percentile(data.carries, 0.5);
    if (medCarry !== null) {
      out.set(club, {
        median_carry_yds: medCarry,
        median_smash_factor: percentile3(data.smashes, 0.5),
      });
    }
  }
  return out;
}

function resolveSignedUrl(
  signedUrls: Map<string, string> | Record<string, string>,
  shotId: string,
  storagePath: string,
): string | null {
  if (signedUrls instanceof Map) {
    return signedUrls.get(shotId) ?? signedUrls.get(storagePath) ?? null;
  }
  return signedUrls[shotId] ?? signedUrls[storagePath] ?? null;
}

function classifyShortGameWindow(
  shot: Record<string, unknown>,
  clubSpecs: Array<Record<string, unknown>>,
): { trajectory_window: string; clock_pos: string | null } {
  const tag = String(shot.drill_tag ?? "").toLowerCase();
  const launch = Number(shot.launch_angle_deg);

  // 1. Direct match by drill_tag mentioning trajectory_window
  for (const spec of clubSpecs) {
    const win = typeof spec.trajectory_window === "string" ? spec.trajectory_window : "";
    const clock = typeof spec.clock_pos === "string" ? spec.clock_pos : null;
    if (win && tag.includes(win.toLowerCase())) {
      return { trajectory_window: win, clock_pos: clock };
    }
  }

  // 2. Match by explicit clock position in drill_tag
  for (const spec of clubSpecs) {
    const clock = typeof spec.clock_pos === "string" ? spec.clock_pos : null;
    const win = typeof spec.trajectory_window === "string" ? spec.trajectory_window : null;
    if (clock && new RegExp(`\\b${clock}\\b`).test(tag)) {
      return { trajectory_window: win ?? "stock_medium", clock_pos: clock };
    }
  }

  // 3. Single configured row for this club
  if (clubSpecs.length === 1) {
    const spec = clubSpecs[0];
    return {
      trajectory_window: typeof spec.trajectory_window === "string"
        ? spec.trajectory_window
        : "stock_medium",
      clock_pos: typeof spec.clock_pos === "string" ? spec.clock_pos : null,
    };
  }

  // 4. Launch-angle inference across configured windows or default 3-window cutoffs
  let inferredWindow = "stock_medium";
  if (Number.isFinite(launch)) {
    if (launch < 25) inferredWindow = "low_runner";
    else if (launch >= 33) inferredWindow = "high_soft";
  }
  const matchedSpec = clubSpecs.find((s) => s.trajectory_window === inferredWindow);
  return {
    trajectory_window: inferredWindow,
    clock_pos: typeof matchedSpec?.clock_pos === "string" ? matchedSpec.clock_pos : null,
  };
}

export function computeSessionDetailAnalytics(
  shots: Array<Record<string, unknown>>,
  clubsAndShots: Array<Record<string, unknown>> = [],
  sessionMeta: Record<string, unknown> | null = null,
  signedVisualUrls: Map<string, string> | Record<string, string> = {},
  stockClubBaselines?: Map<string, StockClubBaseline>,
) {
  const validShots = shots.filter(
    (s) => s.exclude_reason == null && s.reduced_accuracy !== true,
  );

  // 1. Outcome & Dispersion (overall + per-club)
  const allCarries = extractPosNums(validShots, "carry_yds");
  const allSides = extractSignedNums(validShots, "carry_side_yds");
  const byClubMap = new Map<string, Array<Record<string, unknown>>>();
  for (const s of validShots) {
    const club = String(s.club_name ?? "Unknown");
    const list = byClubMap.get(club) ?? [];
    list.push(s);
    byClubMap.set(club, list);
  }

  const byClub = [...byClubMap.entries()]
    .map(([club_name, rows]) => {
      const carries = extractPosNums(rows, "carry_yds");
      const sides = extractSignedNums(rows, "carry_side_yds");
      return {
        club_name,
        shot_count: rows.length,
        p25_carry_yds: percentile(carries, 0.25),
        median_carry_yds: percentile(carries, 0.5),
        p75_carry_yds: percentile(carries, 0.75),
        mean_carry_side_yds: mean(sides, 2),
        lateral_sd_yds: sampleStdDev(sides),
      };
    })
    .sort((a, b) => (b.median_carry_yds ?? 0) - (a.median_carry_yds ?? 0));

  const outcomeAndDispersion = {
    overall: {
      shot_count: validShots.length,
      p25_carry_yds: percentile(allCarries, 0.25),
      median_carry_yds: percentile(allCarries, 0.5),
      p75_carry_yds: percentile(allCarries, 0.75),
      mean_carry_side_yds: mean(allSides, 2),
      lateral_sd_yds: sampleStdDev(allSides),
    },
    by_club: byClub,
  };

  // 2. Strike & Mat-Lie
  const smashes = extractPosNums(validShots, "smash_factor");
  const avgSmash = mean(smashes, 3);
  const matBreakdown = {
    clean_turf: validShots.filter((s) => s.mat_fat_risk === "clean_turf").length,
    mat_forgiven_heavy: validShots.filter((s) => s.mat_fat_risk === "mat_forgiven_heavy").length,
    turf_fat_risk: validShots.filter((s) => s.mat_fat_risk === "turf_fat_risk").length,
  };
  const nonWoodFat = computeNonWoodMatFatPct(validShots);
  const matLieAlert = nonWoodFat.nonWoodCount > 0 && (nonWoodFat.pct ?? 0) >= 25;
  const matLieDiagnostic = matLieAlert
    ? `Indoor Mat-Lie Auditor Alert: ${nonWoodFat.pct}% (${nonWoodFat.fatCount}/${nonWoodFat.nonWoodCount}) of non-wood strikes show heavy or shallow low-point contact (${matBreakdown.mat_forgiven_heavy} mat_forgiven_heavy, ${matBreakdown.turf_fat_risk} turf_fat_risk). Indoor mats mask behind-the-ball contact that will chunk on outdoor turf—prioritize shifting low point forward of the ball before adjusting swing path.`
    : null;

  const strikeAndMatLie = {
    avg_smash_factor: avgSmash,
    avg_impact_offset_mm: mean(extractSignedNums(validShots, "impact_offset_mm"), 2),
    avg_impact_height_mm: mean(extractSignedNums(validShots, "impact_height_mm"), 2),
    avg_low_point_in: mean(extractSignedNums(validShots, "low_point_distance_in"), 2),
    mat_lie_breakdown: matBreakdown,
    non_wood_shot_count: nonWoodFat.nonWoodCount,
    mat_fat_pct: nonWoodFat.pct,
    mat_lie_auditor_alert: matLieAlert,
    mat_lie_auditor_diagnostic: matLieDiagnostic,
  };

  // 3. Delivery & Flight
  const deliveryAndFlight = {
    avg_attack_angle_deg: mean(extractSignedNums(validShots, "attack_angle_deg"), 2),
    avg_club_path_deg: mean(extractSignedNums(validShots, "club_path_deg"), 2),
    avg_face_angle_deg: mean(extractSignedNums(validShots, "face_angle_deg"), 2),
    avg_face_to_path_deg: mean(extractSignedNums(validShots, "face_to_path_deg"), 2),
    avg_launch_angle_deg: mean(extractSignedNums(validShots, "launch_angle_deg"), 2),
    avg_spin_rate_rpm: mean(extractPosNums(validShots, "spin_rate_rpm"), 2),
    avg_land_angle_deg: mean(extractPosNums(validShots, "land_angle_deg"), 2),
  };

  // 4. Tempo 3:1 Summary
  const tempos = extractPosNums(validShots, "tempo_3_to_1");
  const inIdealBand = tempos.filter((t) => t >= 2.7 && t <= 3.3).length;
  const tempoSummary = {
    mean_tempo: mean(tempos, 2),
    in_ideal_band_pct: tempos.length === 0 ? null : round2((inIdealBand / tempos.length) * 100),
    sample_count: tempos.length,
  };

  // 5. Practice Stage & Cross-Club Target-Relative Scoring
  let clubTransitions = 0;
  for (let i = 1; i < validShots.length; i += 1) {
    if (String(validShots[i].club_name ?? "") !== String(validShots[i - 1].club_name ?? "")) {
      clubTransitions += 1;
    }
  }
  const uniqueClubCount = byClubMap.size;
  const clubsWithAtMost2 = [...byClubMap.values()].filter((rows) => rows.length <= 2).length;
  const explicitStage = typeof sessionMeta?.practice_stage === "string"
    ? sessionMeta.practice_stage
    : null;
  const hasDifferentialTag = validShots.some((s) =>
    String(s.drill_tag ?? "").toLowerCase().includes("differential"),
  );

  let detectedStage: "blocked" | "differential" | "random_transfer" = "blocked";
  if (
    explicitStage === "random_transfer" ||
    (uniqueClubCount >= 3 && validShots.length > 0 && clubTransitions >= Math.floor(validShots.length * 0.5)) ||
    (uniqueClubCount >= 2 && clubsWithAtMost2 === uniqueClubCount)
  ) {
    detectedStage = "random_transfer";
  } else if (explicitStage === "differential" || hasDifferentialTag) {
    detectedStage = "differential";
  }

  const shouldScoreCrossClub =
    detectedStage === "random_transfer" || (uniqueClubCount >= 2 && clubsWithAtMost2 >= 2);

  // Merge stock baselines from explicit map, clubsAndShots hints, or current session medians
  const effectiveBaselines = new Map<string, StockClubBaseline>();
  for (const clubRow of byClub) {
    if (clubRow.median_carry_yds !== null) {
      const clubRows = byClubMap.get(clubRow.club_name) ?? [];
      effectiveBaselines.set(clubRow.club_name, {
        median_carry_yds: clubRow.median_carry_yds,
        median_smash_factor: percentile3(extractPosNums(clubRows, "smash_factor"), 0.5),
      });
    }
  }
  for (const spec of clubsAndShots) {
    const club = String(spec.club_name ?? "");
    const stockCarry = Number(spec.stock_median_carry_yds);
    if (club && Number.isFinite(stockCarry) && stockCarry > 0) {
      const stockSmash = Number(spec.stock_median_smash_factor);
      effectiveBaselines.set(club, {
        median_carry_yds: stockCarry,
        median_smash_factor: Number.isFinite(stockSmash) && stockSmash > 0 ? stockSmash : null,
      });
    }
  }
  if (stockClubBaselines) {
    for (const [club, baseline] of stockClubBaselines.entries()) {
      effectiveBaselines.set(club, baseline);
    }
  }

  let meanAbsCarryErrorPct: number | null = null;
  let meanAbsLateralYds: number | null = null;
  let meanSmashRatio: number | null = null;
  let transferScore: number | null = null;

  if (shouldScoreCrossClub && validShots.length > 0) {
    const carryErrPcts: number[] = [];
    const absLaterals: number[] = [];
    const smashRatios: number[] = [];

    for (const shot of validShots) {
      const club = String(shot.club_name ?? "");
      const baseline = effectiveBaselines.get(club);
      const carry = Number(shot.carry_yds);
      if (baseline && baseline.median_carry_yds > 0 && Number.isFinite(carry) && carry > 0) {
        carryErrPcts.push((Math.abs(carry - baseline.median_carry_yds) / baseline.median_carry_yds) * 100);
      }
      if (shot.carry_side_yds !== null && shot.carry_side_yds !== undefined) {
        const side = Number(shot.carry_side_yds);
        if (Number.isFinite(side)) absLaterals.push(Math.abs(side));
      }
      const smash = Number(shot.smash_factor);
      if (
        baseline &&
        baseline.median_smash_factor &&
        baseline.median_smash_factor > 0 &&
        Number.isFinite(smash) &&
        smash > 0
      ) {
        smashRatios.push(smash / baseline.median_smash_factor);
      }
    }

    meanAbsCarryErrorPct = mean(carryErrPcts, 2);
    meanAbsLateralYds = mean(absLaterals, 2);
    meanSmashRatio = mean(smashRatios, 3);

    if (meanAbsCarryErrorPct !== null) {
      const carryScore = Math.max(0, 50 * (1 - meanAbsCarryErrorPct / 15));
      const latScore = meanAbsLateralYds !== null
        ? Math.max(0, 30 * (1 - meanAbsLateralYds / 25))
        : 15;
      const smashScore = meanSmashRatio !== null
        ? Math.max(0, Math.min(20, 20 * (1 - Math.max(0, 1 - meanSmashRatio) / 0.12)))
        : 10;
      transferScore = round2(Math.max(0, Math.min(100, carryScore + latScore + smashScore)));
    }
  }

  const practiceStageAndTransfer = {
    detected_stage: detectedStage,
    unique_clubs: uniqueClubCount,
    club_transitions: clubTransitions,
    cross_club_scoring_applied: shouldScoreCrossClub,
    mean_abs_carry_error_pct: meanAbsCarryErrorPct,
    mean_abs_lateral_yds: meanAbsLateralYds,
    mean_smash_ratio: meanSmashRatio,
    transfer_score_0_100: transferScore,
  };

  // 6. Short-Game <50y 3-Trajectory Matrix
  const shortGameSpecsByClub = new Map<string, Array<Record<string, unknown>>>();
  for (const spec of clubsAndShots) {
    if (spec.trajectory_window != null || spec.clock_pos != null) {
      const club = String(spec.club_name ?? "");
      if (!club) continue;
      const list = shortGameSpecsByClub.get(club) ?? [];
      list.push(spec);
      shortGameSpecsByClub.set(club, list);
    }
  }

  const under50Shots = validShots.filter((s) => {
    const carry = Number(s.carry_yds);
    if (!Number.isFinite(carry) || carry <= 0 || carry >= 50) return false;
    const club = String(s.club_name ?? "");
    return isWedgeOrPutterClub(club) || shortGameSpecsByClub.has(club);
  });

  const windowBuckets = new Map<
    string,
    {
      club_name: string;
      trajectory_window: string;
      clock_pos: string | null;
      rows: Array<Record<string, unknown>>;
    }
  >();

  for (const shot of under50Shots) {
    const club = String(shot.club_name ?? "Wedge");
    const specs = shortGameSpecsByClub.get(club) ?? [];
    const { trajectory_window, clock_pos } = classifyShortGameWindow(shot, specs);
    const key = `${club}::${trajectory_window}::${clock_pos ?? ""}`;
    const bucket = windowBuckets.get(key) ?? {
      club_name: club,
      trajectory_window,
      clock_pos,
      rows: [],
    };
    bucket.rows.push(shot);
    windowBuckets.set(key, bucket);
  }

  const shortGameWindows = [...windowBuckets.values()].map((b) => ({
    club_name: b.club_name,
    trajectory_window: b.trajectory_window,
    clock_pos: b.clock_pos,
    shot_count: b.rows.length,
    median_carry_yds: percentile(extractPosNums(b.rows, "carry_yds"), 0.5),
    avg_launch_angle_deg: mean(extractSignedNums(b.rows, "launch_angle_deg"), 2),
    avg_spin_rate_rpm: mean(extractPosNums(b.rows, "spin_rate_rpm"), 2),
    avg_land_angle_deg: mean(extractPosNums(b.rows, "land_angle_deg"), 2),
  }));

  // 7. Saved Visuals
  const savedVisuals: Array<{ shot_id: string; club_name: string; signed_url: string }> = [];
  for (const shot of shots) {
    const pv = shot.pose_and_visual_json;
    if (!pv || typeof pv !== "object" || Array.isArray(pv)) continue;
    const storagePath = (pv as Record<string, unknown>).storage_path;
    if (typeof storagePath !== "string" || storagePath.trim() === "") continue;
    const shotId = String(shot.id ?? "");
    const signedUrl = resolveSignedUrl(signedVisualUrls, shotId, storagePath);
    if (signedUrl) {
      savedVisuals.push({
        shot_id: shotId,
        club_name: String(shot.club_name ?? "Unknown"),
        signed_url: signedUrl,
      });
    }
  }

  return {
    view: "session_detail",
    total_shots: shots.length,
    valid_shots: validShots.length,
    excluded_shots: shots.length - validShots.length,
    // Backward-compatible Slice 1 summary block
    impact_first_summary: {
      median_carry_yds: outcomeAndDispersion.overall.median_carry_yds,
      p25_carry_yds: outcomeAndDispersion.overall.p25_carry_yds,
      p75_carry_yds: outcomeAndDispersion.overall.p75_carry_yds,
      avg_smash_factor: avgSmash,
      mat_lie_breakdown: matBreakdown,
    },
    outcome_and_dispersion: outcomeAndDispersion,
    strike_and_mat_lie: strikeAndMatLie,
    delivery_and_flight: deliveryAndFlight,
    tempo_3_to_1_summary: tempoSummary,
    practice_stage_and_transfer: practiceStageAndTransfer,
    short_game_50y_matrix: {
      total_under_50y_shots: under50Shots.length,
      windows: shortGameWindows,
    },
    saved_visuals: savedVisuals,
  };
}

export interface BagGappingOptions {
  today_gear_offset_yds?: number | null;
  warmup_shots?: Array<Record<string, unknown>>;
}

function resolveShotTimestampMs(s: Record<string, unknown>): number | null {
  if (typeof s.shot_time === "string" && s.shot_time.trim() !== "") {
    const ms = Date.parse(s.shot_time);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof s.created_at === "string" && s.created_at.trim() !== "") {
    const ms = Date.parse(s.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function computeBagGappingAnalytics(
  shots: Array<Record<string, unknown>>,
  clubsAndShots: Array<Record<string, unknown>> = [],
  options: BagGappingOptions = {},
) {
  // Build latest equipment_revision_date epoch per club
  const revisionCutoffByClub = new Map<string, number>();
  for (const spec of clubsAndShots) {
    const club = String(spec.club_name ?? "");
    const revMs = typeof spec.equipment_revision_date === "string"
      ? Date.parse(spec.equipment_revision_date)
      : NaN;
    if (club && Number.isFinite(revMs)) {
      const existing = revisionCutoffByClub.get(club) ?? -Infinity;
      if (revMs > existing) revisionCutoffByClub.set(club, revMs);
    }
  }

  const byClub = new Map<string, Array<Record<string, unknown>>>();
  for (const s of shots) {
    if (s.exclude_reason != null || s.reduced_accuracy === true) continue;
    const club = String(s.club_name ?? "Unknown");
    const cutoffMs = revisionCutoffByClub.get(club);
    const shotMs = resolveShotTimestampMs(s);
    if (cutoffMs !== undefined && shotMs !== null && shotMs < cutoffMs) continue;
    const list = byClub.get(club) ?? [];
    list.push(s);
    byClub.set(club, list);
  }

  // Compute unshifted stock median carries first to derive automatic Today's Gear offset from warmup_shots
  const stockMedianByClub = new Map<string, number>();
  for (const [club, rows] of byClub.entries()) {
    const med = percentile(extractPosNums(rows, "carry_yds"), 0.5);
    if (med !== null) stockMedianByClub.set(club, med);
  }

  let computedGearOffsetYds: number | null = null;
  if (Array.isArray(options.warmup_shots) && options.warmup_shots.length > 0) {
    const warmupByClub = new Map<string, number[]>();
    for (const ws of options.warmup_shots) {
      if (ws.reduced_accuracy === true) continue;
      if (ws.exclude_reason === "guest_shot" || ws.exclude_reason === "sensor_misread") continue;
      const carry = Number(ws.carry_yds);
      if (!Number.isFinite(carry) || carry <= 0) continue;
      const club = String(ws.club_name ?? "");
      if (!club) continue;
      const list = warmupByClub.get(club) ?? [];
      list.push(carry);
      warmupByClub.set(club, list);
    }
    const deltas: number[] = [];
    for (const [club, warmupCarries] of warmupByClub.entries()) {
      const stockMed = stockMedianByClub.get(club);
      const warmupMed = percentile(warmupCarries, 0.5);
      if (stockMed !== undefined && warmupMed !== null) {
        deltas.push(warmupMed - stockMed);
      }
    }
    computedGearOffsetYds = deltas.length > 0 ? mean(deltas, 2) : 0;
  }

  const gearOffset =
    typeof options.today_gear_offset_yds === "number" &&
      Number.isFinite(options.today_gear_offset_yds)
      ? options.today_gear_offset_yds
      : computedGearOffsetYds ?? 0;

  const clubsSummary = [...byClub.entries()]
    .map(([club, rows]) => {
      const carries = extractPosNums(rows, "carry_yds").map((v) => v + gearOffset);
      const totals = extractPosNums(rows, "total_yds").map((v) => v + gearOffset);
      const landAngles = extractPosNums(rows, "land_angle_deg");
      const smashes = extractPosNums(rows, "smash_factor");
      const sides = extractSignedNums(rows, "carry_side_yds");

      const medianLand = percentile(landAngles, 0.5);
      const medianSmash = percentile3(smashes, 0.5);
      const isWood = isDriverOrWoodClub(club);
      const greenHoldingAlert = !isWood && medianLand !== null && medianLand < 45;

      const fittingFlags: string[] = [];
      if (medianSmash !== null) {
        if (isDriverClub(club) && medianSmash < 1.44) {
          fittingFlags.push("low_smash_efficiency");
        } else if (!isWood && !isWedgeOrPutterClub(club) && medianSmash < 1.28) {
          fittingFlags.push("low_smash_efficiency");
        }
      }
      if (greenHoldingAlert) {
        fittingFlags.push("shallow_landing_angle");
      }

      return {
        club_name: club,
        shot_count: rows.length,
        p25_carry_yds: percentile(carries, 0.25),
        median_carry_yds: percentile(carries, 0.5),
        p75_carry_yds: percentile(carries, 0.75),
        median_total_yds: percentile(totals, 0.5),
        lateral_sd_yds: sampleStdDev(sides),
        median_land_angle_deg: medianLand,
        median_smash_factor: medianSmash,
        green_holding_alert: greenHoldingAlert,
        fitting_flags: fittingFlags,
      };
    })
    .sort((a, b) => (b.median_carry_yds ?? 0) - (a.median_carry_yds ?? 0));

  const gappingAlerts: string[] = [];
  for (let i = 0; i < clubsSummary.length - 1; i += 1) {
    const a = clubsSummary[i];
    const b = clubsSummary[i + 1];
    if (a.median_carry_yds !== null && b.median_carry_yds !== null) {
      const gap = round2(a.median_carry_yds - b.median_carry_yds);
      if (gap > 15) {
        gappingAlerts.push(`Large gap (${gap} yds) between ${a.club_name} and ${b.club_name}`);
      }
      if (gap < 7) {
        gappingAlerts.push(`Club overlap (${gap} yds) between ${a.club_name} and ${b.club_name}`);
      }
    }
  }

  const shortGame50yWindows = clubsAndShots
    .filter((spec) => spec.trajectory_window != null || spec.clock_pos != null)
    .map((spec) => {
      const clubName = String(spec.club_name ?? "");
      const matchingShots = (byClub.get(clubName) ?? []).filter((s) => {
        const carry = Number(s.carry_yds);
        return Number.isFinite(carry) && carry > 0 && carry < 50;
      });
      return {
        club_name: clubName,
        trajectory_window: spec.trajectory_window ?? null,
        clock_pos: spec.clock_pos ?? null,
        shot_count: matchingShots.length,
        median_carry_yds: percentile(extractPosNums(matchingShots, "carry_yds"), 0.5),
      };
    });

  return {
    view: "bag_gapping",
    today_gear_offset_yds: gearOffset,
    computed_gear_offset_yds: computedGearOffsetYds,
    clubs: clubsSummary,
    gapping_alerts: gappingAlerts,
    short_game_50y_windows: shortGame50yWindows,
  };
}

export interface ProgressTrendsOptions {
  window_days?: number;
  nowMs?: number;
}

export function computeProgressTrendsAnalytics(
  shots: Array<Record<string, unknown>>,
  arcs: Array<Record<string, unknown>> = [],
  equipmentChanges: Array<Record<string, unknown>> = [],
  options: ProgressTrendsOptions = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const windowDays =
    typeof options.window_days === "number" && Number.isFinite(options.window_days) && options.window_days > 0
      ? Math.min(Math.floor(options.window_days), 365)
      : 30;
  const cutoffMs = nowMs - windowDays * 24 * 3600 * 1000;

  const valid = shots
    .filter((s) => {
      if (s.exclude_reason != null || s.reduced_accuracy === true) return false;
      const ms = resolveShotTimestampMs(s);
      return ms === null || ms >= cutoffMs;
    })
    .sort((a, b) => {
      const ams = resolveShotTimestampMs(a) ?? 0;
      const bms = resolveShotTimestampMs(b) ?? 0;
      return ams - bms;
    });

  const summarizePeriod = (arr: Array<Record<string, unknown>>) => {
    const matFat = computeNonWoodMatFatPct(arr);
    return {
      shot_count: arr.length,
      avg_carry_yds: mean(extractPosNums(arr, "carry_yds"), 2),
      avg_smash_factor: mean(extractPosNums(arr, "smash_factor"), 3),
      mat_fat_pct: matFat.pct,
      lateral_sd_yds: sampleStdDev(extractSignedNums(arr, "carry_side_yds")),
      avg_tempo_3_to_1: mean(extractPosNums(arr, "tempo_3_to_1"), 2),
    };
  };

  const mid = Math.floor(valid.length / 2);
  const firstHalf = valid.slice(0, mid);
  const secondHalf = valid.slice(mid);
  const beforePeriod = summarizePeriod(firstHalf);
  const afterPeriod = summarizePeriod(secondHalf);

  const deltaOrNull = (a: number | null, b: number | null, decimals = 2): number | null => {
    if (a === null || b === null) return null;
    const d = b - a;
    return decimals === 3 ? round3(d) : round2(d);
  };

  const deltas = {
    carry_delta_yds: deltaOrNull(beforePeriod.avg_carry_yds, afterPeriod.avg_carry_yds, 2),
    smash_delta: deltaOrNull(beforePeriod.avg_smash_factor, afterPeriod.avg_smash_factor, 3),
    mat_fat_pct_delta: deltaOrNull(beforePeriod.mat_fat_pct, afterPeriod.mat_fat_pct, 2),
    lateral_sd_delta_yds: deltaOrNull(beforePeriod.lateral_sd_yds, afterPeriod.lateral_sd_yds, 2),
  };

  // Chronological time_series grouped by ISO date (YYYY-MM-DD), preferring shot_time over created_at
  const buckets = new Map<string, Array<Record<string, unknown>>>();
  for (const s of valid) {
    const ms = resolveShotTimestampMs(s);
    const dateKey = ms !== null ? new Date(ms).toISOString().slice(0, 10) : "unknown";
    const list = buckets.get(dateKey) ?? [];
    list.push(s);
    buckets.set(dateKey, list);
  }

  const timeSeries = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rows]) => {
      const matFat = computeNonWoodMatFatPct(rows);
      const sessionIds = [
        ...new Set(rows.map((r) => String(r.session_id ?? "")).filter(Boolean)),
      ];
      return {
        date,
        session_ids: sessionIds,
        shot_count: rows.length,
        avg_carry_yds: mean(extractPosNums(rows, "carry_yds"), 2),
        avg_smash_factor: mean(extractPosNums(rows, "smash_factor"), 3),
        mat_fat_pct: matFat.pct,
        lateral_sd_yds: sampleStdDev(extractSignedNums(rows, "carry_side_yds")),
      };
    });

  // 3-Session Noise Gate evaluation on active coaching_arcs
  const currentSample = secondHalf.length > 0 ? secondHalf : valid;
  const currentMetrics: Record<string, number | null> = {
    avg_carry_yds: mean(extractPosNums(currentSample, "carry_yds"), 2),
    avg_smash_factor: mean(extractPosNums(currentSample, "smash_factor"), 3),
    mat_fat_pct: computeNonWoodMatFatPct(currentSample).pct,
    lateral_sd_yds: sampleStdDev(extractSignedNums(currentSample, "carry_side_yds")),
    avg_attack_angle_deg: mean(extractSignedNums(currentSample, "attack_angle_deg"), 2),
    avg_club_path_deg: mean(extractSignedNums(currentSample, "club_path_deg"), 2),
    avg_face_to_path_deg: mean(extractSignedNums(currentSample, "face_to_path_deg"), 2),
  };

  const activeArcsEvaluation = arcs
    .filter((a) => !a.status || a.status === "active")
    .map((arc) => {
      const noiseGateCount =
        typeof arc.noise_gate_sessions_count === "number" &&
          Number.isFinite(arc.noise_gate_sessions_count)
          ? Math.max(0, Math.floor(arc.noise_gate_sessions_count))
          : 0;
      const noiseGateStatus = noiseGateCount < 3 ? "holding_under_3_sessions" : "signal_ready";

      const baseline = (arc.baseline_metrics_json &&
          typeof arc.baseline_metrics_json === "object" &&
          !Array.isArray(arc.baseline_metrics_json)
        ? arc.baseline_metrics_json
        : {}) as Record<string, unknown>;
      const target = (arc.target_metrics_json &&
          typeof arc.target_metrics_json === "object" &&
          !Array.isArray(arc.target_metrics_json)
        ? arc.target_metrics_json
        : {}) as Record<string, unknown>;

      const deltasVsBaseline: Record<string, number | null> = {};
      const gapToTarget: Record<string, number | null> = {};

      for (const [key, currVal] of Object.entries(currentMetrics)) {
        const dec = key === "avg_smash_factor" ? 3 : 2;
        if (typeof baseline[key] === "number" && Number.isFinite(baseline[key])) {
          deltasVsBaseline[key] = deltaOrNull(baseline[key] as number, currVal, dec);
        }
        if (typeof target[key] === "number" && Number.isFinite(target[key])) {
          gapToTarget[key] = deltaOrNull(currVal, target[key] as number, dec);
        }
      }

      return {
        arc_id: String(arc.id ?? ""),
        slot: String(arc.slot ?? "primary_impact"),
        title: sanitizeExternalText(String(arc.title ?? ""), 160),
        status: String(arc.status ?? "active"),
        noise_gate_sessions_count: noiseGateCount,
        noise_gate_status: noiseGateStatus,
        baseline_metrics: baseline,
        target_metrics: target,
        current_metrics: currentMetrics,
        deltas_vs_baseline: deltasVsBaseline,
        gap_to_target: gapToTarget,
      };
    });

  const equipmentChangeMarkers = equipmentChanges
    .filter((e) => !e.entry_type || e.entry_type === "equipment_change")
    .map((e) => ({
      id: String(e.id ?? ""),
      date: typeof e.created_at === "string" && Number.isFinite(Date.parse(e.created_at))
        ? new Date(Date.parse(e.created_at)).toISOString().slice(0, 10)
        : null,
      club: typeof e.club === "string" ? sanitizeExternalText(e.club, 48) : null,
      content: wrapUntrustedData(String(e.content ?? ""), "coaching_journal", 300),
    }));

  return {
    view: "progress_trends",
    window_days: windowDays,
    valid_shot_count: valid.length,
    before_period: beforePeriod,
    after_period: afterPeriod,
    deltas,
    time_series: timeSeries,
    active_arcs_evaluation: activeArcsEvaluation,
    equipment_change_markers: equipmentChangeMarkers,
  };
}
