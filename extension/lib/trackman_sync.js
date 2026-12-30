// Pure Web Standard TrackMan -> Holistic Golf Coach transformation & auth helpers.
// Shared by extension/background.js and tested directly in Node 26.

export const GRAPHQL_URL = "https://api.trackmangolf.com/graphql";
export const DEFAULT_PUBLIC_CONFIG_URL = "https://keith-mcclellan.github.io/golf-coach/public-config.json";
export const DEFAULT_SUPABASE_URL = "https://agqjpytysbszxbidloen.supabase.co";

export const MPS_TO_MPH = 2.2369362920544;
export const M_TO_YD = 1.0936132983377;
export const M_TO_FT = 3.2808398950131;
export const M_TO_IN = 39.370078740157;
export const M_TO_MM = 1000.0;

const MAX_SHOTS_PER_ROUND = 200;
const MAX_SHOTS_PER_PRACTICE_SESSION = 250;

const POSITIVE_ONLY_FIELDS = new Set([
  "clubSpeed",
  "ballSpeed",
  "smashFactor",
  "spinRate",
  "ballSpin",
  "carry",
  "carryActual",
  "total",
  "totalActual",
]);

const ALLOWED_MEASUREMENT_KEYS = new Set([
  "carry_yds",
  "total_yds",
  "club_speed_mph",
  "ball_speed_mph",
  "smash_factor",
  "spin_rate_rpm",
  "launch_angle_deg",
  "land_angle_deg",
  "attack_angle_deg",
  "club_path_deg",
  "face_angle_deg",
  "face_to_path_deg",
  "carry_side_yds",
  "total_side_yds",
  "curve_yds",
  "max_height_ft",
  "impact_offset_mm",
  "impact_height_mm",
  "low_point_distance_in",
  "strokes_gained",
]);

export const Q_PROFILE_AND_HCP = `
query ProfileAndHcp {
  me {
    profile { dexterity outdoorHandicap }
    hcp { currentHcp }
  }
}
`;

export const Q_COURSE_ROUNDS_FULL = `
query CourseRoundsFull($skip: Int, $take: Int) {
  me {
    scorecards(skip: $skip, take: $take) {
      id
      kind
      isTeamScorecard
      createdAt
      startedAt
      finishedAt
      course { displayName }
      teeName
      par
      totalDistance
      greenStimp
      numberOfHolesPlayed
      isCompleted
      grossScore
      netScore
      toPar
      gameSettings {
        puttingSettings {
          puttingMode
          autoGimmie
          gimmieDistance
          twoPutt
        }
      }
      holes {
        holeNumber
        par
        strokeIndex
        distance
        grossScore
        putts
        gimmeWasGiven
        shots {
          shotNumber
          club
          launchLie
          finalLie
          shotsToAdd
          launchTime
          measurement {
            clubSpeed
            attackAngle
            clubPath
            faceAngle
            faceToPath
            lowPointDistance
            impactOffset
            impactHeight
            ballSpeed
            smashFactor
            launchAngle
            spinRate
            curve
            maxHeight
            landingAngle
            carry
            total
            carrySide
            totalSide
            distanceFromPin
            tempo
            backswingTime
            forwardswingTime
          }
        }
      }
    }
  }
}
`;

export const Q_LIST_ACTIVITIES = `
query ListActivities($skip: Int, $take: Int, $timeFrom: DateTime) {
  me {
    activities(skip: $skip, take: $take, timeFrom: $timeFrom, includeHidden: false) {
      totalCount
      items {
        __typename
        id
        time
        kind
      }
    }
  }
}
`;

export const Q_GET_PRACTICE_SESSION = `
query GetPracticeSession($id: ID!) {
  node(id: $id) {
    __typename
    ... on PlayerActivity {
      id
      time
      kind
    }
    ... on ShotAnalysisSessionActivity {
      reportLink
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath lowPointDistance
          impactOffset impactHeight ballSpeed smashFactor launchAngle spinRate
          landingAngle carry total carrySide tempo backswingTime forwardswingTime
          reducedAccuracy
        }
      }
    }
    ... on VirtualRangeSessionActivity {
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath lowPointDistance
          impactOffset impactHeight ballSpeed smashFactor launchAngle spinRate
          landingAngle carry total carrySide tempo backswingTime forwardswingTime
          reducedAccuracy
        }
      }
    }
    ... on SimulatorSessionActivity {
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath lowPointDistance
          impactOffset impactHeight ballSpeed smashFactor launchAngle spinRate
          landingAngle carry total carrySide tempo backswingTime forwardswingTime
          reducedAccuracy
        }
      }
    }
    ... on SessionActivity {
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath lowPointDistance
          impactOffset impactHeight ballSpeed smashFactor launchAngle spinRate
          landingAngle carry total carrySide tempo backswingTime forwardswingTime
          reducedAccuracy
        }
      }
    }
  }
}
`;

export const PRACTICE_TYPENAMES = new Set([
  "ShotAnalysisSessionActivity",
  "VirtualRangeSessionActivity",
  "SimulatorSessionActivity",
  "MapMyBagSessionActivity",
  "SessionActivity",
]);

function cleanNum(val, positiveOnly = false) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  if (positiveOnly && n <= 0) return null;
  return n;
}

function roundTo(n, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function cleanText(val, maxLen = 120) {
  return String(val ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function convertMeasurementToImperial(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  const get = (k) => cleanNum(raw[k], POSITIVE_ONLY_FIELDS.has(k));

  const clubSpeed = get("clubSpeed");
  if (clubSpeed !== null) out.club_speed_mph = roundTo(clubSpeed * MPS_TO_MPH, 2);

  const ballSpeed = get("ballSpeed");
  if (ballSpeed !== null) out.ball_speed_mph = roundTo(ballSpeed * MPS_TO_MPH, 2);

  const smash = get("smashFactor");
  if (smash !== null) out.smash_factor = roundTo(smash, 3);

  const spin = get("spinRate") ?? get("ballSpin");
  if (spin !== null) out.spin_rate_rpm = Math.round(spin);

  const carry = get("carry") ?? get("carryActual");
  if (carry !== null) out.carry_yds = roundTo(carry * M_TO_YD, 2);

  const total = get("total") ?? get("totalActual");
  if (total !== null) out.total_yds = roundTo(total * M_TO_YD, 2);

  const carrySide = get("carrySide") ?? get("carrySideActual");
  if (carrySide !== null) out.carry_side_yds = roundTo(carrySide * M_TO_YD, 2);

  const totalSide = get("totalSide") ?? get("totalSideActual");
  if (totalSide !== null) out.total_side_yds = roundTo(totalSide * M_TO_YD, 2);

  const curve = get("curve") ?? get("curveActual");
  if (curve !== null) out.curve_yds = roundTo(curve * M_TO_YD, 2);

  const maxHeight = get("maxHeight");
  if (maxHeight !== null) out.max_height_ft = roundTo(maxHeight * M_TO_FT, 2);

  const impactOffset = get("impactOffset");
  if (impactOffset !== null) out.impact_offset_mm = roundTo(impactOffset * M_TO_MM, 2);

  const impactHeight = get("impactHeight");
  if (impactHeight !== null) out.impact_height_mm = roundTo(impactHeight * M_TO_MM, 2);

  const lowPoint = get("lowPointDistance");
  if (lowPoint !== null) out.low_point_distance_in = roundTo(lowPoint * M_TO_IN, 2);

  const angleMap = [
    ["launchAngle", "launch_angle_deg"],
    ["landingAngle", "land_angle_deg"],
    ["attackAngle", "attack_angle_deg"],
    ["clubPath", "club_path_deg"],
    ["faceAngle", "face_angle_deg"],
    ["faceToPath", "face_to_path_deg"],
  ];
  for (const [src, dst] of angleMap) {
    const v = get(src);
    if (v !== null) out[dst] = roundTo(v, 2);
  }

  const tempo = get("tempo");
  if (tempo !== null && tempo > 0) {
    out.tempo_3_to_1 = roundTo(tempo, 2);
  } else {
    const bs = get("backswingTime");
    const fs = get("forwardswingTime");
    if (bs !== null && fs !== null && bs > 0 && fs > 0) {
      out.tempo_3_to_1 = roundTo(bs / fs, 2);
    }
  }

  return out;
}

function filterAllowedMeasurement(obj) {
  const cleaned = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!ALLOWED_MEASUREMENT_KEYS.has(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) cleaned[k] = v;
  }
  return cleaned;
}

export function normalizeScorecardsToBatchRounds(scorecards) {
  if (!Array.isArray(scorecards)) return [];
  const rounds = [];

  for (const sc of scorecards) {
    if (!sc || typeof sc !== "object") continue;
    const courseName = cleanText(sc.course?.displayName ?? sc.course, 120);
    if (!courseName) continue;

    const grossScore = Number.isInteger(sc.grossScore) && sc.grossScore > 0 ? sc.grossScore : null;
    const holes = Array.isArray(sc.holes) ? sc.holes : [];
    const shots = [];

    for (const hole of holes) {
      if (!hole || typeof hole !== "object") continue;
      const holeNo = Number(hole.holeNumber);
      if (!Number.isInteger(holeNo) || holeNo < 1 || holeNo > 18) continue;

      const holeDistM = cleanNum(hole.distance, true);
      let prevEndYds = holeDistM !== null ? roundTo(holeDistM * M_TO_YD, 1) : null;
      const holeShots = Array.isArray(hole.shots) ? hole.shots : [];
      const gimmeOnHole = hole.gimmeWasGiven === true;

      for (let i = 0; i < holeShots.length; i += 1) {
        if (shots.length >= MAX_SHOTS_PER_ROUND) break;
        const sh = holeShots[i];
        if (!sh || typeof sh !== "object") continue;
        const shotNo = Number.isInteger(sh.shotNumber) && sh.shotNumber >= 1 ? sh.shotNumber : i + 1;
        const rawM = sh.measurement && typeof sh.measurement === "object" ? sh.measurement : {};
        const imp = convertMeasurementToImperial(rawM);

        const distPinM = cleanNum(rawM.distanceFromPin, false);
        const endDistYds = distPinM !== null && distPinM >= 0
          ? roundTo(distPinM * M_TO_YD, 2)
          : null;
        const startDistYds = prevEndYds;
        if (endDistYds !== null) prevEndYds = endDistYds;

        const isLastShotOnHole = i === holeShots.length - 1;
        const penalties = Number.isInteger(sh.shotsToAdd) && sh.shotsToAdd > 0 ? sh.shotsToAdd : 0;

        shots.push({
          hole_no: holeNo,
          shot_no: shotNo,
          club: cleanText(sh.club || "Unknown", 48) || "Unknown",
          start_dist_yds: startDistYds,
          end_dist_yds: endDistYds,
          start_lie: cleanText(sh.launchLie || "fairway", 32) || "fairway",
          end_lie: cleanText(sh.finalLie || "fairway", 32) || "fairway",
          penalty_strokes: penalties,
          gimme_given: Boolean(gimmeOnHole && isLastShotOnHole),
          reduced_accuracy: rawM.reducedAccuracy === true,
          measurement_json: filterAllowedMeasurement(imp),
        });
      }
    }

    // Skip aborted 0-score / 0-shot placeholder rounds
    if (grossScore === null && shots.length === 0) continue;

    const puttingRaw = sc.gameSettings?.puttingSettings ?? {};
    const puttingSettings = {};
    const gimmeDistM = cleanNum(puttingRaw.gimmieDistance, true);
    if (gimmeDistM !== null) {
      puttingSettings.gimme_circle_ft = roundTo(gimmeDistM * M_TO_FT, 1);
    }
    if (typeof puttingRaw.puttingMode === "string" && puttingRaw.puttingMode.trim()) {
      puttingSettings.putting_mode = cleanText(puttingRaw.puttingMode, 48);
    }
    const greenStimp = cleanNum(sc.greenStimp, true);
    if (greenStimp !== null) {
      puttingSettings.green_stimp = roundTo(greenStimp, 1);
    }

    const roundObj = {
      external_round_id: cleanText(sc.id, 80) || undefined,
      course_name: courseName,
      tee_name: cleanText(sc.teeName, 48),
      env_context: "indoor_mat",
      gross_score: grossScore,
      played_at: sc.startedAt || sc.createdAt || new Date().toISOString(),
      shots,
    };
    if (Object.keys(puttingSettings).length > 0) {
      roundObj.putting_settings_json = puttingSettings;
    }
    rounds.push(roundObj);
  }

  return rounds;
}

export function extractReportUuidFromLink(link) {
  if (typeof link !== "string" || !link.trim()) return null;
  try {
    const u = new URL(link.trim());
    const id = (u.searchParams.get("a") || u.searchParams.get("r") || "").trim().toLowerCase();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function normalizeActivitiesToBatchPractice(activities) {
  if (!Array.isArray(activities)) return [];
  const sessions = [];

  for (const act of activities) {
    if (!act || typeof act !== "object") continue;
    const rawStrokes = Array.isArray(act.strokes) ? act.strokes : [];
    if (rawStrokes.length === 0) continue;

    const shots = [];
    for (const st of rawStrokes.slice(0, MAX_SHOTS_PER_PRACTICE_SESSION)) {
      if (!st || typeof st !== "object") continue;
      const rawM = st.measurement && typeof st.measurement === "object" ? st.measurement : {};
      const imp = convertMeasurementToImperial(rawM);
      shots.push({
        shot_time: st.time || null,
        club_name: cleanText(st.club || "Unknown", 48) || "Unknown",
        reduced_accuracy: rawM.reducedAccuracy === true,
        ...imp,
      });
    }
    if (shots.length === 0) continue;

    const reportUuid = extractReportUuidFromLink(act.reportLink);
    sessions.push({
      ...(reportUuid ? { report_uuid: reportUuid } : {}),
      env_context: "indoor_mat",
      started_at: act.time || new Date().toISOString(),
      shots,
    });
  }

  return sessions;
}

export function extractOidcAccessTokenFromStorageEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  let fallbackToken = null;

  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const key = String(pair[0] ?? "");
    const rawVal = String(pair[1] ?? "");
    if (!rawVal) continue;

    if (rawVal.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawVal);
        if (parsed && typeof parsed.access_token === "string" && parsed.access_token.split(".").length === 3) {
          const exp = Number(parsed.expires_at);
          const notExpired = !Number.isFinite(exp) || exp > nowSec + 30;
          if (/oidc\.user|trackman/i.test(key) && notExpired) {
            return parsed.access_token;
          }
          if (notExpired && !fallbackToken) {
            fallbackToken = parsed.access_token;
          }
        }
      } catch {
        // Ignore non-JSON storage items
      }
    }
  }
  return fallbackToken;
}

export function validateSupabaseConfig(supabaseUrl, supabaseAnonKey) {
  const cleanUrl = String(supabaseUrl ?? "").trim().replace(/\/+$/, "");
  const cleanKey = String(supabaseAnonKey ?? "").trim();
  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw new Error("Supabase URL must be a valid https:// URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Supabase URL must use https://");
  }
  if (!cleanKey) {
    throw new Error("Supabase public anon key is required");
  }
  return { supabaseUrl: cleanUrl, supabaseAnonKey: cleanKey };
}

export async function refreshSupabaseSessionIfNeeded(
  session,
  config,
  fetchImpl = fetch,
  nowMs = Date.now(),
) {
  if (!session || typeof session !== "object" || !session.access_token) {
    throw new Error("Please sign in to your Golf Coach account first.");
  }
  const { supabaseUrl, supabaseAnonKey } = validateSupabaseConfig(
    config.supabaseUrl,
    config.supabaseAnonKey,
  );
  const expiresAtMs = Number(session.expires_at ?? 0) * 1000;
  if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs + 120_000) {
    return { session, refreshed: false };
  }
  if (!session.refresh_token) {
    throw new Error("Your Golf Coach session expired. Please sign in again.");
  }

  const res = await fetchImpl(`${supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: supabaseAnonKey,
    },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
    redirect: "error",
  });
  if (!res.ok) {
    throw new Error("Your Golf Coach session expired. Please sign in again.");
  }
  const data = await res.json();
  if (!data?.access_token) {
    throw new Error("Failed to refresh Golf Coach session.");
  }
  const nextSession = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || session.refresh_token,
    expires_at: data.expires_at || Math.floor(nowMs / 1000) + Number(data.expires_in || 3600),
    email: data.user?.email || session.email || "",
    user_id: data.user?.id || session.user_id || "",
  };
  return { session: nextSession, refreshed: true };
}
