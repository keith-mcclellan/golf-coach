// Shared bounded batch-ingest helpers used by BOTH /functions/v1/batch-import
// and authenticated MCP tools (ingest_trackman_session & save_coaching_note).
// Pure Web Standard TypeScript — runs identically in Node 26 and Deno.

import { sanitizeExternalText, UUID_REGEX, validateYouTubeVideoId } from "./security.ts";
import { type UserSupabaseClient } from "./supabase_client.ts";
import { classifyMatLieFromImperial, parseValidIsoTimestamp } from "./trackman_adapter.ts";

export const DEFAULT_MAX_BATCH_ROUNDS = 50;
export const DEFAULT_MAX_SHOTS_PER_ROUND = 200;
export const DEFAULT_MAX_SHOTS_PER_PRACTICE_SESSION = 250;
export const DEFAULT_MAX_YOUTUBE_CHUNKS = 500;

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

const ALLOWED_PUTTING_SETTING_KEYS = new Set([
  "gimme_circle_ft",
  "putting_mode",
  "auto_putt_mode",
  "green_stimp",
]);

export class BatchIngestValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "BatchIngestValidationError";
    this.code = code;
    this.status = status;
  }
}

export function sanitizeMeasurementJson(raw: unknown): Record<string, number | string | boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Record<string, number | string | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_MEASUREMENT_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      cleaned[key] = value;
    } else if (typeof value === "boolean") {
      cleaned[key] = value;
    } else if (typeof value === "string") {
      cleaned[key] = sanitizeExternalText(value, 64);
    }
  }
  return cleaned;
}

function sanitizePuttingSettingsJson(raw: unknown): Record<string, number | string | boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Record<string, number | string | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_PUTTING_SETTING_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      cleaned[key] = value;
    } else if (typeof value === "boolean") {
      cleaned[key] = value;
    } else if (typeof value === "string") {
      cleaned[key] = sanitizeExternalText(value, 64);
    }
  }
  return cleaned;
}

function sanitizeHolesJson(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const holes: Array<Record<string, unknown>> = [];
  for (const item of raw.slice(0, 18)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const h = item as Record<string, unknown>;
    const holeNo = Number(h.hole_no ?? h.hole ?? h.holeNumber);
    const par = Number(h.par);
    const gross = Number(h.gross_score ?? h.score ?? h.grossScore);
    if (
      !Number.isInteger(holeNo) ||
      holeNo < 1 ||
      holeNo > 18 ||
      !Number.isInteger(par) ||
      par < 3 ||
      par > 6 ||
      !Number.isInteger(gross) ||
      gross < 1 ||
      gross > 25
    ) {
      continue;
    }
    const entry: Record<string, unknown> = {
      hole_no: holeNo,
      par,
      gross_score: gross,
    };
    const si = Number(h.stroke_index ?? h.si ?? h.strokeIndex);
    if (Number.isInteger(si) && si >= 1 && si <= 18) entry.stroke_index = si;
    const yds = Number(h.yardage_yds ?? h.yds ?? h.distance_yds);
    if (Number.isFinite(yds) && yds > 0) entry.yardage_yds = Math.round(yds);
    const putts = Number(h.putts);
    if (Number.isInteger(putts) && putts >= 0 && putts <= 10) entry.putts = putts;
    if (h.gimme_given === true) entry.gimme_given = true;
    holes.push(entry);
  }
  holes.sort((a, b) => Number(a.hole_no) - Number(b.hole_no));
  return holes;
}

export function parseValidTimestampOrFallback(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "string" && raw.trim() !== "") {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallbackIso;
}

export async function ingestYouTubeChunksBatch(
  db: UserSupabaseClient,
  userId: string,
  payload: {
    channel_handle: unknown;
    coach_name: unknown;
    chunks: unknown;
  },
  options: { maxChunks?: number } = {},
): Promise<{ upserted_count: number }> {
  const maxChunks = options.maxChunks ?? DEFAULT_MAX_YOUTUBE_CHUNKS;
  const channelHandle = sanitizeExternalText(String(payload.channel_handle ?? ""), 64);
  const coachName = sanitizeExternalText(String(payload.coach_name ?? ""), 80);
  const chunks = payload.chunks;
  if (
    !channelHandle ||
    !coachName ||
    !Array.isArray(chunks) ||
    chunks.length === 0 ||
    chunks.length > maxChunks
  ) {
    throw new BatchIngestValidationError(
      "invalid_schema",
      `youtube_chunks requires channel_handle, coach_name, and 1..${maxChunks} chunks`,
    );
  }

  const sanitizedRows: Array<Record<string, unknown>> = [];
  for (const raw of chunks) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new BatchIngestValidationError("invalid_chunk", "Each chunk must be an object");
    }
    const chunk = raw as Record<string, unknown>;
    let videoId: string;
    try {
      videoId = validateYouTubeVideoId(String(chunk.video_id ?? ""));
    } catch (err) {
      throw new BatchIngestValidationError(
        "invalid_video_id",
        err instanceof Error ? err.message : "Invalid video_id",
      );
    }
    const startSec = Number(chunk.start_sec);
    const endSec = Number(chunk.end_sec);
    if (
      !Number.isFinite(startSec) ||
      startSec < 0 ||
      !Number.isFinite(endSec) ||
      endSec < startSec
    ) {
      throw new BatchIngestValidationError(
        "invalid_timestamps",
        "Chunk start_sec/end_sec must be valid non-negative seconds with end_sec >= start_sec",
      );
    }
    const videoTitle = sanitizeExternalText(String(chunk.video_title ?? ""), 200);
    const chunkText = sanitizeExternalText(String(chunk.chunk_text ?? ""), 4000);
    if (!chunkText) {
      throw new BatchIngestValidationError("empty_chunk_text", "chunk_text cannot be empty");
    }
    sanitizedRows.push({
      user_id: userId,
      channel_handle: channelHandle,
      coach_name: coachName,
      record_type: "transcript_chunk",
      video_id: videoId,
      video_title: videoTitle,
      start_sec: Math.floor(startSec),
      end_sec: Math.floor(endSec),
      chunk_text: chunkText,
    });
  }

  const upserted = await db.insert("coach_knowledge", sanitizedRows, {
    upsert: true,
    onConflict: "user_id,channel_handle,record_type,video_id,start_sec",
  });
  return { upserted_count: upserted.length };
}

export async function ingestTrackManPracticeBatch(
  db: UserSupabaseClient,
  userId: string,
  sessions: unknown,
  nowIso: string,
  options: { maxSessions?: number; maxShotsPerSession?: number } = {},
): Promise<{ sessions_saved: number; shots_saved: number; skipped_duplicates: number }> {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_BATCH_ROUNDS;
  const maxShotsPerSession = options.maxShotsPerSession ?? DEFAULT_MAX_SHOTS_PER_PRACTICE_SESSION;

  if (!Array.isArray(sessions) || sessions.length === 0 || sessions.length > maxSessions) {
    throw new BatchIngestValidationError(
      "invalid_schema",
      `trackman_practice requires 1..${maxSessions} sessions`,
    );
  }

  const allowedMatRisks = new Set(["clean_turf", "mat_forgiven_heavy", "turf_fat_risk"]);
  const allowedExcludeReasons = new Set([
    "guest_shot",
    "sensor_misread",
    "speed_training",
    "warm_up",
  ]);

  const cleanPos = (v: unknown, decimals = 2): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    const factor = decimals === 3 ? 1000 : 100;
    return Math.round(v * factor) / factor;
  };
  const cleanSigned = (v: unknown): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    return Math.round(v * 100) / 100;
  };

  let sessionsSaved = 0;
  let shotsSaved = 0;
  let skippedDuplicates = 0;
  const seenReportUuids = new Set<string>();

  for (const rawSession of sessions) {
    if (!rawSession || typeof rawSession !== "object" || Array.isArray(rawSession)) {
      throw new BatchIngestValidationError("invalid_session", "Each session must be an object");
    }
    const sess = rawSession as Record<string, unknown>;
    if (Array.isArray(sess.shots) && sess.shots.length > maxShotsPerSession) {
      throw new BatchIngestValidationError(
        "too_many_shots",
        `Each practice session may contain at most ${maxShotsPerSession} shots`,
      );
    }

    let reportUuid: string | null = null;
    if (typeof sess.report_uuid === "string" && sess.report_uuid.trim() !== "") {
      const trimmedUuid = sess.report_uuid.trim().toLowerCase();
      if (!UUID_REGEX.test(trimmedUuid)) {
        throw new BatchIngestValidationError(
          "invalid_report_uuid",
          "report_uuid must be a valid UUID",
        );
      }
      reportUuid = trimmedUuid;
      if (seenReportUuids.has(reportUuid)) {
        skippedDuplicates += 1;
        continue;
      }
      const existing = await db.select("sessions", {
        select: "id,report_uuid",
        report_uuid: `eq.${reportUuid}`,
        limit: "1",
      });
      seenReportUuids.add(reportUuid);
      if (existing.length > 0) {
        skippedDuplicates += 1;
        continue;
      }
    }

    const envContext = sess.env_context === "outdoor_grass" ? "outdoor_grass" : "indoor_mat";
    const practiceStage =
      sess.practice_stage === "differential" || sess.practice_stage === "random_transfer"
        ? sess.practice_stage
        : "blocked";

    const insertedSession = await db.insert("sessions", {
      user_id: userId,
      source_type: "batch_import",
      report_uuid: reportUuid,
      env_context: envContext,
      sensor_model: sanitizeExternalText(String(sess.sensor_model ?? "trackman_io"), 48) ||
        "trackman_io",
      facility_key: typeof sess.facility_key === "string" && sess.facility_key.trim() !== ""
        ? sanitizeExternalText(sess.facility_key, 80) || null
        : null,
      bay_key: typeof sess.bay_key === "string" && sess.bay_key.trim() !== ""
        ? sanitizeExternalText(sess.bay_key, 80) || null
        : null,
      session_mode: sanitizeExternalText(String(sess.session_mode ?? "practice"), 48) ||
        "practice",
      practice_stage: practiceStage,
      subjective_notes: sanitizeExternalText(String(sess.subjective_notes ?? ""), 500),
      started_at: parseValidTimestampOrFallback(sess.started_at, nowIso),
    });
    sessionsSaved += 1;

    const sessionId = String(insertedSession[0]?.id ?? "");
    if (Array.isArray(sess.shots) && sess.shots.length > 0 && sessionId) {
      const shotRows: Array<Record<string, unknown>> = [];
      for (const rawShot of sess.shots) {
        if (!rawShot || typeof rawShot !== "object" || Array.isArray(rawShot)) {
          throw new BatchIngestValidationError(
            "invalid_practice_shot",
            "Each practice shot must be an object",
          );
        }
        const s = rawShot as Record<string, unknown>;
        const m = s.measurement_json &&
            typeof s.measurement_json === "object" &&
            !Array.isArray(s.measurement_json)
          ? (s.measurement_json as Record<string, unknown>)
          : {};

        const rawClubName = s.club_name ?? s.club ?? m.club_name ?? m.club ?? "Unknown";
        const clubName = sanitizeExternalText(String(rawClubName), 48) || "Unknown";

        const lowPointIn = cleanSigned(
          s.low_point_distance_in ??
            s.low_point_in ??
            m.low_point_distance_in ??
            m.low_point_in,
        );
        const rawMatRiskVal = s.mat_fat_risk ?? m.mat_fat_risk;
        const rawMatRisk = typeof rawMatRiskVal === "string" ? rawMatRiskVal.trim() : "";
        const matFatRisk = allowedMatRisks.has(rawMatRisk)
          ? rawMatRisk
          : classifyMatLieFromImperial(clubName, lowPointIn);
        const rawExclude = typeof s.exclude_reason === "string" ? s.exclude_reason.trim() : "";
        const excludeReason = allowedExcludeReasons.has(rawExclude) ? rawExclude : null;

        let carrySideYds = cleanSigned(s.carry_side_yds ?? m.carry_side_yds);
        if (carrySideYds === null) {
          const carrySideFt = cleanSigned(s.carry_side_ft ?? m.carry_side_ft);
          if (carrySideFt !== null) {
            carrySideYds = Math.round((carrySideFt / 3) * 100) / 100;
          }
        }

        const rawTempo = s.tempo_3_to_1 ?? s.tempo ?? m.tempo_3_to_1 ?? m.tempo;
        const rawExtId = s.external_shot_id ?? s.id;

        shotRows.push({
          user_id: userId,
          session_id: sessionId,
          external_shot_id: typeof rawExtId === "string" && rawExtId.trim() !== ""
            ? sanitizeExternalText(rawExtId, 80)
            : null,
          shot_time: parseValidIsoTimestamp(s.shot_time ?? s.time ?? m.shot_time),
          club_name: clubName,
          carry_yds: cleanPos(s.carry_yds ?? m.carry_yds, 2),
          total_yds: cleanPos(s.total_yds ?? m.total_yds, 2),
          club_speed_mph: cleanPos(s.club_speed_mph ?? m.club_speed_mph, 2),
          ball_speed_mph: cleanPos(s.ball_speed_mph ?? m.ball_speed_mph, 2),
          smash_factor: cleanPos(s.smash_factor ?? m.smash_factor, 3),
          spin_rate_rpm: cleanPos(s.spin_rate_rpm ?? m.spin_rate_rpm, 2),
          launch_angle_deg: cleanSigned(s.launch_angle_deg ?? m.launch_angle_deg),
          attack_angle_deg: cleanSigned(s.attack_angle_deg ?? m.attack_angle_deg),
          club_path_deg: cleanSigned(s.club_path_deg ?? m.club_path_deg),
          face_angle_deg: cleanSigned(s.face_angle_deg ?? m.face_angle_deg),
          face_to_path_deg: cleanSigned(s.face_to_path_deg ?? m.face_to_path_deg),
          land_angle_deg: cleanPos(
            s.land_angle_deg ?? s.landing_angle_deg ?? m.land_angle_deg ?? m.landing_angle_deg,
            2,
          ),
          carry_side_yds: carrySideYds,
          impact_offset_mm: cleanSigned(s.impact_offset_mm ?? m.impact_offset_mm),
          impact_height_mm: cleanSigned(s.impact_height_mm ?? m.impact_height_mm),
          low_point_distance_in: lowPointIn,
          mat_fat_risk: matFatRisk,
          tempo_3_to_1: cleanPos(rawTempo, 2),
          reduced_accuracy: s.reduced_accuracy === true || m.reduced_accuracy === true,
          drill_tag: typeof s.drill_tag === "string" && s.drill_tag.trim() !== ""
            ? sanitizeExternalText(s.drill_tag, 120)
            : null,
          exclude_reason: excludeReason,
          pose_and_visual_json: {},
        });
      }
      const insertedShots = await db.insert("shots", shotRows);
      shotsSaved += insertedShots.length;
    }
  }

  return {
    sessions_saved: sessionsSaved,
    shots_saved: shotsSaved,
    skipped_duplicates: skippedDuplicates,
  };
}

export async function ingestTrackManRoundsBatch(
  db: UserSupabaseClient,
  userId: string,
  rounds: unknown,
  nowIso: string,
  options: { maxRounds?: number; maxShotsPerRound?: number } = {},
): Promise<{
  rounds_saved: number;
  rounds_upgraded: number;
  shots_saved: number;
  skipped_duplicates: number;
}> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_BATCH_ROUNDS;
  const maxShotsPerRound = options.maxShotsPerRound ?? DEFAULT_MAX_SHOTS_PER_ROUND;

  if (!Array.isArray(rounds) || rounds.length === 0 || rounds.length > maxRounds) {
    throw new BatchIngestValidationError(
      "invalid_schema",
      `trackman_rounds requires 1..${maxRounds} rounds`,
    );
  }

  let roundsSaved = 0;
  let roundsUpgraded = 0;
  let shotsSaved = 0;
  let skippedDuplicates = 0;
  const seenExternalRoundIds = new Set<string>();

  for (const rawRound of rounds) {
    if (!rawRound || typeof rawRound !== "object" || Array.isArray(rawRound)) {
      throw new BatchIngestValidationError("invalid_round", "Each round must be an object");
    }
    const round = rawRound as Record<string, unknown>;
    const courseName = sanitizeExternalText(String(round.course_name ?? ""), 120);
    if (!courseName) {
      throw new BatchIngestValidationError("missing_course_name", "Each round requires course_name");
    }
    const incomingShots = Array.isArray(round.shots) ? round.shots : [];
    if (incomingShots.length > maxShotsPerRound) {
      throw new BatchIngestValidationError(
        "too_many_shots",
        `Each round may contain at most ${maxShotsPerRound} shots`,
      );
    }

    const externalRoundId =
      typeof round.external_round_id === "string" && round.external_round_id.trim() !== ""
        ? sanitizeExternalText(round.external_round_id, 80) || null
        : null;
    const envContext = round.env_context === "outdoor_grass" ? "outdoor_grass" : "indoor_mat";
    const grossScore = typeof round.gross_score === "number" && Number.isInteger(round.gross_score)
      ? round.gross_score
      : null;
    const parVal = typeof round.par === "number" && Number.isInteger(round.par) && round.par >= 9 && round.par <= 100
      ? round.par
      : null;
    const totalDistVal =
      typeof round.total_distance_yds === "number" &&
        Number.isFinite(round.total_distance_yds) &&
        round.total_distance_yds > 0
        ? Math.round(round.total_distance_yds)
        : null;
    const roundFormat = sanitizeExternalText(String(round.round_format ?? "individual"), 32).toLowerCase() ||
      "individual";
    const incomingHoles = sanitizeHolesJson(round.holes ?? round.holes_json);
    const playedAtIso = parseValidTimestampOrFallback(round.played_at, nowIso);
    const teeName = sanitizeExternalText(String(round.tee_name ?? ""), 48);
    const puttingSettings = sanitizePuttingSettingsJson(round.putting_settings_json);

    let upgradeRoundId: string | null = null;

    if (externalRoundId) {
      if (seenExternalRoundIds.has(externalRoundId)) {
        skippedDuplicates += 1;
        continue;
      }
      const existingRounds = await db.select("virtual_rounds", {
        select: "id,external_round_id,holes_json",
        external_round_id: `eq.${externalRoundId}`,
        limit: "1",
      });
      seenExternalRoundIds.add(externalRoundId);
      if (existingRounds.length > 0) {
        const existingRow = existingRounds[0];
        const existingId = String(existingRow?.id ?? "");
        const existingHasHoles = Array.isArray(existingRow?.holes_json) && existingRow.holes_json.length > 0;
        let canUpgrade = false;
        if (existingId && incomingHoles.length > 0 && !existingHasHoles) {
          canUpgrade = true;
        }
        if (existingId && incomingShots.length > 0) {
          const existingShots = await db.select("round_shots", {
            select: "id",
            round_id: `eq.${existingId}`,
            limit: "1",
          });
          if (existingShots.length === 0) {
            canUpgrade = true;
          }
        }
        if (canUpgrade && existingId) {
          upgradeRoundId = existingId;
        } else {
          skippedDuplicates += 1;
          continue;
        }
      }
    }

    // If not matched by external_round_id and incoming round carries shots or hole-by-hole scores,
    // enrich an existing 0-shot / 0-hole row for the same course + gross_score within ±24 hours.
    if (!upgradeRoundId && (incomingShots.length > 0 || incomingHoles.length > 0) && grossScore !== null) {
      const candidates = await db.select("virtual_rounds", {
        select: "id,external_round_id,played_at,holes_json",
        course_name: `eq.${courseName}`,
        gross_score: `eq.${grossScore}`,
        limit: "5",
      });
      const incomingMs = Date.parse(playedAtIso);
      for (const cand of candidates) {
        const candId = String(cand.id ?? "");
        if (!candId) continue;
        const candMs = typeof cand.played_at === "string" ? Date.parse(cand.played_at) : NaN;
        if (
          Number.isFinite(incomingMs) &&
          Number.isFinite(candMs) &&
          Math.abs(incomingMs - candMs) > 24 * 3600 * 1000
        ) {
          continue;
        }
        const candHasHoles = Array.isArray(cand.holes_json) && cand.holes_json.length > 0;
        if (incomingShots.length > 0) {
          const candShots = await db.select("round_shots", {
            select: "id",
            round_id: `eq.${candId}`,
            limit: "1",
          });
          if (candShots.length === 0) {
            upgradeRoundId = candId;
            break;
          }
        } else if (incomingHoles.length > 0 && !candHasHoles) {
          upgradeRoundId = candId;
          break;
        }
      }
    }

    let roundId = "";
    if (upgradeRoundId) {
      const patch: Record<string, unknown> = {
        tee_name: teeName,
        env_context: envContext,
        gross_score: grossScore,
        played_at: playedAtIso,
        round_format: roundFormat,
      };
      if (externalRoundId) patch.external_round_id = externalRoundId;
      if (parVal !== null) patch.par = parVal;
      if (totalDistVal !== null) patch.total_distance_yds = totalDistVal;
      if (incomingHoles.length > 0) patch.holes_json = incomingHoles;
      if (Object.keys(puttingSettings).length > 0) {
        patch.putting_settings_json = puttingSettings;
      }
      await db.update("virtual_rounds", patch, { id: `eq.${upgradeRoundId}` });
      roundId = upgradeRoundId;
      roundsUpgraded += 1;
    } else {
      const roundRow: Record<string, unknown> = {
        user_id: userId,
        external_round_id: externalRoundId,
        course_name: courseName,
        tee_name: teeName,
        env_context: envContext,
        gross_score: grossScore,
        played_at: playedAtIso,
      };
      if (parVal !== null) roundRow.par = parVal;
      if (totalDistVal !== null) roundRow.total_distance_yds = totalDistVal;
      if (roundFormat !== "individual") roundRow.round_format = roundFormat;
      if (incomingHoles.length > 0) roundRow.holes_json = incomingHoles;
      if (Object.keys(puttingSettings).length > 0) {
        roundRow.putting_settings_json = puttingSettings;
      }
      const insertedRound = await db.insert("virtual_rounds", roundRow);
      roundsSaved += 1;
      roundId = String(insertedRound[0]?.id ?? "");
    }

    if (incomingShots.length > 0 && roundId) {
      const shotRows: Array<Record<string, unknown>> = [];
      for (const rawShot of incomingShots) {
        if (!rawShot || typeof rawShot !== "object" || Array.isArray(rawShot)) {
          throw new BatchIngestValidationError(
            "invalid_round_shot",
            "Each round shot must be an object",
          );
        }
        const s = rawShot as Record<string, unknown>;
        const holeNo = Number(s.hole_no);
        const shotNo = Number(s.shot_no);
        if (
          !Number.isInteger(holeNo) ||
          holeNo < 1 ||
          holeNo > 18 ||
          !Number.isInteger(shotNo) ||
          shotNo < 1
        ) {
          throw new BatchIngestValidationError(
            "invalid_hole_or_shot_no",
            "Each round shot requires integer hole_no (1..18) and shot_no (>= 1)",
          );
        }
        const cleanDist = (v: unknown) =>
          typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

        shotRows.push({
          user_id: userId,
          round_id: roundId,
          hole_no: holeNo,
          shot_no: shotNo,
          club: sanitizeExternalText(String(s.club ?? "Unknown"), 48) || "Unknown",
          start_dist_yds: cleanDist(s.start_dist_yds),
          end_dist_yds: cleanDist(s.end_dist_yds),
          start_lie: sanitizeExternalText(String(s.start_lie ?? "fairway"), 32) || "fairway",
          end_lie: sanitizeExternalText(String(s.end_lie ?? "fairway"), 32) || "fairway",
          penalty_strokes: typeof s.penalty_strokes === "number" && s.penalty_strokes >= 0
            ? Math.floor(s.penalty_strokes)
            : 0,
          gimme_given: s.gimme_given === true,
          reduced_accuracy: s.reduced_accuracy === true,
          measurement_json: sanitizeMeasurementJson(s.measurement_json),
        });
      }
      const insertedShots = await db.insert("round_shots", shotRows);
      shotsSaved += insertedShots.length;
    }
  }

  return {
    rounds_saved: roundsSaved,
    rounds_upgraded: roundsUpgraded,
    shots_saved: shotsSaved,
    skipped_duplicates: skippedDuplicates,
  };
}
