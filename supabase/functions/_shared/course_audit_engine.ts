// Pure Web Standard Holistic Course Audit Engine (Slice 6):
// - Scratch/PGA-calibrated Expected Strokes lookup table with linear interpolation
// - Strokes Gained breakdown (Off-the-Tee, Approach, Around-the-Green, Putting)
// - 7-Band Yardage Audit (<50y through 230+y)
// - On-Course vs Practice Threat Drift detector
// - Post-Penalty / Double-Bogey Carry-Over Cascade detector
// - SG-weighted Practice-Mix allocator respecting enabled_modules.putting_coach

import { mean, percentile, sampleStdDev } from "./analytics_engine.ts";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

type AnchorPoint = readonly [number, number];

// PGA/Scratch-calibrated expected strokes tables
const GREEN_FEET_TABLE: readonly AnchorPoint[] = [
  [0, 0.0],
  [1, 1.0],
  [3, 1.04],
  [5, 1.23],
  [8, 1.5],
  [10, 1.61],
  [15, 1.78],
  [20, 1.87],
  [30, 1.98],
  [40, 2.06],
  [60, 2.21],
  [90, 2.4],
];

const TEE_YDS_TABLE: readonly AnchorPoint[] = [
  [100, 2.92],
  [125, 2.96],
  [150, 2.99],
  [175, 3.04],
  [200, 3.12],
  [225, 3.24],
  [250, 3.45],
  [300, 3.71],
  [350, 3.9],
  [400, 3.99],
  [450, 4.17],
  [500, 4.41],
  [550, 4.65],
  [600, 4.82],
];

const FAIRWAY_YDS_TABLE: readonly AnchorPoint[] = [
  [0, 2.0],
  [10, 2.18],
  [20, 2.4],
  [30, 2.52],
  [40, 2.6],
  [50, 2.66],
  [75, 2.75],
  [100, 2.8],
  [125, 2.86],
  [150, 2.98],
  [175, 3.08],
  [200, 3.19],
  [225, 3.32],
  [250, 3.45],
  [300, 3.7],
  [400, 4.08],
  [500, 4.5],
];

const ROUGH_YDS_TABLE: readonly AnchorPoint[] = [
  [0, 2.15],
  [10, 2.34],
  [20, 2.59],
  [30, 2.74],
  [40, 2.85],
  [50, 2.93],
  [75, 3.02],
  [100, 3.02],
  [125, 3.08],
  [150, 3.21],
  [175, 3.34],
  [200, 3.46],
  [225, 3.6],
  [250, 3.74],
  [300, 3.98],
  [400, 4.35],
];

const SAND_YDS_TABLE: readonly AnchorPoint[] = [
  [0, 2.25],
  [10, 2.43],
  [20, 2.53],
  [30, 2.66],
  [40, 2.82],
  [50, 2.95],
  [75, 3.12],
  [100, 3.23],
  [150, 3.4],
  [200, 3.62],
  [250, 3.9],
];

const RECOVERY_YDS_TABLE: readonly AnchorPoint[] = [
  [0, 2.8],
  [50, 3.45],
  [100, 3.8],
  [150, 3.8],
  [200, 3.87],
  [250, 4.0],
  [300, 4.15],
  [400, 4.55],
];

function interpolateTable(x: number, table: readonly AnchorPoint[]): number {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i += 1) {
    const [x0, y0] = table[i - 1];
    const [x1, y1] = table[i];
    if (x <= x1) {
      const ratio = (x - x0) / (x1 - x0);
      return y0 + (y1 - y0) * ratio;
    }
  }
  // Linear extrapolation beyond highest anchor point
  const [xPrev, yPrev] = table[table.length - 2];
  const [xLast, yLast] = table[table.length - 1];
  const slope = (yLast - yPrev) / (xLast - xPrev);
  return yLast + slope * (x - xLast);
}

function normalizeLieCategory(
  lie: string | null | undefined,
): "holed" | "green" | "tee" | "fairway" | "rough" | "sand" | "recovery" {
  const clean = String(lie ?? "fairway").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (clean === "holed" || clean === "hole" || clean === "in_hole") return "holed";
  if (clean === "green" || clean === "putting_green" || clean === "fringe") return "green";
  if (clean === "tee" || clean === "tee_box") return "tee";
  if (clean.includes("sand") || clean.includes("bunker")) return "sand";
  if (
    clean.includes("recovery") ||
    clean.includes("tree") ||
    clean.includes("hazard") ||
    clean.includes("water") ||
    clean.includes("penalty") ||
    clean === "ob" ||
    clean === "pine_straw"
  ) {
    return "recovery";
  }
  if (clean.includes("rough")) return "rough";
  return "fairway";
}

export function expectedStrokesToHoleOut(distYds: number, lie: string): number {
  const category = normalizeLieCategory(lie);
  if (category === "holed") return 0;
  const clampedDist = Number.isFinite(distYds) ? Math.max(0, distYds) : 0;
  if (clampedDist === 0 && category === "green") return 0;

  let val: number;
  switch (category) {
    case "green":
      val = interpolateTable(clampedDist * 3, GREEN_FEET_TABLE);
      break;
    case "tee":
      val = interpolateTable(clampedDist, TEE_YDS_TABLE);
      break;
    case "rough":
      val = interpolateTable(clampedDist, ROUGH_YDS_TABLE);
      break;
    case "sand":
      val = interpolateTable(clampedDist, SAND_YDS_TABLE);
      break;
    case "recovery":
      val = interpolateTable(clampedDist, RECOVERY_YDS_TABLE);
      break;
    case "fairway":
    default:
      val = interpolateTable(clampedDist, FAIRWAY_YDS_TABLE);
      break;
  }
  return round3(val);
}

const YARDAGE_BAND_NAMES = [
  "<50y",
  "50-100y",
  "100-150y",
  "150-175y",
  "175-200y",
  "200-230y",
  "230+y",
] as const;

type YardageBandName = (typeof YARDAGE_BAND_NAMES)[number];

function classifyYardageBand(distYds: number): YardageBandName {
  if (distYds < 50) return "<50y";
  if (distYds < 100) return "50-100y";
  if (distYds < 150) return "100-150y";
  if (distYds < 175) return "150-175y";
  if (distYds < 200) return "175-200y";
  if (distYds < 230) return "200-230y";
  return "230+y";
}

export interface CourseAuditOptions {
  enabled_modules?: Record<string, unknown>;
}

export function computeCourseAuditAnalytics(
  rounds: Array<Record<string, unknown>>,
  roundShots: Array<Record<string, unknown>>,
  practiceShots: Array<Record<string, unknown>> = [],
  options: CourseAuditOptions = {},
) {
  const totalPenalties = roundShots.reduce((sum, s) => sum + (Number(s.penalty_strokes) || 0), 0);
  const gimmeCount = roundShots.filter((s) => s.gimme_given === true).length;

  let sgOffTheTee = 0;
  let sgApproach = 0;
  let sgAroundTheGreen = 0;
  let sgPutting = 0;

  interface BandAccumulator {
    n: number;
    girCount: number;
    inside8ftCount: number;
    proximitiesFt: number[];
    penaltyCount: number;
    sgs: number[];
  }

  const bandAccum: Record<YardageBandName, BandAccumulator> = {
    "<50y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "50-100y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "100-150y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "150-175y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "175-200y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "200-230y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
    "230+y": { n: 0, girCount: 0, inside8ftCount: 0, proximitiesFt: [], penaltyCount: 0, sgs: [] },
  };

  // Track per-hole totals for Carry-Over / Penalty Cascade
  const holeTotals = new Map<
    string,
    { roundId: string; holeNo: number; sg: number; penalties: number }
  >();

  // Track on-course club telemetry for Threat Drift (excluding reduced_accuracy === true)
  const courseTelemetryByClub = new Map<string, { carries: number[]; sides: number[] }>();

  for (const s of roundShots) {
    const startDist = s.start_dist_yds === null || s.start_dist_yds === undefined
      ? NaN
      : Number(s.start_dist_yds);
    const endDist = s.end_dist_yds === null || s.end_dist_yds === undefined
      ? NaN
      : Number(s.end_dist_yds);
    const startLie = normalizeLieCategory(String(s.start_lie ?? "fairway"));
    const endLie = normalizeLieCategory(String(s.end_lie ?? "fairway"));
    const penalties = Number(s.penalty_strokes) || 0;
    const gimme = s.gimme_given === true;

    let shotSg: number | null = null;
    if (Number.isFinite(startDist) && startDist >= 0) {
      const startExp = expectedStrokesToHoleOut(startDist, startLie);
      let endExp: number;
      if (endLie === "holed" || (Number.isFinite(endDist) && endDist === 0 && penalties === 0)) {
        endExp = 0;
      } else if (Number.isFinite(endDist) && endDist >= 0) {
        endExp = expectedStrokesToHoleOut(endDist, endLie);
      } else if (gimme) {
        endExp = 1.0;
      } else {
        endExp = startExp;
      }

      shotSg = startExp - endExp - 1 - penalties;

      if (startLie === "green") {
        sgPutting += shotSg;
      } else if (startLie === "tee" && startDist >= 250) {
        sgOffTheTee += shotSg;
      } else if (startDist < 50) {
        sgAroundTheGreen += shotSg;
      } else {
        sgApproach += shotSg;
      }

      // Populate yardage band audit for non-putting, non-par4/5 tee shots
      if (startLie !== "green" && !(startLie === "tee" && startDist >= 250)) {
        const band = classifyYardageBand(startDist);
        const acc = bandAccum[band];
        acc.n += 1;
        const onGreen = endLie === "green" || endLie === "holed" || (Number.isFinite(endDist) && endDist === 0);
        if (onGreen) acc.girCount += 1;
        const endFt = Number.isFinite(endDist) && endDist >= 0 ? endDist * 3 : null;
        if (gimme || (onGreen && endFt !== null && endFt <= 8)) {
          acc.inside8ftCount += 1;
        }
        if (endFt !== null) acc.proximitiesFt.push(endFt);
        acc.penaltyCount += penalties;
        acc.sgs.push(shotSg);
      }

      // Hole totals for cascade audit
      const roundId = String(s.round_id ?? "default-round");
      const holeNo = Number(s.hole_no);
      if (Number.isInteger(holeNo) && holeNo >= 1 && holeNo <= 18) {
        const key = `${roundId}::${holeNo}`;
        const h = holeTotals.get(key) ?? { roundId, holeNo, sg: 0, penalties: 0 };
        h.sg += shotSg;
        h.penalties += penalties;
        holeTotals.set(key, h);
      }
    }

    // Collect Threat Drift telemetry strictly excluding reduced_accuracy === true
    if (s.reduced_accuracy !== true && s.measurement_json && typeof s.measurement_json === "object") {
      const m = s.measurement_json as Record<string, unknown>;
      const carry = Number(m.carry_yds);
      const club = String(s.club ?? "");
      if (club && Number.isFinite(carry) && carry > 0) {
        const bucket = courseTelemetryByClub.get(club) ?? { carries: [], sides: [] };
        bucket.carries.push(carry);
        if (m.carry_side_yds !== null && m.carry_side_yds !== undefined) {
          const side = Number(m.carry_side_yds);
          if (Number.isFinite(side)) bucket.sides.push(side);
        }
        courseTelemetryByClub.set(club, bucket);
      }
    }
  }

  const sgOttR = round2(sgOffTheTee);
  const sgAppR = round2(sgApproach);
  const sgArgR = round2(sgAroundTheGreen);
  const sgPutR = round2(sgPutting);
  const sgTotal = round2(sgOffTheTee + sgApproach + sgAroundTheGreen + sgPutting);
  const sgPerRound = rounds.length > 0 ? round2(sgTotal / rounds.length) : sgTotal;

  // Format Yardage Bands
  const yardageBands: Record<
    YardageBandName,
    {
      n: number;
      gir_pct: number | null;
      inside_8ft_gimme_pct: number | null;
      median_proximity_ft: number | null;
      penalty_count: number;
      avg_sg: number | null;
    }
  > = {} as never;

  for (const band of YARDAGE_BAND_NAMES) {
    const acc = bandAccum[band];
    yardageBands[band] = {
      n: acc.n,
      gir_pct: acc.n === 0 ? null : round2((acc.girCount / acc.n) * 100),
      inside_8ft_gimme_pct: acc.n === 0 ? null : round2((acc.inside8ftCount / acc.n) * 100),
      median_proximity_ft: percentile(acc.proximitiesFt, 0.5),
      penalty_count: acc.penaltyCount,
      avg_sg: mean(acc.sgs, 3),
    };
  }

  // Threat Drift: On-course vs Practice baseline per club
  const practiceByClub = new Map<string, { carries: number[]; sides: number[] }>();
  for (const ps of practiceShots) {
    if (ps.exclude_reason != null || ps.reduced_accuracy === true) continue;
    const club = String(ps.club_name ?? "");
    const carry = Number(ps.carry_yds);
    if (!club || !Number.isFinite(carry) || carry <= 0) continue;
    const bucket = practiceByClub.get(club) ?? { carries: [], sides: [] };
    bucket.carries.push(carry);
    if (ps.carry_side_yds !== null && ps.carry_side_yds !== undefined) {
      const side = Number(ps.carry_side_yds);
      if (Number.isFinite(side)) bucket.sides.push(side);
    }
    practiceByClub.set(club, bucket);
  }

  const threatDrift = [...courseTelemetryByClub.entries()]
    .filter(([club]) => practiceByClub.has(club))
    .map(([club_name, course]) => {
      const practice = practiceByClub.get(club_name)!;
      const practiceAvgCarry = mean(practice.carries, 2) ?? 0;
      const courseAvgCarry = mean(course.carries, 2) ?? 0;
      const carryDriftYds = round2(courseAvgCarry - practiceAvgCarry);
      const practiceSd = sampleStdDev(practice.sides);
      const courseSd = sampleStdDev(course.sides);
      const lateralSdRatio =
        practiceSd !== null && practiceSd > 0 && courseSd !== null
          ? round2(courseSd / practiceSd)
          : null;
      const threatDriftFlag =
        carryDriftYds <= -8 || (lateralSdRatio !== null && lateralSdRatio >= 1.35);

      return {
        club_name,
        course_shot_count: course.carries.length,
        practice_shot_count: practice.carries.length,
        practice_avg_carry_yds: practiceAvgCarry,
        course_avg_carry_yds: courseAvgCarry,
        carry_drift_yds: carryDriftYds,
        practice_lateral_sd_yds: practiceSd,
        course_lateral_sd_yds: courseSd,
        lateral_sd_ratio: lateralSdRatio,
        threat_drift_flag: threatDriftFlag,
      };
    });

  // Carry-Over / Penalty Cascade
  const postPenaltySgs: number[] = [];
  const postCleanSgs: number[] = [];

  for (const h of holeTotals.values()) {
    const prev = holeTotals.get(`${h.roundId}::${h.holeNo - 1}`);
    if (!prev) continue;
    const prevWasBlowup = prev.penalties > 0 || prev.sg <= -1.5;
    if (prevWasBlowup) {
      postPenaltySgs.push(h.sg);
    } else {
      postCleanSgs.push(h.sg);
    }
  }

  const postPenaltyAvgSg = mean(postPenaltySgs, 2);
  const postCleanAvgSg = mean(postCleanSgs, 2);
  const postPenaltyDelta =
    postPenaltyAvgSg !== null && postCleanAvgSg !== null
      ? round2(postPenaltyAvgSg - postCleanAvgSg)
      : null;
  const cascadeDetected = postPenaltyDelta !== null && postPenaltyDelta <= -0.35;

  // Practice-Mix Recommendation (100% total weighted by negative SG bleeders)
  const puttingDisabled = options.enabled_modules?.putting_coach === false;
  const bleederWeight = (sg: number): number => Math.max(0.15, sg < 0 ? -sg + 0.15 : 0.15);

  const rawWeights = {
    off_the_tee: bleederWeight(sgOffTheTee),
    approach: bleederWeight(sgApproach),
    around_the_green: bleederWeight(sgAroundTheGreen),
    putting: bleederWeight(sgPutting),
  };

  let ottShare: number;
  let appShare: number;
  let argShare: number;
  let putShare: number;

  const totalRaw =
    rawWeights.off_the_tee +
    rawWeights.approach +
    rawWeights.around_the_green +
    rawWeights.putting;

  putShare = Math.round((rawWeights.putting / totalRaw) * 100);
  if (puttingDisabled && putShare > 10) {
    putShare = 10;
  }

  const nonPuttingBudget = 100 - putShare;
  const nonPuttingRawSum =
    rawWeights.off_the_tee + rawWeights.approach + rawWeights.around_the_green;
  ottShare = Math.round((rawWeights.off_the_tee / nonPuttingRawSum) * nonPuttingBudget);
  appShare = Math.round((rawWeights.approach / nonPuttingRawSum) * nonPuttingBudget);
  argShare = nonPuttingBudget - ottShare - appShare;

  // Guard against rounding overshoot
  if (argShare < 0) {
    appShare += argShare;
    argShare = 0;
  }

  return {
    view: "course_audit",
    // Backward-compatible Slice 1 keys
    rounds_analyzed: rounds.length,
    round_shots_analyzed: roundShots.length,
    total_penalty_strokes: totalPenalties,
    gimme_count: gimmeCount,
    strokes_gained: {
      sg_off_the_tee: sgOttR,
      sg_approach: sgAppR,
      sg_around_the_green: sgArgR,
      sg_putting: sgPutR,
      sg_total: sgTotal,
      sg_per_round: sgPerRound,
    },
    yardage_bands: yardageBands,
    threat_drift: threatDrift,
    penalty_cascade: {
      post_penalty_hole_count: postPenaltySgs.length,
      post_clean_hole_count: postCleanSgs.length,
      post_penalty_avg_sg: postPenaltyAvgSg,
      post_clean_avg_sg: postCleanAvgSg,
      post_penalty_avg_sg_delta: postPenaltyDelta,
      cascade_detected: cascadeDetected,
    },
    practice_mix_recommendation: {
      off_the_tee: ottShare,
      approach: appShare,
      around_the_green: argShare,
      putting: putShare,
      putting_module_capped: puttingDisabled,
    },
  };
}
