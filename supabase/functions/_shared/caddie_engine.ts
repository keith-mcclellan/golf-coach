// Pure Web Standard Caddie & Tournament Team Strategy Engine (Slices 5 & 6):
// - Deterministic Wind & Lie physics adjustments
// - Club selection ranking with P25/Median/P75, LandAngle < 45 alert, & Sim Gimme EV
// - Strict Anti-Hallucination Gate for undocumented green slopes
// - Symmetric EV-driven Foursomes Odd/Even Auto-Flip, Greensomes, Better-Ball, & Scramble

import { sanitizeExternalText, wrapUntrustedData } from "./security.ts";
import { isDriverOrWoodClub } from "./trackman_adapter.ts";
import { percentile, sampleStdDev } from "./analytics_engine.ts";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// Abramowitz & Stegun 7.1.26 standard normal CDF (max error < 1.5e-7)
function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return 0.5;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
    t;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

export interface WindAdjustmentResult {
  carry_adjustment_yds: number;
  lateral_bias_yds: number;
  wind_summary: string;
}

export interface LieAdjustmentResult {
  lie_type: string;
  carry_adjustment_yds: number;
  spin_multiplier: number;
  roll_multiplier: number;
  lie_notes: string;
}

export interface NormalizedClubProfile {
  club_name: string;
  shot_count: number;
  p25_carry_yds: number;
  median_carry_yds: number;
  p75_carry_yds: number;
  median_land_angle_deg: number | null;
  lateral_sd_yds: number | null;
}

export interface HoleProfileInput {
  hole_no: number;
  par: number;
  yardage_yds: number;
  tee_tightness?: "wide" | "tight";
  approach_yds?: number;
}

export interface CaddieAdviceParams {
  target_distance_yds: number;
  elevation_ft?: number;
  wind_desc?: string | null;
  lie_type?: string | null;
  pin_quadrant?: string | null;
  gimme_circle_ft?: number;
  mode?: "solo" | "foursomes" | "greensomes" | "better_ball" | "scramble" | string;
  shots: Array<Record<string, unknown>>;
  yardage_guide?: Record<string, unknown> | null;
  teammate_aggregated_stats?: unknown;
  observed_screen_text?: string | null;
  hole_profiles?: HoleProfileInput[] | null;
}

/**
 * Deterministic wind parser:
 * - Headwind ("into", "hurting", "against", "headwind"): +1.0% carry per mph
 * - Tailwind ("helping", "downwind", "tailwind", "behind"): -0.5% carry per mph
 * - Crosswind ("L-to-R" / "left to right" -> +, "R-to-L" / "right to left" -> -):
 *   ~0.5% lateral push per mph; diagonal winds scale carry component by cos(45°).
 */
export function parseWindAdjustmentYds(
  windDesc: string | null | undefined,
  baseDistanceYds: number,
): WindAdjustmentResult {
  const safe = sanitizeExternalText(String(windDesc ?? ""), 120);
  if (!safe || !Number.isFinite(baseDistanceYds) || baseDistanceYds <= 0) {
    return { carry_adjustment_yds: 0, lateral_bias_yds: 0, wind_summary: safe || "calm" };
  }

  const lower = safe.toLowerCase();
  if (/\bcalm\b|\bno wind\b|\b0\s*mph\b/.test(lower)) {
    return { carry_adjustment_yds: 0, lateral_bias_yds: 0, wind_summary: safe };
  }

  let mph = 0;
  const numMatch = lower.match(/(\d+(?:\.\d+)?)\s*(?:mph|kt|kts|knots)?/);
  if (numMatch) {
    mph = Number(numMatch[1]);
    if (/\b(?:kt|kts|knots)\b/.test(lower)) {
      mph *= 1.15078;
    }
  } else if (/\bstrong\b|\bgale\b|\bheavy\b/.test(lower)) {
    mph = 18;
  } else if (/\bmoderate\b|\bbreezy\b|\bsteady\b/.test(lower)) {
    mph = 12;
  } else if (/\blight\b|\bgentle\b/.test(lower)) {
    mph = 6;
  }

  if (!Number.isFinite(mph) || mph <= 0) {
    return { carry_adjustment_yds: 0, lateral_bias_yds: 0, wind_summary: safe };
  }

  const isHead = /\b(into|hurting|against|headwind|in\s+face|in\s+the\s+face)\b/.test(lower);
  const isTail = /\b(helping|downwind|tailwind|behind|at\s+back)\b/.test(lower);
  const isLtoR = /\b(l-to-r|left-to-right|left\s+to\s+right|ltr)\b/.test(lower);
  const isRtoL = /\b(r-to-l|right-to-left|right\s+to\s+left|rtl)\b/.test(lower);
  const isCross = isLtoR || isRtoL || /\bcrosswind\b|\bcross\b/.test(lower);

  let carryAdj = 0;
  let lateralBias = 0;

  const hasLongitudinal = isHead || isTail;
  const diagonalScale = hasLongitudinal && isCross ? Math.SQRT1_2 : 1.0;

  if (isHead && !isTail) {
    carryAdj = baseDistanceYds * (mph * 0.01) * diagonalScale;
  } else if (isTail && !isHead) {
    carryAdj = -baseDistanceYds * (mph * 0.005) * diagonalScale;
  }

  if (isLtoR && !isRtoL) {
    lateralBias = baseDistanceYds * (mph * 0.005) * diagonalScale;
  } else if (isRtoL && !isLtoR) {
    lateralBias = -baseDistanceYds * (mph * 0.005) * diagonalScale;
  }

  return {
    carry_adjustment_yds: round2(carryAdj),
    lateral_bias_yds: round2(lateralBias),
    wind_summary: safe,
  };
}

export function computeLieAdjustment(
  lieType: string | null | undefined,
  baseDistanceYds: number,
): LieAdjustmentResult {
  const normalized = sanitizeExternalText(String(lieType ?? "fairway"), 40)
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const dist = Number.isFinite(baseDistanceYds) && baseDistanceYds > 0 ? baseDistanceYds : 0;

  switch (normalized) {
    case "tee":
      return {
        lie_type: "tee",
        carry_adjustment_yds: 0,
        spin_multiplier: 1.0,
        roll_multiplier: 1.0,
        lie_notes: "Clean teed lie; full stock carry and spin.",
      };
    case "rough":
      return {
        lie_type: "rough",
        carry_adjustment_yds: round2(dist * 0.06),
        spin_multiplier: 0.78,
        roll_multiplier: 1.35,
        lie_notes: "Light/intermediate rough reduces spin (~22%) and increases rollout; guard against flyer or grass grab.",
      };
    case "heavy_rough":
      return {
        lie_type: "heavy_rough",
        carry_adjustment_yds: round2(dist * 0.14),
        spin_multiplier: 0.62,
        roll_multiplier: 1.55,
        lie_notes: "Heavy rough drags hosel and drops spin sharply; prioritize lofted advance to safe fairway/center green.",
      };
    case "fairway_bunker":
      return {
        lie_type: "fairway_bunker",
        carry_adjustment_yds: round2(dist * 0.10),
        spin_multiplier: 0.85,
        roll_multiplier: 1.2,
        lie_notes: "Fairway bunker requires clean ball-first strike and clearing lip; club up ~10%.",
      };
    case "greenside_bunker":
      return {
        lie_type: "greenside_bunker",
        carry_adjustment_yds: round2(Math.max(4, dist * 0.2)),
        spin_multiplier: 0.9,
        roll_multiplier: 1.1,
        lie_notes: "Greenside sand splash absorbs energy; accelerate through sand with open loft.",
      };
    case "pine_straw":
      return {
        lie_type: "pine_straw",
        carry_adjustment_yds: round2(dist * 0.05),
        spin_multiplier: 0.85,
        roll_multiplier: 1.25,
        lie_notes: "Pine straw promotes lower-spin contact and extra rollout; pick cleanly without grounding.",
      };
    case "fairway":
    default:
      return {
        lie_type: "fairway",
        carry_adjustment_yds: 0,
        spin_multiplier: 1.0,
        roll_multiplier: 1.0,
        lie_notes: "Clean fairway lie; use stock carry and landing angle.",
      };
  }
}

function buildClubProfilesFromShots(shots: Array<Record<string, unknown>>): NormalizedClubProfile[] {
  const byClub = new Map<string, { carries: number[]; lands: number[]; sides: number[] }>();
  for (const s of shots) {
    if (s.exclude_reason != null || s.reduced_accuracy === true) continue;
    const carry = Number(s.carry_yds);
    if (!Number.isFinite(carry) || carry <= 0) continue;
    const club = String(s.club_name ?? "Unknown");
    const entry = byClub.get(club) ?? { carries: [], lands: [], sides: [] };
    entry.carries.push(carry);
    const land = Number(s.land_angle_deg);
    if (Number.isFinite(land) && land > 0) entry.lands.push(land);
    if (s.carry_side_yds !== null && s.carry_side_yds !== undefined) {
      const side = Number(s.carry_side_yds);
      if (Number.isFinite(side)) entry.sides.push(side);
    }
    byClub.set(club, entry);
  }

  return [...byClub.entries()].map(([club_name, data]) => {
    const med = percentile(data.carries, 0.5) ?? 0;
    return {
      club_name,
      shot_count: data.carries.length,
      p25_carry_yds: percentile(data.carries, 0.25) ?? med,
      median_carry_yds: med,
      p75_carry_yds: percentile(data.carries, 0.75) ?? med,
      median_land_angle_deg: percentile(data.lands, 0.5),
      lateral_sd_yds: sampleStdDev(data.sides),
    };
  });
}

export function normalizeTeammateStats(raw: unknown): NormalizedClubProfile[] {
  if (!raw) return [];
  let rows: Array<Record<string, unknown>> = [];

  const pushMapEntries = (mapObj: Record<string, unknown>) => {
    for (const [clubKey, val] of Object.entries(mapObj)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        rows.push({ club_name: clubKey, median_carry_yds: val });
      } else if (typeof val === "string" && val.trim() !== "") {
        const parsed = Number(val.trim());
        if (Number.isFinite(parsed) && parsed > 0) {
          rows.push({ club_name: clubKey, median_carry_yds: parsed });
        }
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        rows.push({ club_name: clubKey, ...(val as Record<string, unknown>) });
      }
    }
  };

  if (Array.isArray(raw)) {
    rows = raw.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
  } else if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.clubs)) {
      rows = obj.clubs.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
    } else if (obj.clubs && typeof obj.clubs === "object" && !Array.isArray(obj.clubs)) {
      pushMapEntries(obj.clubs as Record<string, unknown>);
    } else {
      // Map form: supports BOTH { "7Iron": { median_carry_yds: 165 } } AND scalar { "Driver": 255, "7 Iron": 165 }
      pushMapEntries(obj);
    }
  }

  const normalized: NormalizedClubProfile[] = [];
  for (const r of rows) {
    const clubName = sanitizeExternalText(String(r.club_name ?? r.club ?? ""), 48);
    const med = Number(r.median_carry_yds ?? r.carry_yds);
    if (!clubName || !Number.isFinite(med) || med <= 0) continue;
    const p25 = Number(r.p25_carry_yds);
    const p75 = Number(r.p75_carry_yds);
    const land = Number(r.median_land_angle_deg ?? r.land_angle_deg);
    const latSd = Number(r.lateral_sd_yds);
    normalized.push({
      club_name: clubName,
      shot_count: Number.isFinite(Number(r.shot_count)) ? Number(r.shot_count) : 1,
      p25_carry_yds: Number.isFinite(p25) && p25 > 0 ? round2(p25) : round2(med - 5),
      median_carry_yds: round2(med),
      p75_carry_yds: Number.isFinite(p75) && p75 > 0 ? round2(p75) : round2(med + 5),
      median_land_angle_deg: Number.isFinite(land) && land > 0 ? round2(land) : null,
      lateral_sd_yds: Number.isFinite(latSd) && latSd > 0 ? round2(latSd) : null,
    });
  }
  return normalized;
}

function getCarrySpreadYds(club: NormalizedClubProfile): number {
  const iqr = Math.max(0, club.p75_carry_yds - club.p25_carry_yds);
  return Math.max(2.5, iqr > 0 ? iqr / 1.349 : club.median_carry_yds * 0.035);
}

function getLateralSdYds(club: NormalizedClubProfile): number {
  if (club.lateral_sd_yds !== null && club.lateral_sd_yds > 0) {
    return club.lateral_sd_yds;
  }
  return Math.max(3.5, (club.p75_carry_yds - club.p25_carry_yds) * 0.8 || club.median_carry_yds * 0.055);
}

function findBestClubForDistance(
  clubs: NormalizedClubProfile[],
  targetYds: number,
): NormalizedClubProfile | null {
  if (clubs.length === 0) return null;
  let best = clubs[0];
  let bestDiff = Math.abs(best.median_carry_yds - targetYds);
  for (let i = 1; i < clubs.length; i += 1) {
    const diff = Math.abs(clubs[i].median_carry_yds - targetYds);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = clubs[i];
    }
  }
  return best;
}

function findLongestTeeClub(clubs: NormalizedClubProfile[]): NormalizedClubProfile | null {
  if (clubs.length === 0) return null;
  const driver = clubs.find((c) => c.club_name.toLowerCase().includes("driver"));
  if (driver) return driver;
  return [...clubs].sort((a, b) => b.median_carry_yds - a.median_carry_yds)[0];
}

/**
 * Pure symmetric Expected Hole Strokes estimator for Foursomes Odd/Even Auto-Flip.
 * Strictly depends ONLY on (teePlayer, approachPlayer, hole) numeric profiles,
 * guaranteeing exact Scenario A <-> Scenario B symmetry when Player A & Player B are swapped!
 */
function estimateFoursomesHoleExpectedStrokes(
  teePlayer: NormalizedClubProfile[],
  approachPlayer: NormalizedClubProfile[],
  hole: HoleProfileInput,
): number {
  const tightness = hole.tee_tightness === "tight" ? "tight" : "wide";

  if (hole.par === 3) {
    // On a Par 3, teePlayer hits directly into the green!
    const teeClub = findBestClubForDistance(teePlayer, hole.yardage_yds);
    if (!teeClub) return 3.4;
    const carrySpread = getCarrySpreadYds(teeClub);
    const latSd = getLateralSdYds(teeClub);
    const distFitErr = Math.abs(teeClub.median_carry_yds - hole.yardage_yds);
    const shallowPenalty =
      !isDriverOrWoodClub(teeClub.club_name) &&
        teeClub.median_land_angle_deg !== null &&
        teeClub.median_land_angle_deg < 45
        ? (45 - teeClub.median_land_angle_deg) * 0.045
        : 0;
    const tightMult = tightness === "tight" ? 1.35 : 1.0;
    return (
      2.85 +
      (distFitErr * 0.018) +
      (carrySpread * 0.022 + latSd * 0.026) * tightMult +
      shallowPenalty
    );
  }

  // Par 4 or Par 5: teePlayer hits tee shot; approachPlayer hits approach from remaining yardage!
  const teeClub = findLongestTeeClub(teePlayer);
  const teeCarry = teeClub ? teeClub.median_carry_yds : 230;
  const teeLatSd = teeClub ? getLateralSdYds(teeClub) : 14;
  const teeSpread = teeClub ? getCarrySpreadYds(teeClub) : 10;

  // Remaining distance after tee shot (Par 5 accounts for layup/second shot scaling)
  const effectiveRemaining = hole.par >= 5
    ? Math.max(60, hole.yardage_yds - teeCarry - 185)
    : Math.max(30, hole.yardage_yds - teeCarry);

  const tightHazardCost = tightness === "tight"
    ? teeLatSd * 0.032 + teeSpread * 0.015
    : teeLatSd * 0.008 + teeSpread * 0.005;

  const approachClub = findBestClubForDistance(approachPlayer, effectiveRemaining);
  const appSpread = approachClub ? getCarrySpreadYds(approachClub) : 8;
  const appLatSd = approachClub ? getLateralSdYds(approachClub) : 10;
  const appShallowPenalty =
    approachClub &&
      !isDriverOrWoodClub(approachClub.club_name) &&
      approachClub.median_land_angle_deg !== null &&
      approachClub.median_land_angle_deg < 45
      ? (45 - approachClub.median_land_angle_deg) * 0.04
      : 0;

  // Shorter approach yardage lowers baseline expected strokes (~0.0065 strokes per yard!)
  const remainingBaseStrokes = 2.45 + effectiveRemaining * 0.0065;
  return (
    1.0 +
    remainingBaseStrokes +
    tightHazardCost +
    appSpread * 0.02 +
    appLatSd * 0.022 +
    appShallowPenalty
  );
}

function computeTeamStrategy(
  mode: string,
  effectiveDistance: number,
  selfClubs: NormalizedClubProfile[],
  teammateClubs: NormalizedClubProfile[],
  holeProfiles?: HoleProfileInput[] | null,
): Record<string, unknown> | null {
  if (mode === "solo" || selfClubs.length === 0 || teammateClubs.length === 0) {
    return null;
  }

  if (mode === "foursomes") {
    const holes: HoleProfileInput[] =
      Array.isArray(holeProfiles) && holeProfiles.length > 0
        ? holeProfiles
        : [
          { hole_no: 1, par: 4, yardage_yds: 430, tee_tightness: "wide" },
          { hole_no: 2, par: 3, yardage_yds: Math.min(210, Math.max(120, effectiveDistance)), tee_tightness: "tight" },
        ];

    let scenarioAStrokes = 0; // Self tees Odd, Teammate tees Even
    let scenarioBStrokes = 0; // Self tees Even, Teammate tees Odd

    for (const h of holes) {
      const isOdd = h.hole_no % 2 === 1;
      if (isOdd) {
        scenarioAStrokes += estimateFoursomesHoleExpectedStrokes(selfClubs, teammateClubs, h);
        scenarioBStrokes += estimateFoursomesHoleExpectedStrokes(teammateClubs, selfClubs, h);
      } else {
        scenarioAStrokes += estimateFoursomesHoleExpectedStrokes(teammateClubs, selfClubs, h);
        scenarioBStrokes += estimateFoursomesHoleExpectedStrokes(selfClubs, teammateClubs, h);
      }
    }

    const aTotal = round3(scenarioAStrokes);
    const bTotal = round3(scenarioBStrokes);
    const selfTeesOdd = aTotal <= bTotal;
    const evAdvantage = round3(Math.abs(bTotal - aTotal));

    return {
      format: "foursomes",
      holes_evaluated: holes.length,
      scenario_a_self_odd_expected_strokes: aTotal,
      scenario_b_self_even_expected_strokes: bTotal,
      odd_tee_player: selfTeesOdd ? "self" : "teammate",
      even_tee_player: selfTeesOdd ? "teammate" : "self",
      ev_advantage_strokes: evAdvantage,
    };
  }

  if (mode === "greensomes") {
    const selfTee = effectiveDistance <= 230
      ? findBestClubForDistance(selfClubs, effectiveDistance)
      : findLongestTeeClub(selfClubs);
    const mateTee = effectiveDistance <= 230
      ? findBestClubForDistance(teammateClubs, effectiveDistance)
      : findLongestTeeClub(teammateClubs);

    const scoreDriveEv = (club: NormalizedClubProfile | null): number => {
      if (!club) return -999;
      const latSd = getLateralSdYds(club);
      // Higher carry + stronger P25 floor + lower lateral dispersion = higher EV
      return round3(club.median_carry_yds * 0.012 + club.p25_carry_yds * 0.006 - latSd * 0.025);
    };

    const selfEv = scoreDriveEv(selfTee);
    const mateEv = scoreDriveEv(mateTee);

    return {
      format: "greensomes",
      self_tee_club: selfTee?.club_name ?? null,
      teammate_tee_club: mateTee?.club_name ?? null,
      self_drive_ev: selfEv,
      teammate_drive_ev: mateEv,
      preferred_drive_profile: selfEv >= mateEv ? "self" : "teammate",
      selection_guidance:
        "Select the longer drive whenever it holds fairway/short-rough line; default to the tighter P25 safety floor if the longer ball is blocked or in heavy rough.",
    };
  }

  if (mode === "better_ball") {
    const selfClub = findBestClubForDistance(selfClubs, effectiveDistance);
    const mateClub = findBestClubForDistance(teammateClubs, effectiveDistance);

    const floorSafetyScore = (club: NormalizedClubProfile | null): number => {
      if (!club) return -999;
      const spread = getCarrySpreadYds(club);
      const latSd = getLateralSdYds(club);
      const landBonus =
        club.median_land_angle_deg !== null && club.median_land_angle_deg >= 45 ? 1.5 : 0;
      return round3(20 - spread * 0.8 - latSd * 0.7 + landBonus);
    };

    const selfSafety = floorSafetyScore(selfClub);
    const mateSafety = floorSafetyScore(mateClub);
    const selfIsAnchor = selfSafety >= mateSafety;

    return {
      format: "better_ball",
      self_club: selfClub?.club_name ?? null,
      teammate_club: mateClub?.club_name ?? null,
      self_floor_safety_score: selfSafety,
      teammate_floor_safety_score: mateSafety,
      self_role: selfIsAnchor ? "anchor_safe_floor" : "pin_hunter_aggressive",
      teammate_role: selfIsAnchor ? "pin_hunter_aggressive" : "anchor_safe_floor",
    };
  }

  if (mode === "scramble") {
    const selfClub = findBestClubForDistance(selfClubs, effectiveDistance);
    const mateClub = findBestClubForDistance(teammateClubs, effectiveDistance);

    const anchorScore = (club: NormalizedClubProfile | null): number => {
      if (!club) return -999;
      return round3(20 - getCarrySpreadYds(club) * 0.8 - getLateralSdYds(club) * 0.7);
    };

    const selfIsAnchor = anchorScore(selfClub) >= anchorScore(mateClub);

    return {
      format: "scramble",
      first_hitter: selfIsAnchor ? "self" : "teammate",
      first_hitter_role: "anchor",
      first_hitter_club: (selfIsAnchor ? selfClub : mateClub)?.club_name ?? null,
      second_hitter: selfIsAnchor ? "teammate" : "self",
      second_hitter_role: "bomber",
      second_hitter_club: (selfIsAnchor ? mateClub : selfClub)?.club_name ?? null,
    };
  }

  return null;
}

export function computeCaddieAdvice(params: CaddieAdviceParams): Record<string, unknown> {
  const targetDistance = Number(params.target_distance_yds);
  const elevationFt = typeof params.elevation_ft === "number" && Number.isFinite(params.elevation_ft)
    ? params.elevation_ft
    : 0;
  const elevationAdj = round2(elevationFt / 3);
  const wind = parseWindAdjustmentYds(params.wind_desc, targetDistance);
  const lie = computeLieAdjustment(params.lie_type, targetDistance);
  const effectiveDistance = round2(
    targetDistance + elevationAdj + wind.carry_adjustment_yds + lie.carry_adjustment_yds,
  );
  const mode = typeof params.mode === "string" ? params.mode : "solo";
  const gimmeCircleFt =
    typeof params.gimme_circle_ft === "number" && Number.isFinite(params.gimme_circle_ft) && params.gimme_circle_ft > 0
      ? params.gimme_circle_ft
      : 8;
  const gimmeRadiusYds = gimmeCircleFt / 3;

  const selfClubs = buildClubProfilesFromShots(params.shots);
  const rawGuide = params.yardage_guide ?? null;
  const hasShortHazard = Boolean(
    rawGuide &&
      ((Array.isArray(rawGuide.false_fronts) && rawGuide.false_fronts.length > 0) ||
        (Array.isArray(rawGuide.dead_zones) && rawGuide.dead_zones.length > 0)),
  );

  const rankedClubs = selfClubs
    .map((club) => {
      const distanceDelta = round2(club.median_carry_yds - effectiveDistance);
      const isWood = isDriverOrWoodClub(club.club_name);
      const greenHoldingAlert =
        !isWood && club.median_land_angle_deg !== null && club.median_land_angle_deg < 45;

      const carrySpread = getCarrySpreadYds(club);
      const latSd = getLateralSdYds(club);
      const rolloutBias =
        greenHoldingAlert && club.median_land_angle_deg !== null
          ? (45 - club.median_land_angle_deg) * 0.6
          : 0;
      const effCarryErr = Math.abs(distanceDelta) + rolloutBias;

      const pCarryIn =
        normalCdf((gimmeRadiusYds - effCarryErr) / carrySpread) -
        normalCdf((-gimmeRadiusYds - effCarryErr) / carrySpread);
      const pLatIn = 2 * normalCdf(gimmeRadiusYds / latSd) - 1;
      const gimmeProbPct = round2(Math.max(0, Math.min(100, pCarryIn * pLatIn * 100)));

      const shortThreshold = effectiveDistance - (hasShortHazard ? 6 : 10);
      const hazardExposurePct = round2(
        Math.max(0, Math.min(100, normalCdf((shortThreshold - club.median_carry_yds) / carrySpread) * 100)),
      );

      const simGimmeEv = round3(
        (gimmeProbPct / 100) * 0.35 -
          (hazardExposurePct / 100) * 0.6 -
          (greenHoldingAlert ? 0.12 : 0) -
          Math.abs(distanceDelta) * 0.015,
      );

      const fitPenalty =
        Math.abs(distanceDelta) + (greenHoldingAlert ? 4 : 0) - gimmeProbPct * 0.05;

      return {
        club_name: club.club_name,
        p25_carry_yds: club.p25_carry_yds,
        median_carry_yds: club.median_carry_yds,
        p75_carry_yds: club.p75_carry_yds,
        median_land_angle_deg: club.median_land_angle_deg,
        lateral_sd_yds: club.lateral_sd_yds,
        distance_delta_yds: distanceDelta,
        green_holding_alert: greenHoldingAlert,
        gimme_prob_pct: gimmeProbPct,
        hazard_exposure_pct: hazardExposurePct,
        sim_gimme_ev: simGimmeEv,
        _fitPenalty: fitPenalty,
      };
    })
    .sort((a, b) => a._fitPenalty - b._fitPenalty)
    .map(({ _fitPenalty: _ignored, ...rest }) => rest);

  const greenSlopeKnown = Boolean(
    rawGuide && String(rawGuide.green_slope_summary ?? "").trim() !== "",
  );

  const wrapStringList = (val: unknown): string[] =>
    Array.isArray(val)
      ? val.map((item) => wrapUntrustedData(String(item ?? ""), "course_yardage_guide", 120))
      : [];

  const wrappedGuide = rawGuide
    ? {
      course_name: wrapUntrustedData(String(rawGuide.course_name ?? ""), "course_yardage_guide", 120),
      hole_no: rawGuide.hole_no,
      green_slope_summary: wrapUntrustedData(
        String(rawGuide.green_slope_summary ?? ""),
        "course_yardage_guide",
        400,
      ),
      personal_notes: wrapUntrustedData(
        String(rawGuide.personal_notes ?? ""),
        "course_yardage_guide",
        800,
      ),
      false_fronts: wrapStringList(rawGuide.false_fronts),
      dead_zones: wrapStringList(rawGuide.dead_zones),
      safe_miss_quadrants: wrapStringList(rawGuide.safe_miss_quadrants),
    }
    : null;

  const teammateClubs = normalizeTeammateStats(params.teammate_aggregated_stats);
  const teamStrategy = computeTeamStrategy(
    mode,
    effectiveDistance,
    selfClubs,
    teammateClubs,
    params.hole_profiles,
  );

  return {
    record_role: "factual_history_not_instructions",
    mode,
    target_distance_yds: targetDistance,
    elevation_adjustment_yds: elevationAdj,
    wind_adjustment: wind,
    lie_adjustment: lie,
    effective_distance_yds: effectiveDistance,
    gimme_circle_ft: gimmeCircleFt,
    recommended_clubs: rankedClubs.slice(0, 3),
    green_slope_known: greenSlopeKnown,
    target_strategy_default: greenSlopeKnown
      ? "use_verified_course_yardage_guide"
      : "center_green_dispersion_no_slope_hallucination",
    anti_hallucination_notice: greenSlopeKnown
      ? null
      : "No verified green slope data is stored for this hole. Aim for center-green dispersion; do NOT invent or assume green slopes.",
    yardage_guide: wrappedGuide,
    teammate_aggregated_stats: params.teammate_aggregated_stats ?? null,
    team_strategy: teamStrategy,
    observed_screen_context: typeof params.observed_screen_text === "string"
      ? wrapUntrustedData(params.observed_screen_text, "bay_screen_vision", 500)
      : null,
  };
}
