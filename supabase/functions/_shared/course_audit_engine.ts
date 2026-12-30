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
  if (clean === "holed" || clean === "hole" || clean === "in_hole" || clean === "holecup" || clean === "hole_cup") {
    return "holed";
  }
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
    clean.includes("pine_straw") ||
    clean.includes("pinestraw") ||
    clean.includes("scrub") ||
    clean.includes("rock") ||
    clean.includes("earth")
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

const PAR_YARDAGE_BUCKET_NAMES = [
  "Par3 <150",
  "Par3 150-174",
  "Par3 175-199",
  "Par3 200+",
  "Par4 <350",
  "Par4 350-399",
  "Par4 400-434",
  "Par4 435+",
  "Par5 <490",
  "Par5 490-539",
  "Par5 540+",
] as const;

type ParYardageBucketName = (typeof PAR_YARDAGE_BUCKET_NAMES)[number];

const CHUNK_LABELS: Record<number, string> = {
  1: "Holes 1-3 (Start)",
  2: "Holes 4-6",
  3: "Holes 7-9 (Pre-Turn)",
  4: "Holes 10-12 (Post-Turn)",
  5: "Holes 13-15",
  6: "Holes 16-18 (Closing)",
};

interface ParsedHole {
  hole_no: number;
  par: number;
  gross_score: number;
  stroke_index: number | null;
  yardage_yds: number | null;
}

interface ParsedScorecardRound {
  id: string;
  course_name: string;
  tee_name: string;
  played_at: string;
  date: string;
  round_format: string;
  par: number;
  gross_score: number;
  holes: ParsedHole[];
  all_par3: boolean;
}

function parseRoundHoles(raw: unknown): ParsedHole[] {
  if (!Array.isArray(raw)) return [];
  const holes: ParsedHole[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const h = item as Record<string, unknown>;
    const hole_no = Number(h.hole_no ?? h.hole);
    const par = Number(h.par);
    const gross_score = Number(h.gross_score ?? h.score);
    if (
      !Number.isInteger(hole_no) ||
      hole_no < 1 ||
      hole_no > 18 ||
      !Number.isInteger(par) ||
      par < 3 ||
      par > 6 ||
      !Number.isInteger(gross_score) ||
      gross_score < 1 ||
      gross_score > 25
    ) {
      continue;
    }
    const siRaw = Number(h.stroke_index ?? h.si);
    const ydsRaw = Number(h.yardage_yds ?? h.yds);
    holes.push({
      hole_no,
      par,
      gross_score,
      stroke_index: Number.isInteger(siRaw) && siRaw >= 1 && siRaw <= 18 ? siRaw : null,
      yardage_yds: Number.isFinite(ydsRaw) && ydsRaw > 0 ? Math.round(ydsRaw) : null,
    });
  }
  holes.sort((a, b) => a.hole_no - b.hole_no);
  return holes;
}

function classifyParYardageBucket(par: number, yds: number): ParYardageBucketName | null {
  if (par === 3) {
    if (yds < 150) return "Par3 <150";
    if (yds < 175) return "Par3 150-174";
    if (yds < 200) return "Par3 175-199";
    return "Par3 200+";
  }
  if (par === 4) {
    if (yds < 350) return "Par4 <350";
    if (yds < 400) return "Par4 350-399";
    if (yds < 435) return "Par4 400-434";
    return "Par4 435+";
  }
  if (par === 5) {
    if (yds < 490) return "Par5 <490";
    if (yds < 540) return "Par5 490-539";
    return "Par5 540+";
  }
  return null;
}

function pctOf(count: number, total: number): number | null {
  if (total <= 0) return null;
  return round2((count / total) * 100);
}

export function computeScorecardAnalytics(rounds: Array<Record<string, unknown>>) {
  const parsed: ParsedScorecardRound[] = [];
  for (const r of rounds) {
    const holes = parseRoundHoles(r.holes_json ?? r.holes);
    if (holes.length === 0) continue;
    const sumPar = holes.reduce((acc, h) => acc + h.par, 0);
    const sumGross = holes.reduce((acc, h) => acc + h.gross_score, 0);
    const roundPar = typeof r.par === "number" && Number.isInteger(r.par) && r.par > 0
      ? r.par
      : sumPar;
    const roundGross =
      typeof r.gross_score === "number" && Number.isInteger(r.gross_score) && r.gross_score > 0
        ? r.gross_score
        : sumGross;
    const playedAt = typeof r.played_at === "string" && r.played_at.length >= 10
      ? r.played_at
      : "";
    const allPar3 = holes.every((h) => h.par === 3);
    parsed.push({
      id: String(r.id ?? ""),
      course_name: String(r.course_name ?? "Unknown"),
      tee_name: String(r.tee_name ?? ""),
      played_at: playedAt,
      date: playedAt ? playedAt.slice(0, 10) : "",
      round_format: String(r.round_format ?? "individual").trim().toLowerCase() || "individual",
      par: roundPar,
      gross_score: roundGross,
      holes,
      all_par3: allPar3,
    });
  }

  if (parsed.length === 0) return null;

  const isIndividual = (r: ParsedScorecardRound) => r.round_format === "individual";
  const full18Ind = parsed.filter((r) => isIndividual(r) && !r.all_par3 && r.holes.length === 18);
  const partialFullInd = parsed.filter(
    (r) => isIndividual(r) && !r.all_par3 && r.holes.length >= 9 && r.holes.length < 18,
  );
  const par3Ind = parsed.filter((r) => isIndividual(r) && r.all_par3 && r.holes.length >= 6);
  const fullCourseRounds = [...full18Ind, ...partialFullInd];

  // Gross bell curve & Front 9 / Back 9 across 18-hole full individual rounds
  const grosses = full18Ind.map((r) => r.gross_score);
  const toPars = full18Ind.map((r) => r.gross_score - r.par);
  const front9s = full18Ind.map((r) =>
    r.holes.filter((h) => h.hole_no <= 9).reduce((s, h) => s + h.gross_score, 0)
  );
  const back9s = full18Ind.map((r) =>
    r.holes.filter((h) => h.hole_no >= 10).reduce((s, h) => s + h.gross_score, 0)
  );

  const front9Avg = mean(front9s, 2);
  const back9Avg = mean(back9s, 2);
  const back9Fade =
    front9Avg !== null && back9Avg !== null ? round2(back9Avg - front9Avg) : null;

  const grossBellCurve = full18Ind.length > 0
    ? {
      mean: mean(grosses, 2),
      median: percentile(grosses, 0.5),
      sd: sampleStdDev(grosses),
      min: Math.min(...grosses),
      max: Math.max(...grosses),
      to_par_mean: mean(toPars, 2),
      to_par_median: percentile(toPars, 0.5),
    }
    : null;

  // Hole-level accumulators across fullCourseRounds
  const distCounts = {
    eagle_plus: 0,
    birdie: 0,
    par: 0,
    bogey: 0,
    double: 0,
    triple_plus: 0,
  };
  let totalFullHoles = 0;
  let totalStrokesOverPar = 0;
  let doublePlusCount = 0;
  let doublePlusOverPar = 0;
  let triplePlusCount = 0;
  let triplePlusOverPar = 0;

  const byPar: Record<3 | 4 | 5, number[]> = { 3: [], 4: [], 5: [] };
  const byBucket = new Map<ParYardageBucketName, number[]>();
  for (const b of PAR_YARDAGE_BUCKET_NAMES) byBucket.set(b, []);
  const byChunk: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  const carryOver: Record<
    "after_birdie_plus" | "after_par" | "after_bogey" | "after_double" | "after_triple_plus",
    number[]
  > = {
    after_birdie_plus: [],
    after_par: [],
    after_bogey: [],
    after_double: [],
    after_triple_plus: [],
  };

  const blowupHoles: Array<{
    date: string;
    course_name: string;
    hole_no: number;
    par: number;
    yardage_yds: number | null;
    gross_score: number;
    to_par: number;
  }> = [];

  for (const r of fullCourseRounds) {
    let prevHoleNo: number | null = null;
    let prevRel: number | null = null;
    for (const h of r.holes) {
      const rel = h.gross_score - h.par;
      totalFullHoles += 1;
      totalStrokesOverPar += rel;

      if (rel <= -2) distCounts.eagle_plus += 1;
      else if (rel === -1) distCounts.birdie += 1;
      else if (rel === 0) distCounts.par += 1;
      else if (rel === 1) distCounts.bogey += 1;
      else if (rel === 2) distCounts.double += 1;
      else distCounts.triple_plus += 1;

      if (rel >= 2) {
        doublePlusCount += 1;
        doublePlusOverPar += rel;
      }
      if (rel >= 3) {
        triplePlusCount += 1;
        triplePlusOverPar += rel;
        blowupHoles.push({
          date: r.date,
          course_name: r.course_name,
          hole_no: h.hole_no,
          par: h.par,
          yardage_yds: h.yardage_yds,
          gross_score: h.gross_score,
          to_par: rel,
        });
      }

      if (h.par === 3 || h.par === 4 || h.par === 5) {
        byPar[h.par].push(rel);
      }

      if (h.yardage_yds !== null) {
        const b = classifyParYardageBucket(h.par, h.yardage_yds);
        if (b) byBucket.get(b)!.push(rel);
      }

      const chunk = Math.floor((h.hole_no - 1) / 3) + 1;
      if (chunk >= 1 && chunk <= 6) {
        byChunk[chunk].push(rel);
      }

      if (prevRel !== null && prevHoleNo !== null && h.hole_no === prevHoleNo + 1) {
        if (prevRel <= -1) carryOver.after_birdie_plus.push(rel);
        else if (prevRel === 0) carryOver.after_par.push(rel);
        else if (prevRel === 1) carryOver.after_bogey.push(rel);
        else if (prevRel === 2) carryOver.after_double.push(rel);
        else carryOver.after_triple_plus.push(rel);
      }
      prevHoleNo = h.hole_no;
      prevRel = rel;
    }
  }

  const roundsEquiv = totalFullHoles > 0 ? totalFullHoles / 18 : 0;
  const formatDist = (count: number) => ({
    count,
    pct: pctOf(count, totalFullHoles),
    per_18: roundsEquiv > 0 ? round2(count / roundsEquiv) : null,
  });

  const formatParGroup = (parNum: 3 | 4 | 5) => {
    const rels = byPar[parNum];
    const avgRel = mean(rels, 2);
    const birdies = rels.filter((x) => x <= -1).length;
    const doubles = rels.filter((x) => x >= 2).length;
    const triples = rels.filter((x) => x >= 3).length;
    return {
      n: rels.length,
      avg_to_par: avgRel,
      avg_score: avgRel !== null ? round2(parNum + avgRel) : null,
      birdie_plus_pct: pctOf(birdies, rels.length),
      double_plus_pct: pctOf(doubles, rels.length),
      triple_plus_pct: pctOf(triples, rels.length),
    };
  };

  const parYardageBuckets: Record<
    ParYardageBucketName,
    {
      n: number;
      avg_to_par: number | null;
      double_plus_count: number;
      double_plus_pct: number | null;
      triple_plus_count: number;
      triple_plus_pct: number | null;
    }
  > = {} as never;

  for (const b of PAR_YARDAGE_BUCKET_NAMES) {
    const rels = byBucket.get(b)!;
    const dbl = rels.filter((x) => x >= 2).length;
    const trp = rels.filter((x) => x >= 3).length;
    parYardageBuckets[b] = {
      n: rels.length,
      avg_to_par: mean(rels, 2),
      double_plus_count: dbl,
      double_plus_pct: pctOf(dbl, rels.length),
      triple_plus_count: trp,
      triple_plus_pct: pctOf(trp, rels.length),
    };
  }

  const threeHoleChunks = [1, 2, 3, 4, 5, 6].map((chunk) => {
    const rels = byChunk[chunk];
    const avgHole = mean(rels, 2);
    const dbl = rels.filter((x) => x >= 2).length;
    const trp = rels.filter((x) => x >= 3).length;
    return {
      chunk,
      label: CHUNK_LABELS[chunk],
      n: rels.length,
      avg_to_par_per_hole: avgHole,
      avg_to_par_per_3_holes: avgHole !== null ? round2(avgHole * 3) : null,
      double_plus_pct: pctOf(dbl, rels.length),
      triple_plus_pct: pctOf(trp, rels.length),
    };
  });

  const formatCarryOver = (rels: number[]) => {
    const parOrBetter = rels.filter((x) => x <= 0).length;
    const dbl = rels.filter((x) => x >= 2).length;
    return {
      n: rels.length,
      next_hole_avg_to_par: mean(rels, 2),
      par_or_better_pct: pctOf(parOrBetter, rels.length),
      next_hole_double_plus_pct: pctOf(dbl, rels.length),
    };
  };

  // Same-day multi-round sequencing across full18Ind
  const byDay = new Map<string, ParsedScorecardRound[]>();
  for (const r of full18Ind) {
    if (!r.date) continue;
    const list = byDay.get(r.date) ?? [];
    list.push(r);
    byDay.set(r.date, list);
  }
  const r1ToPars: number[] = [];
  const r2ToPars: number[] = [];
  const multiDays: Array<{
    date: string;
    rounds: Array<{ course_name: string; gross_score: number; to_par: number; played_at: string }>;
  }> = [];

  for (const [date, dayRounds] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (dayRounds.length < 2) continue;
    const sorted = [...dayRounds].sort((a, b) => a.played_at.localeCompare(b.played_at));
    r1ToPars.push(sorted[0].gross_score - sorted[0].par);
    r2ToPars.push(sorted[1].gross_score - sorted[1].par);
    multiDays.push({
      date,
      rounds: sorted.map((r) => ({
        course_name: r.course_name,
        gross_score: r.gross_score,
        to_par: r.gross_score - r.par,
        played_at: r.played_at,
      })),
    });
  }
  const r1AvgTp = mean(r1ToPars, 2);
  const r2AvgTp = mean(r2ToPars, 2);
  const r2Vs1Delta = r1AvgTp !== null && r2AvgTp !== null ? round2(r2AvgTp - r1AvgTp) : null;

  // Per-course controlled labs (courses with >= 2 full 18-hole individual rounds)
  const byCourse = new Map<string, ParsedScorecardRound[]>();
  for (const r of full18Ind) {
    const list = byCourse.get(r.course_name) ?? [];
    list.push(r);
    byCourse.set(r.course_name, list);
  }
  const courseLabs = [...byCourse.entries()]
    .filter(([, list]) => list.length >= 2)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([course_name, list]) => {
      const sortedList = [...list].sort((a, b) => b.played_at.localeCompare(a.played_at));
      const holeMap = new Map<
        number,
        {
          hole_no: number;
          par: number;
          yardage_yds: number | null;
          stroke_index: number | null;
          rels: number[];
          scores: number[];
        }
      >();
      for (const r of sortedList) {
        for (const h of r.holes) {
          const entry = holeMap.get(h.hole_no) ?? {
            hole_no: h.hole_no,
            par: h.par,
            yardage_yds: h.yardage_yds,
            stroke_index: h.stroke_index,
            rels: [],
            scores: [],
          };
          entry.rels.push(h.gross_score - h.par);
          entry.scores.push(h.gross_score);
          holeMap.set(h.hole_no, entry);
        }
      }
      const holeStats = [...holeMap.values()].map((h) => ({
        hole_no: h.hole_no,
        par: h.par,
        yardage_yds: h.yardage_yds,
        stroke_index: h.stroke_index,
        avg_to_par: mean(h.rels, 2) ?? 0,
        scores: h.scores,
      }));
      const worstHoles = [...holeStats]
        .sort((a, b) => b.avg_to_par - a.avg_to_par || a.hole_no - b.hole_no)
        .slice(0, 6);
      const bestHoles = [...holeStats]
        .sort((a, b) => a.avg_to_par - b.avg_to_par || a.hole_no - b.hole_no)
        .slice(0, 4);

      return {
        course_name,
        rounds_played: sortedList.length,
        scores: sortedList.map((r) => r.gross_score),
        avg_gross: mean(sortedList.map((r) => r.gross_score), 2),
        avg_to_par: mean(sortedList.map((r) => r.gross_score - r.par), 2),
        worst_holes: worstHoles,
        best_holes: bestHoles,
      };
    });

  // Sort blow-up holes by to_par desc, then date desc, then hole_no asc
  blowupHoles.sort(
    (a, b) => b.to_par - a.to_par || b.date.localeCompare(a.date) || a.hole_no - b.hole_no,
  );

  // Par-3 / Pitch-and-Putt summary
  const par3Rels = par3Ind.flatMap((r) => r.holes.map((h) => h.gross_score - h.par));
  const par3Dbl = par3Rels.filter((x) => x >= 2).length;
  const par3Summary = par3Ind.length > 0
    ? {
      rounds_count: par3Ind.length,
      total_holes: par3Rels.length,
      avg_to_par_per_hole: mean(par3Rels, 2),
      double_plus_count: par3Dbl,
      double_plus_pct: pctOf(par3Dbl, par3Rels.length),
    }
    : null;

  return {
    full_rounds_count: full18Ind.length,
    partial_full_rounds_count: partialFullInd.length,
    par3_rounds_count: par3Ind.length,
    total_full_course_holes: totalFullHoles,
    gross_bell_curve: grossBellCurve,
    front_9_avg: front9Avg,
    back_9_avg: back9Avg,
    back_9_fade_strokes: back9Fade,
    score_distribution: {
      eagle_plus: formatDist(distCounts.eagle_plus),
      birdie: formatDist(distCounts.birdie),
      par: formatDist(distCounts.par),
      bogey: formatDist(distCounts.bogey),
      double: formatDist(distCounts.double),
      triple_plus: formatDist(distCounts.triple_plus),
    },
    double_plus_count: doublePlusCount,
    triple_plus_count: triplePlusCount,
    strokes_over_par_per_18: roundsEquiv > 0 ? round2(totalStrokesOverPar / roundsEquiv) : null,
    double_plus_strokes_per_18: roundsEquiv > 0 ? round2(doublePlusOverPar / roundsEquiv) : null,
    double_plus_pct_of_over_par: totalStrokesOverPar > 0
      ? round2((doublePlusOverPar / totalStrokesOverPar) * 100)
      : null,
    triple_plus_strokes_per_18: roundsEquiv > 0 ? round2(triplePlusOverPar / roundsEquiv) : null,
    par_breakdown: {
      par_3: formatParGroup(3),
      par_4: formatParGroup(4),
      par_5: formatParGroup(5),
    },
    par_yardage_buckets: parYardageBuckets,
    three_hole_chunks: threeHoleChunks,
    emotional_carry_over: {
      after_birdie_plus: formatCarryOver(carryOver.after_birdie_plus),
      after_par: formatCarryOver(carryOver.after_par),
      after_bogey: formatCarryOver(carryOver.after_bogey),
      after_double: formatCarryOver(carryOver.after_double),
      after_triple_plus: formatCarryOver(carryOver.after_triple_plus),
    },
    same_day_sequencing: {
      multi_round_days: multiDays.length,
      round_1_avg_to_par: r1AvgTp,
      round_2_avg_to_par: r2AvgTp,
      round_2_vs_1_delta: r2Vs1Delta,
      days: multiDays,
    },
    course_labs: courseLabs,
    blowup_holes: blowupHoles,
    par3_summary: par3Summary,
  };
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
    scorecard_analytics: computeScorecardAnalytics(rounds),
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
