// Pure Web Standard TrackMan Adapter (Slice 2):
// - FrontVsRearFOClassifier for dual-FO camera bays (e.g. See3CAM_24CUG[2] vs [3])
// - Variable FramesPrSecond & Duration parser
// - Azure SAS expiry detector (se= query param) while STRICTLY stripping Uri/SAS tokens
// - Report (?r=) & Activity (?a=) SI-to-Imperial converter, sentinel & ReducedAccuracy cleaner
// - Facility rep guest-shot auto-excluder & Indoor Mat-Lie Auditor

import { sanitizeExternalText } from "./security.ts";

export const MPS_TO_MPH = 2.2369362920544;
export const M_TO_YD = 1.0936132983377;
export const M_TO_IN = 39.370078740157;
export const M_TO_MM = 1000.0;

export type TrackManVideoRole = "dl" | "front_fo" | "rear_fo_duplicate";
export type MatFatRisk = "clean_turf" | "mat_forgiven_heavy" | "turf_fat_risk";

export interface ClassifiedTrackManVideo {
  angle: string;
  camera_name: string;
  fps: number | null;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  role: TrackManVideoRole;
  sas_expired: boolean;
}

export interface SanitizedPoseAndVisualJson {
  cameras?: ClassifiedTrackManVideo[];
  has_dl?: boolean;
  has_front_fo?: boolean;
  sas_expired?: boolean;
  impact_time?: string | null;
}

export interface TrackManVideosSummary {
  has_dl: boolean;
  has_front_fo: boolean;
  rear_fo_duplicates_filtered: number;
  sas_expired: boolean;
}

export interface TrackManSessionMeta {
  started_at: string;
  facility_key: string | null;
  bay_key: string | null;
  sensor_model: string;
}

export interface ParsedTrackManShotRow {
  user_id: string;
  session_id: string;
  external_shot_id: string | null;
  shot_time: string | null;
  club_name: string;
  carry_yds: number | null;
  total_yds: number | null;
  club_speed_mph: number | null;
  ball_speed_mph: number | null;
  smash_factor: number | null;
  spin_rate_rpm: number | null;
  launch_angle_deg: number | null;
  attack_angle_deg: number | null;
  club_path_deg: number | null;
  face_angle_deg: number | null;
  face_to_path_deg: number | null;
  land_angle_deg: number | null;
  carry_side_yds: number | null;
  impact_offset_mm: number | null;
  impact_height_mm: number | null;
  low_point_distance_in: number | null;
  mat_fat_risk: MatFatRisk;
  tempo_3_to_1: number | null;
  reduced_accuracy: boolean;
  drill_tag: string | null;
  exclude_reason: "guest_shot" | "sensor_misread" | "speed_training" | "warm_up" | null;
  pose_and_visual_json: SanitizedPoseAndVisualJson;
}

export interface ParseTrackManOptions {
  userId: string;
  sessionId: string;
  ignoredFacilityRepNames?: string[];
  nowMs?: number;
}

export interface ParsedTrackManReport {
  session_meta: TrackManSessionMeta;
  shots: ParsedTrackManShotRow[];
  videos_summary: TrackManVideosSummary;
  guest_shot_count: number;
}

export interface ArcBaselineDeltaEntry {
  arc_id: string;
  slot: string;
  title: string;
  baseline: Record<string, number | null>;
  current: Record<string, number | null>;
  deltas: Record<string, number | null>;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function cleanPositiveNum(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
  return val;
}

function cleanSignedNum(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return val;
}

function cleanPositiveInt(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return null;
  return Math.round(val);
}

export function parseValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsedMs = Date.parse(raw.trim());
  if (!Number.isFinite(parsedMs)) return null;
  return new Date(parsedMs).toISOString();
}

export function isDriverOrWoodClub(clubName: string): boolean {
  const lower = clubName.toLowerCase();
  return (
    lower.includes("driver") ||
    lower.includes("wood") ||
    lower.includes("fairway") ||
    /^\d+w\b/.test(lower)
  );
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]);
  const idx = (sorted.length - 1) * p;
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return round2(sorted[lower]);
  return round2(sorted[lower] + (sorted[upper] - sorted[lower]) * (idx - lower));
}

function meanRounded(values: number[], decimals = 2): number | null {
  if (values.length === 0) return null;
  const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
  return decimals === 3 ? round3(avg) : round2(avg);
}

export function parseTrackManDurationSec(duration: unknown): number | null {
  if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
    return round3(duration);
  }
  if (typeof duration !== "string") return null;
  const trimmed = duration.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!match) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? round3(num) : null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  const totalSec = hours * 3600 + minutes * 60 + seconds;
  return totalSec > 0 ? round3(totalSec) : null;
}

export function isTrackManSasExpired(uri: unknown, nowMs = Date.now()): boolean {
  if (typeof uri !== "string" || uri.trim() === "") return false;
  try {
    const parsed = new URL(uri.trim());
    const se = parsed.searchParams.get("se");
    if (!se) return false;
    const expiryMs = Date.parse(se);
    if (!Number.isFinite(expiryMs)) return false;
    return expiryMs <= nowMs;
  } catch {
    return false;
  }
}

function extractUriBasename(uri: unknown): string {
  if (typeof uri !== "string" || uri.trim() === "") return "";
  try {
    const parsed = new URL(uri.trim());
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? "";
  } catch {
    return "";
  }
}

function extractCameraIndex(cameraName: string, uriBasename: string): number | null {
  const bracketMatch = cameraName.match(/\[(\d+)\]/);
  if (bracketMatch) {
    const idx = Number(bracketMatch[1]);
    if (Number.isFinite(idx)) return idx;
  }
  const pathUnderscoreMatch = uriBasename.match(/_(\d+)_(?=\.[^.]+$)/);
  if (pathUnderscoreMatch) {
    const idx = Number(pathUnderscoreMatch[1]);
    if (Number.isFinite(idx)) return idx;
  }
  const pathTrailingMatch = uriBasename.match(/_(\d+)(?=\.[^.]+$)/);
  if (pathTrailingMatch) {
    const idx = Number(pathTrailingMatch[1]);
    if (Number.isFinite(idx)) return idx;
  }
  const nameTrailingMatch = cameraName.match(/[_-](\d+)$/);
  if (nameTrailingMatch) {
    const idx = Number(nameTrailingMatch[1]);
    if (Number.isFinite(idx)) return idx;
  }
  return null;
}

function inferCameraNameFromUriBasename(basename: string): string {
  if (!basename) return "unknown";
  const withoutExt = basename.replace(/\.[^.]+$/, "");
  const parts = withoutExt.match(/(?:DL|FO)_(.+)$/i);
  const raw = parts ? parts[1] : withoutExt;
  const normalized = raw.replace(/_(\d+)_$/, "[$1]");
  return sanitizeExternalText(normalized, 80) || "unknown";
}

function scoreFrontFoCandidate(
  cameraName: string,
  uriBasename: string,
  fps: number | null,
): number {
  const combined = `${cameraName} ${uriBasename}`.toLowerCase();
  let score = 0;

  const hasFront = /\bfront\b|_front\b|\bfront_/.test(combined);
  const hasRear = /\brear\b|_rear\b|\brear_|\bback\b|_back\b/.test(combined);
  if (hasFront && !hasRear) score += 1000;
  if (hasRear && !hasFront) score -= 1000;

  const camIndex = extractCameraIndex(cameraName, uriBasename);
  if (camIndex !== null) {
    score += camIndex * 10;
  }

  if (fps !== null && Number.isFinite(fps)) {
    score += Math.min(fps, 500) * 0.001;
  }
  return score;
}

/**
 * FrontVsRearFOClassifier:
 * - Separates DL vs FO videos.
 * - Deterministically picks the single true front_fo among multiple FO cameras
 *   (preferring explicit "front" label, else highest camera index e.g. [3]/_3_ over [2]/_2_)
 *   and marks lower-priority FO cameras as rear_fo_duplicate.
 * - Parses Metadata.FramesPrSecond & Metadata.Duration.
 * - Evaluates Azure SAS expiry via se= query param while STRICTLY stripping Uri/Poster/SAS tokens.
 */
export function classifyTrackManVideos(
  videos: unknown,
  options: { nowMs?: number } = {},
): ClassifiedTrackManVideo[] {
  if (!Array.isArray(videos) || videos.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();

  interface IntermediateVideo {
    angle: string;
    camera_name: string;
    uriBasename: string;
    fps: number | null;
    width: number | null;
    height: number | null;
    duration_sec: number | null;
    sas_expired: boolean;
  }

  const parsedEntries: IntermediateVideo[] = [];

  for (const item of videos) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const video = item as Record<string, unknown>;
    const rawAngle = sanitizeExternalText(String(video.Angle ?? ""), 16).toUpperCase();
    if (rawAngle !== "DL" && rawAngle !== "FO") continue;

    const meta = (video.Metadata && typeof video.Metadata === "object" && !Array.isArray(video.Metadata)
      ? video.Metadata
      : {}) as Record<string, unknown>;

    const uriBasename = extractUriBasename(video.Uri);
    const rawCameraName =
      typeof meta.CameraName === "string" && meta.CameraName.trim() !== ""
        ? meta.CameraName
        : typeof video.CameraName === "string" && video.CameraName.trim() !== ""
        ? video.CameraName
        : inferCameraNameFromUriBasename(uriBasename);
    const cameraName = sanitizeExternalText(rawCameraName, 80) || "unknown";

    const rawFps = cleanPositiveNum(
      meta.FramesPrSecond ?? meta.FramesPerSecond ?? video.FramesPrSecond,
    );
    const fps = rawFps !== null ? round3(rawFps) : null;
    const width = cleanPositiveInt(meta.Width ?? video.Width);
    const height = cleanPositiveInt(meta.Height ?? video.Height);
    const durationSec = parseTrackManDurationSec(meta.Duration ?? video.Duration);
    const sasExpired = isTrackManSasExpired(video.Uri, nowMs);

    parsedEntries.push({
      angle: rawAngle,
      camera_name: cameraName,
      uriBasename,
      fps,
      width,
      height,
      duration_sec: durationSec,
      sas_expired: sasExpired,
    });
  }

  // Pick single best FO candidate when multiple FO entries exist
  let bestFoIdx = -1;
  let bestFoScore = -Infinity;
  for (let i = 0; i < parsedEntries.length; i += 1) {
    const entry = parsedEntries[i];
    if (entry.angle !== "FO") continue;
    const score = scoreFrontFoCandidate(entry.camera_name, entry.uriBasename, entry.fps);
    if (score > bestFoScore) {
      bestFoScore = score;
      bestFoIdx = i;
    }
  }

  return parsedEntries.map((entry, idx) => {
    let role: TrackManVideoRole;
    if (entry.angle === "DL") {
      role = "dl";
    } else if (idx === bestFoIdx) {
      role = "front_fo";
    } else {
      role = "rear_fo_duplicate";
    }
    return {
      angle: entry.angle,
      camera_name: entry.camera_name,
      fps: entry.fps,
      width: entry.width,
      height: entry.height,
      duration_sec: entry.duration_sec,
      role,
      sas_expired: entry.sas_expired,
    };
  });
}

export function isReducedAccuracyFlagged(
  stroke: Record<string, unknown>,
  meas: Record<string, unknown>,
): boolean {
  const check = (flag: unknown): boolean => {
    if (flag === true) return true;
    if (Array.isArray(flag) && flag.length > 0) return true;
    return false;
  };
  return check(stroke.ReducedAccuracy) || check(meas.ReducedAccuracy);
}

export function classifyMatLieFromImperial(
  clubName: string,
  lowPointDistanceIn: number | null,
): MatFatRisk {
  if (isDriverOrWoodClub(clubName) || lowPointDistanceIn === null) {
    return "clean_turf";
  }
  if (lowPointDistanceIn < 0) return "mat_forgiven_heavy";
  if (lowPointDistanceIn < 1.0) return "turf_fat_risk";
  return "clean_turf";
}

function normalizeSensorModel(raw: unknown): string {
  const text = sanitizeExternalText(String(raw ?? ""), 64).toLowerCase();
  if (!text) return "trackman_io";
  if (text.includes("io")) return "trackman_io";
  if (text.includes("tm4") || text.includes("trackman 4") || text.includes("trackman_4")) {
    return "trackman_4";
  }
  return text.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "trackman_io";
}

export function extractTrackManSessionMeta(
  report: Record<string, unknown>,
  nowMs = Date.now(),
): TrackManSessionMeta {
  const device = (report.Device && typeof report.Device === "object" && !Array.isArray(report.Device)
    ? report.Device
    : {}) as Record<string, unknown>;
  const client = (report.Client && typeof report.Client === "object" && !Array.isArray(report.Client)
    ? report.Client
    : {}) as Record<string, unknown>;
  const environment = (report.Environment && typeof report.Environment === "object" &&
      !Array.isArray(report.Environment)
    ? report.Environment
    : {}) as Record<string, unknown>;

  const rawFacility =
    device.FacilityName ??
    device.FacilityId ??
    environment.FacilityName ??
    environment.FacilityId ??
    environment.Location ??
    report.Location ??
    null;
  const facilityKey = typeof rawFacility === "string" && rawFacility.trim() !== ""
    ? sanitizeExternalText(rawFacility, 80) || null
    : null;

  const rawBay =
    device.BayName ??
    device.BayId ??
    device.Id ??
    client.DeviceId ??
    null;
  const bayKey = typeof rawBay === "string" && rawBay.trim() !== ""
    ? sanitizeExternalText(rawBay, 80) || null
    : null;

  const sensorSource = device.Model ?? device.Type ?? device.Name ?? null;
  const sensorModel = sensorSource ? normalizeSensorModel(sensorSource) : "trackman_io";

  const startedAt = parseValidIsoTimestamp(report.Time) ?? new Date(nowMs).toISOString();

  return {
    started_at: startedAt,
    facility_key: facilityKey,
    bay_key: bayKey,
    sensor_model: sensorModel,
  };
}

function getStrokeGroups(report: Record<string, unknown>): Array<Record<string, unknown>> {
  if (Array.isArray(report.StrokeGroups)) {
    return report.StrokeGroups as Array<Record<string, unknown>>;
  }
  const nested = report.Report;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedGroups = (nested as Record<string, unknown>).StrokeGroups;
    if (Array.isArray(nestedGroups)) {
      return nestedGroups as Array<Record<string, unknown>>;
    }
  }
  return [];
}

export function parseTrackManReportPayload(
  report: Record<string, unknown>,
  options: ParseTrackManOptions,
): ParsedTrackManReport {
  const nowMs = options.nowMs ?? Date.now();
  const sessionMeta = extractTrackManSessionMeta(report, nowMs);

  const ignoredRepSet = new Set(
    (options.ignoredFacilityRepNames ?? [])
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );

  const sortableTime = (raw: unknown): number => {
    const ms = Date.parse(String(raw ?? ""));
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };

  const rawGroups = getStrokeGroups(report);
  const sortedGroups = [...rawGroups].sort(
    (a, b) => sortableTime(a.Date ?? a.Time) - sortableTime(b.Date ?? b.Time),
  );

  interface TempShot {
    row: ParsedTrackManShotRow;
    rawLowPointM: number | null;
  }

  const tempShots: TempShot[] = [];
  const clubSpinSamples = new Map<string, number[]>();
  const clubLaunchSamples = new Map<string, number[]>();
  const clubSmashSamples = new Map<string, number[]>();

  let anyDl = false;
  let anyFrontFo = false;
  let anySasExpired = false;
  let rearFoDuplicatesFiltered = 0;
  let guestShotCount = 0;

  for (const group of sortedGroups) {
    const groupClub = sanitizeExternalText(String(group.Club ?? "Unknown"), 48) || "Unknown";
    const groupTags = Array.isArray(group.Tags)
      ? group.Tags.map((t) => sanitizeExternalText(String(t ?? ""), 48)).filter(Boolean)
      : [];
    const drillTag = groupTags.length > 0 ? groupTags.join(", ").slice(0, 120) : null;

    const groupPlayer = group.Player && typeof group.Player === "object"
      ? (group.Player as Record<string, unknown>)
      : null;
    const groupPlayerName = typeof groupPlayer?.Name === "string"
      ? groupPlayer.Name.trim().toLowerCase()
      : "";

    const strokes = Array.isArray(group.Strokes)
      ? ([...(group.Strokes as Array<Record<string, unknown>>)]).sort(
        (a, b) => sortableTime(a.Time) - sortableTime(b.Time),
      )
      : [];

    for (const stroke of strokes) {
      const meas = (stroke.Measurement && typeof stroke.Measurement === "object"
        ? stroke.Measurement
        : {}) as Record<string, unknown>;
      const impactLoc = (stroke.ImpactLocation && typeof stroke.ImpactLocation === "object"
        ? stroke.ImpactLocation
        : {}) as Record<string, unknown>;
      const strokePlayer = stroke.Player && typeof stroke.Player === "object"
        ? (stroke.Player as Record<string, unknown>)
        : null;
      const strokePlayerName = typeof strokePlayer?.Name === "string"
        ? strokePlayer.Name.trim().toLowerCase()
        : groupPlayerName;

      const isGuestRep = strokePlayerName !== "" && ignoredRepSet.has(strokePlayerName);
      if (isGuestRep) guestShotCount += 1;

      const clubName = sanitizeExternalText(String(stroke.Club ?? groupClub), 48) || groupClub;
      const reducedAccuracy = isReducedAccuracyFlagged(stroke, meas);

      const clubSpeedMs = cleanPositiveNum(meas.ClubSpeed);
      const ballSpeedMs = cleanPositiveNum(meas.BallSpeed);
      const carryM = cleanPositiveNum(meas.Carry);
      const totalM = cleanPositiveNum(meas.Total);
      const smashFactor = cleanPositiveNum(meas.SmashFactor);
      const spinRate = cleanPositiveNum(meas.SpinRate);
      const landAngle = cleanPositiveNum(meas.LandingAngle ?? meas.LandAngle);
      const launchAngle = cleanSignedNum(meas.LaunchAngle);
      const attackAngle = cleanSignedNum(meas.AttackAngle);
      const clubPath = cleanSignedNum(meas.ClubPath);
      const faceAngle = cleanSignedNum(meas.FaceAngle);
      const faceToPath = cleanSignedNum(meas.FaceToPath);
      const carrySideM = cleanSignedNum(meas.CarrySide);
      const impactOffsetM = cleanSignedNum(meas.ImpactOffset ?? impactLoc.ImpactOffset);
      const impactHeightM = cleanSignedNum(meas.ImpactHeight ?? impactLoc.ImpactHeight);
      const lowPointM = cleanSignedNum(meas.LowPointDistance);

      let tempoRatio = cleanPositiveNum(meas.Tempo ?? stroke.Tempo);
      if (tempoRatio === null) {
        const backswing = cleanPositiveNum(meas.BackswingTime ?? stroke.BackswingTime);
        const forwardswing = cleanPositiveNum(
          meas.ForwardswingTime ??
            meas.ForwardSwingTime ??
            meas.DownswingTime ??
            stroke.ForwardswingTime,
        );
        if (backswing !== null && forwardswing !== null) {
          tempoRatio = backswing / forwardswing;
        }
      }

      const classifiedVideos = classifyTrackManVideos(stroke.Videos, { nowMs });
      const impactTime = parseValidIsoTimestamp(stroke.ImpactTime);
      const shotHasDl = classifiedVideos.some((v) => v.role === "dl");
      const shotHasFrontFo = classifiedVideos.some((v) => v.role === "front_fo");
      const shotSasExpired = classifiedVideos.some((v) => v.sas_expired);
      const shotRearDupes = classifiedVideos.filter((v) => v.role === "rear_fo_duplicate").length;

      if (shotHasDl) anyDl = true;
      if (shotHasFrontFo) anyFrontFo = true;
      if (shotSasExpired) anySasExpired = true;
      rearFoDuplicatesFiltered += shotRearDupes;

      const poseAndVisualJson: SanitizedPoseAndVisualJson =
        classifiedVideos.length > 0 || impactTime !== null
          ? {
            cameras: classifiedVideos,
            has_dl: shotHasDl,
            has_front_fo: shotHasFrontFo,
            sas_expired: shotSasExpired,
            impact_time: impactTime,
          }
          : {};

      if (!reducedAccuracy && !isGuestRep) {
        if (spinRate !== null) {
          const list = clubSpinSamples.get(clubName) ?? [];
          list.push(spinRate);
          clubSpinSamples.set(clubName, list);
        }
        if (launchAngle !== null) {
          const list = clubLaunchSamples.get(clubName) ?? [];
          list.push(launchAngle);
          clubLaunchSamples.set(clubName, list);
        }
        if (smashFactor !== null) {
          const list = clubSmashSamples.get(clubName) ?? [];
          list.push(smashFactor);
          clubSmashSamples.set(clubName, list);
        }
      }

      tempShots.push({
        rawLowPointM: lowPointM,
        row: {
          user_id: options.userId,
          session_id: options.sessionId,
          external_shot_id: typeof stroke.Id === "string"
            ? sanitizeExternalText(stroke.Id, 80)
            : null,
          shot_time: parseValidIsoTimestamp(stroke.Time),
          club_name: clubName,
          carry_yds: carryM !== null ? round2(carryM * M_TO_YD) : null,
          total_yds: totalM !== null ? round2(totalM * M_TO_YD) : null,
          club_speed_mph: clubSpeedMs !== null ? round2(clubSpeedMs * MPS_TO_MPH) : null,
          ball_speed_mph: ballSpeedMs !== null ? round2(ballSpeedMs * MPS_TO_MPH) : null,
          smash_factor: smashFactor !== null ? round3(smashFactor) : null,
          spin_rate_rpm: spinRate !== null ? round2(spinRate) : null,
          launch_angle_deg: launchAngle !== null ? round2(launchAngle) : null,
          attack_angle_deg: attackAngle !== null ? round2(attackAngle) : null,
          club_path_deg: clubPath !== null ? round2(clubPath) : null,
          face_angle_deg: faceAngle !== null ? round2(faceAngle) : null,
          face_to_path_deg: faceToPath !== null ? round2(faceToPath) : null,
          land_angle_deg: landAngle !== null ? round2(landAngle) : null,
          carry_side_yds: carrySideM !== null ? round2(carrySideM * M_TO_YD) : null,
          impact_offset_mm: impactOffsetM !== null ? round2(impactOffsetM * M_TO_MM) : null,
          impact_height_mm: impactHeightM !== null ? round2(impactHeightM * M_TO_MM) : null,
          low_point_distance_in: lowPointM !== null ? round2(lowPointM * M_TO_IN) : null,
          mat_fat_risk: "clean_turf",
          tempo_3_to_1: tempoRatio !== null ? round2(tempoRatio) : null,
          reduced_accuracy: reducedAccuracy,
          drill_tag: drillTag,
          exclude_reason: isGuestRep ? "guest_shot" : null,
          pose_and_visual_json: poseAndVisualJson,
        },
      });
    }
  }

  const shots: ParsedTrackManShotRow[] = tempShots.map(({ row, rawLowPointM }) => {
    let matFatRisk: MatFatRisk = "clean_turf";
    if (!isDriverOrWoodClub(row.club_name)) {
      if (rawLowPointM !== null) {
        if (rawLowPointM < 0) {
          matFatRisk = "mat_forgiven_heavy";
        } else if (rawLowPointM < 0.025) {
          matFatRisk = "turf_fat_risk";
        }
      } else {
        const medSpin = percentile(clubSpinSamples.get(row.club_name) ?? [], 0.5);
        const medLaunch = percentile(clubLaunchSamples.get(row.club_name) ?? [], 0.5);
        const medSmash = percentile(clubSmashSamples.get(row.club_name) ?? [], 0.5);
        const spinDrop =
          medSpin !== null && row.spin_rate_rpm !== null && medSpin - row.spin_rate_rpm > 1200;
        const launchUp =
          medLaunch !== null &&
          row.launch_angle_deg !== null &&
          row.launch_angle_deg - medLaunch >= 1.5;
        const smashDip =
          medSmash !== null && row.smash_factor !== null && medSmash - row.smash_factor >= 0.04;
        if (spinDrop && (launchUp || smashDip)) {
          matFatRisk = "turf_fat_risk";
        }
      }
    }
    return { ...row, mat_fat_risk: matFatRisk };
  });

  return {
    session_meta: sessionMeta,
    shots,
    videos_summary: {
      has_dl: anyDl,
      has_front_fo: anyFrontFo,
      rear_fo_duplicates_filtered: rearFoDuplicatesFiltered,
      sas_expired: anySasExpired,
    },
    guest_shot_count: guestShotCount,
  };
}

export function computeArcBaselineDeltas(
  validShots: Array<Record<string, unknown>>,
  activeArcs: Array<Record<string, unknown>>,
): ArcBaselineDeltaEntry[] {
  if (activeArcs.length === 0) return [];

  const nums = (key: string): number[] =>
    validShots
      .map((s) => Number(s[key]))
      .filter((v) => Number.isFinite(v));

  const posNums = (key: string): number[] =>
    validShots
      .map((s) => Number(s[key]))
      .filter((v) => Number.isFinite(v) && v > 0);

  const nonWoodShots = validShots.filter((s) => !isDriverOrWoodClub(String(s.club_name ?? "")));
  const matFatPct = nonWoodShots.length === 0
    ? null
    : round2(
      (nonWoodShots.filter((s) => s.mat_fat_risk !== "clean_turf").length / nonWoodShots.length) *
        100,
    );

  const current: Record<string, number | null> = {
    avg_carry_yds: meanRounded(posNums("carry_yds"), 2),
    avg_smash_factor: meanRounded(posNums("smash_factor"), 3),
    mat_fat_pct: matFatPct,
    avg_attack_angle_deg: meanRounded(nums("attack_angle_deg"), 2),
    avg_club_path_deg: meanRounded(nums("club_path_deg"), 2),
    avg_face_to_path_deg: meanRounded(nums("face_to_path_deg"), 2),
  };

  const trackedKeys = [
    "avg_carry_yds",
    "avg_smash_factor",
    "mat_fat_pct",
    "avg_attack_angle_deg",
    "avg_club_path_deg",
    "avg_face_to_path_deg",
  ];

  return activeArcs.map((arc) => {
    const rawBaseline = (arc.baseline_metrics_json &&
        typeof arc.baseline_metrics_json === "object" &&
        !Array.isArray(arc.baseline_metrics_json)
      ? arc.baseline_metrics_json
      : {}) as Record<string, unknown>;

    const baseline: Record<string, number | null> = {};
    const deltas: Record<string, number | null> = {};

    for (const key of trackedKeys) {
      const bVal = typeof rawBaseline[key] === "number" && Number.isFinite(rawBaseline[key])
        ? (rawBaseline[key] as number)
        : null;
      const cVal = current[key];
      baseline[key] = bVal;
      if (bVal !== null && cVal !== null) {
        const diff = cVal - bVal;
        deltas[key] = key === "avg_smash_factor" ? round3(diff) : round2(diff);
      } else {
        deltas[key] = null;
      }
    }

    return {
      arc_id: String(arc.id ?? ""),
      slot: String(arc.slot ?? "primary_impact"),
      title: sanitizeExternalText(String(arc.title ?? ""), 160),
      baseline,
      current,
      deltas,
    };
  });
}
