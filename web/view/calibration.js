// Pure, zero-DOM computer-vision, geometry, tempo, and camera-classification module
// for Holistic Golf Coach v5.0 Client-Side GPU Visual Studio (/view).
// Runs identically in browsers and Node 26 unit tests.

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACKMAN_ALLOWED_HOST_SUFFIX = ".trackmangolf.com";

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function wrapDeg90(deg) {
  let a = ((deg + 90) % 180 + 180) % 180 - 90;
  if (a <= -90) a += 180;
  return a;
}

function toGrayscaleBuffer(grayOrRgba, width, height) {
  const pixelCount = width * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 4) {
    throw new RangeError("Image width and height must be integers >= 4");
  }
  if (!grayOrRgba || typeof grayOrRgba.length !== "number") {
    throw new TypeError("Expected Uint8Array or Uint8ClampedArray pixel buffer");
  }
  if (grayOrRgba.length === pixelCount) {
    return grayOrRgba instanceof Uint8Array ? grayOrRgba : Uint8Array.from(grayOrRgba);
  }
  if (grayOrRgba.length === pixelCount * 4) {
    const out = new Uint8Array(pixelCount);
    for (let i = 0, p = 0; i < pixelCount; i += 1, p += 4) {
      out[i] = Math.round(
        0.299 * grayOrRgba[p] + 0.587 * grayOrRgba[p + 1] + 0.114 * grayOrRgba[p + 2],
      );
    }
    return out;
  }
  throw new RangeError(
    `Pixel buffer length ${grayOrRgba.length} does not match ${width}x${height} grayscale or RGBA`,
  );
}

function gaussianBlur3x3(gray, width, height) {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < height - 1 ? y + 1 : height - 1;
    for (let x = 0; x < width; x += 1) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < width - 1 ? x + 1 : width - 1;
      const sum =
        gray[ym * width + xm] +
        2 * gray[ym * width + x] +
        gray[ym * width + xp] +
        2 * gray[y * width + xm] +
        4 * gray[y * width + x] +
        2 * gray[y * width + xp] +
        gray[yp * width + xm] +
        2 * gray[yp * width + x] +
        gray[yp * width + xp];
      out[y * width + x] = sum / 16;
    }
  }
  return out;
}

function medianOfSorted(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// =============================================================================
// 1. TrackMan URL / Query Param Validation & Camera Classifier
// =============================================================================

export function extractTrackManViewParams(searchString) {
  const cleanSearch = typeof searchString === "string" ? searchString : "";
  const params = new URLSearchParams(cleanSearch.startsWith("?") ? cleanSearch.slice(1) : cleanSearch);
  const errors = [];

  const parseOptionalUuid = (key) => {
    if (!params.has(key)) return null;
    const raw = (params.get(key) || "").trim();
    if (!raw) return null;
    if (!UUID_REGEX.test(raw)) {
      errors.push(`Invalid UUID for parameter "${key}"`);
      return null;
    }
    return raw.toLowerCase();
  };

  const reportId = parseOptionalUuid("r");
  const activityId = parseOptionalUuid("a");
  const sessionId = parseOptionalUuid("session");

  const shotIds = [];
  if (params.has("shots")) {
    const rawShots = (params.get("shots") || "").split(",");
    for (const part of rawShots) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!UUID_REGEX.test(trimmed)) {
        errors.push(`Invalid UUID in "shots" list`);
        continue;
      }
      shotIds.push(trimmed.toLowerCase());
    }
  }

  let sourceKind = null;
  let sourceId = null;
  if (reportId) {
    sourceKind = "report";
    sourceId = reportId;
  } else if (activityId) {
    sourceKind = "activity";
    sourceId = activityId;
  }

  return {
    reportId,
    activityId,
    sessionId,
    shotIds,
    sourceKind,
    sourceId,
    errors,
  };
}

export function parseTrackManPasteInput(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) {
    throw new Error("Enter a TrackMan share URL or report UUID.");
  }
  if (UUID_REGEX.test(trimmed)) {
    return { sourceKind: "report", sourceId: trimmed.toLowerCase() };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Input must be a valid TrackMan https:// URL or UUID.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only https:// TrackMan share links are allowed.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "trackmangolf.com" && !host.endsWith(TRACKMAN_ALLOWED_HOST_SUFFIX)) {
    throw new Error("URL host must belong to trackmangolf.com.");
  }
  const r = (parsed.searchParams.get("r") || "").trim();
  if (r && UUID_REGEX.test(r)) {
    return { sourceKind: "report", sourceId: r.toLowerCase() };
  }
  const a = (parsed.searchParams.get("a") || "").trim();
  if (a && UUID_REGEX.test(a)) {
    return { sourceKind: "activity", sourceId: a.toLowerCase() };
  }
  throw new Error("TrackMan URL must include a valid UUID in ?r= or ?a=.");
}

function extractUriBasename(uri) {
  if (typeof uri !== "string" || uri.trim() === "") return "";
  try {
    const parsed = new URL(uri.trim());
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? "";
  } catch {
    return "";
  }
}

function extractCameraIndex(cameraName, uriBasename) {
  const nameStr = String(cameraName ?? "");
  const baseStr = String(uriBasename ?? "");
  const bracketMatch = nameStr.match(/\[(\d+)\]/);
  if (bracketMatch) {
    const idx = Number.parseInt(bracketMatch[1], 10);
    if (Number.isFinite(idx)) return idx;
  }
  const nameUnderscoreMatch = nameStr.match(/_(\d+)_/);
  if (nameUnderscoreMatch) {
    const idx = Number.parseInt(nameUnderscoreMatch[1], 10);
    if (Number.isFinite(idx)) return idx;
  }
  const pathUnderscoreMatch = baseStr.match(/_(\d+)_(?=\.[a-z0-9]+$|$)/i);
  if (pathUnderscoreMatch) {
    const idx = Number.parseInt(pathUnderscoreMatch[1], 10);
    if (Number.isFinite(idx)) return idx;
  }
  const pathTrailingMatch = baseStr.match(/_(\d+)(?=\.[a-z0-9]+$)/i);
  if (pathTrailingMatch) {
    const idx = Number.parseInt(pathTrailingMatch[1], 10);
    if (Number.isFinite(idx)) return idx;
  }
  const nameTrailingMatch = nameStr.match(/[_-](\d+)$/);
  if (nameTrailingMatch) {
    const idx = Number.parseInt(nameTrailingMatch[1], 10);
    if (Number.isFinite(idx)) return idx;
  }
  return null;
}

function inferCameraNameFromUriBasename(basename) {
  if (!basename) return "";
  const withoutExt = basename.replace(/\.[^.]+$/, "");
  const parts = withoutExt.match(/(?:DL|FO)_(.+)$/i);
  const raw = parts ? parts[1] : withoutExt;
  return raw.replace(/_(\d+)_$/, "[$1]").slice(0, 80);
}

function scoreFrontFoCandidate(cameraName, uriBasename, fps) {
  const combined = `${cameraName} ${uriBasename}`.toLowerCase();
  let score = 0;

  const hasFront = /\bfront\b|_front\b|\bfront_/.test(combined);
  const hasRear = /\brear\b|_rear\b|\brear_|\bback\b|_back\b|\bbehind\b|\bduplicate\b/.test(combined);
  if (hasFront && !hasRear) score += 1000;
  if (hasRear && !hasFront) score -= 1000;

  // Higher camera index wins (matches Bay 1 & backend trackman_adapter: [3]/_3_ > [2]/_2_)
  const camIndex = extractCameraIndex(cameraName, uriBasename);
  if (camIndex !== null) {
    score += camIndex * 10;
  }

  if (Number.isFinite(fps) && fps > 0) {
    score += Math.min(fps, 500) * 0.001;
  }
  return score;
}

function isSafeMediaUri(uri) {
  if (typeof uri !== "string" || !uri.trim()) return false;
  try {
    const parsed = new URL(uri.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function classifyFrontVsRearFO(videos) {
  const list = Array.isArray(videos) ? videos : [];
  const normalized = list
    .map((v, originalIndex) => {
      if (!v || typeof v !== "object") return null;
      const meta = v.Metadata && typeof v.Metadata === "object" ? v.Metadata : {};
      const rawUri = typeof v.Uri === "string" ? v.Uri.trim() : typeof v.uri === "string" ? v.uri.trim() : "";
      const safeUri = isSafeMediaUri(rawUri) ? rawUri : "";
      const uriBasename = extractUriBasename(safeUri);
      const rawAngle = String(v.Angle ?? v.angle ?? "").trim();
      const angleNorm = rawAngle.toLowerCase().replace(/[\s_-]+/g, "");
      const explicitName =
        typeof meta.CameraName === "string" && meta.CameraName.trim() !== ""
          ? meta.CameraName.trim()
          : typeof v.CameraName === "string" && v.CameraName.trim() !== ""
            ? v.CameraName.trim()
            : "";
      const cameraName =
        explicitName ||
        inferCameraNameFromUriBasename(uriBasename) ||
        rawAngle ||
        `Camera ${originalIndex + 1}`;
      const rawFps = Number(meta.FramesPrSecond ?? meta.FramesPerSecond ?? v.FramesPrSecond ?? v.fps);
      const fps = Number.isFinite(rawFps) && rawFps > 0 ? round2(rawFps) : 60;

      return {
        originalIndex,
        angle: rawAngle,
        angleNorm,
        cameraName,
        uriBasename,
        fps,
        uri: safeUri,
      };
    })
    .filter((item) => item !== null && item.uri !== "");

  let dl = null;
  const foCandidates = [];
  const otherStreams = [];

  for (const item of normalized) {
    const isDl =
      item.angleNorm === "dl" ||
      item.angleNorm === "downtheline" ||
      item.angleNorm === "dtl" ||
      /\b(dl|dtl|down\s*the\s*line)\b/i.test(item.cameraName);
    const isFo =
      item.angleNorm === "fo" ||
      item.angleNorm === "faceon" ||
      item.angleNorm === "front" ||
      item.angleNorm === "rear" ||
      /\b(fo|face\s*on|front|rear)\b/i.test(item.cameraName);

    if (isDl && !dl) {
      dl = {
        role: "DL",
        label: "Down-the-Line (DL)",
        cameraName: item.cameraName,
        fps: item.fps,
        uri: item.uri,
      };
    } else if (isFo) {
      foCandidates.push(item);
    } else {
      otherStreams.push({
        role: "OTHER",
        label: item.cameraName,
        cameraName: item.cameraName,
        fps: item.fps,
        uri: item.uri,
      });
    }
  }

  let bestFoIdx = -1;
  let bestFoScore = -Infinity;
  for (let i = 0; i < foCandidates.length; i += 1) {
    const cand = foCandidates[i];
    const score = scoreFrontFoCandidate(cand.cameraName, cand.uriBasename, cand.fps);
    if (score > bestFoScore) {
      bestFoScore = score;
      bestFoIdx = i;
    }
  }

  const frontCandidate = bestFoIdx >= 0 ? foCandidates[bestFoIdx] : null;
  const frontFo = frontCandidate
    ? {
        role: "FO",
        label: "Front Face-On (FO)",
        cameraName: frontCandidate.cameraName,
        fps: frontCandidate.fps,
        uri: frontCandidate.uri,
      }
    : null;

  const rearFoDuplicates = foCandidates
    .filter((_, idx) => idx !== bestFoIdx)
    .map((item, idx) => ({
      role: "REAR_FO",
      label: `Rear FO (Duplicate${idx > 0 ? ` ${idx + 1}` : ""})`,
      cameraName: item.cameraName,
      fps: item.fps,
      uri: item.uri,
    }));

  const allStreams = [dl, frontFo, ...rearFoDuplicates, ...otherStreams].filter(Boolean);
  const primaryFps = dl?.fps ?? frontFo?.fps ?? allStreams[0]?.fps ?? 60;

  return {
    dl,
    frontFo,
    rearFoDuplicates,
    otherStreams,
    allStreams,
    primaryFps,
  };
}

// =============================================================================
// 2. Static Median Background Frame Extraction
// =============================================================================

export function computeStaticMedianFrame(framesRgba, width, height) {
  if (!Array.isArray(framesRgba) || framesRgba.length === 0) {
    throw new RangeError("computeStaticMedianFrame requires at least 1 frame");
  }
  const grayFrames = framesRgba.map((frame) => toGrayscaleBuffer(frame, width, height));
  const pixelCount = width * height;
  const n = grayFrames.length;
  if (n === 1) return grayFrames[0];

  const out = new Uint8Array(pixelCount);
  const scratch = new Uint8Array(n);
  const mid = Math.floor(n / 2);

  for (let i = 0; i < pixelCount; i += 1) {
    for (let f = 0; f < n; f += 1) {
      scratch[f] = grayFrames[f][i];
    }
    // Insertion sort is optimal and allocation-free for typical N = 3..25 frames
    for (let a = 1; a < n; a += 1) {
      const key = scratch[a];
      let b = a - 1;
      while (b >= 0 && scratch[b] > key) {
        scratch[b + 1] = scratch[b];
        b -= 1;
      }
      scratch[b + 1] = key;
    }
    out[i] = n % 2 === 1 ? scratch[mid] : Math.round((scratch[mid - 1] + scratch[mid]) / 2);
  }
  return out;
}

// =============================================================================
// 3. Structural Roll Detector (Scharr/Sobel + 0.1° Fine-Bin Histogram)
// =============================================================================

export function detectStructuralRollDeg(grayOrRgba, width, height, options = {}) {
  const maxRollDeg = Number.isFinite(options.maxRollDeg) ? options.maxRollDeg : 12;
  const gradThreshold = Number.isFinite(options.gradThreshold) ? options.gradThreshold : 16;
  const binStep = 0.1;
  const numBins = Math.round((2 * maxRollDeg) / binStep) + 1;

  const gray = toGrayscaleBuffer(grayOrRgba, width, height);
  const blurred = gaussianBlur3x3(gray, width, height);

  const hist = new Float64Array(numBins);
  let totalWeight = 0;
  let edgeCount = 0;

  for (let y = 1; y < height - 1; y += 1) {
    const rowM = (y - 1) * width;
    const rowC = y * width;
    const rowP = (y + 1) * width;

    for (let x = 1; x < width - 1; x += 1) {
      // Rotationally isotropic 3x3 Scharr kernel (normalized by 16)
      const gx =
        (3 * (blurred[rowM + x + 1] - blurred[rowM + x - 1]) +
          10 * (blurred[rowC + x + 1] - blurred[rowC + x - 1]) +
          3 * (blurred[rowP + x + 1] - blurred[rowP + x - 1])) /
        16;
      const gy =
        (3 * (blurred[rowP + x - 1] - blurred[rowM + x - 1]) +
          10 * (blurred[rowP + x] - blurred[rowM + x]) +
          3 * (blurred[rowP + x + 1] - blurred[rowM + x + 1])) /
        16;

      const mag = Math.hypot(gx, gy);
      if (mag < gradThreshold) continue;

      // Unified clockwise screen roll angle for both near-horizontal and near-vertical edges:
      // Horizontal edge (|gy| >= |gx|): roll = atan2(-gx, gy) wrapped to (-90, 90]
      // Vertical edge   (|gx| >  |gy|): roll = atan2(gy, gx)  wrapped to (-90, 90]
      const rawRad = Math.abs(gy) >= Math.abs(gx) ? Math.atan2(-gx, gy) : Math.atan2(gy, gx);
      const rollDeg = wrapDeg90((rawRad * 180) / Math.PI);

      if (Math.abs(rollDeg) > maxRollDeg) continue;

      const exactBin = (rollDeg + maxRollDeg) / binStep;
      const lo = Math.floor(exactBin);
      const frac = exactBin - lo;
      if (lo >= 0 && lo < numBins) hist[lo] += mag * (1 - frac);
      if (lo + 1 >= 0 && lo + 1 < numBins) hist[lo + 1] += mag * frac;
      totalWeight += mag;
      edgeCount += 1;
    }
  }

  if (edgeCount < 20 || totalWeight <= 0) {
    return {
      rollDeg: 0,
      confidence: 0,
      edgeCount,
      method: "abstained_low_signal",
    };
  }

  // Smooth histogram with 5-bin triangular kernel (±0.2°) to pick stable peak bin
  const smoothed = new Float64Array(numBins);
  const kernel = [1, 2, 3, 2, 1];
  for (let i = 0; i < numBins; i += 1) {
    let acc = 0;
    for (let k = -2; k <= 2; k += 1) {
      const idx = i + k;
      if (idx >= 0 && idx < numBins) {
        acc += hist[idx] * kernel[k + 2];
      }
    }
    smoothed[i] = acc;
  }

  let peakBin = 0;
  let peakVal = -1;
  for (let i = 0; i < numBins; i += 1) {
    if (smoothed[i] > peakVal) {
      peakVal = smoothed[i];
      peakBin = i;
    }
  }

  // Weighted centroid within ±0.6° around peak
  const radiusBins = Math.round(0.6 / binStep);
  let sumAngleWeight = 0;
  let sumLocalWeight = 0;
  for (let i = Math.max(0, peakBin - radiusBins); i <= Math.min(numBins - 1, peakBin + radiusBins); i += 1) {
    const angle = i * binStep - maxRollDeg;
    sumAngleWeight += angle * hist[i];
    sumLocalWeight += hist[i];
  }
  const estimatedRoll = sumLocalWeight > 0 ? sumAngleWeight / sumLocalWeight : peakBin * binStep - maxRollDeg;

  // Confidence = fraction of structural weight within ±1.0° of estimated roll × edge support factor
  const confRadiusBins = Math.round(1.0 / binStep);
  let inPeakWeight = 0;
  for (
    let i = Math.max(0, peakBin - confRadiusBins);
    i <= Math.min(numBins - 1, peakBin + confRadiusBins);
    i += 1
  ) {
    inPeakWeight += hist[i];
  }
  const concentration = inPeakWeight / totalWeight;
  const supportFactor = Math.min(1, edgeCount / 80);
  const confidence = Math.max(0, Math.min(1, concentration * supportFactor));

  return {
    rollDeg: round2(estimatedRoll),
    confidence: round3(confidence),
    edgeCount,
    method: "gradient_histogram_0.1deg",
  };
}

// =============================================================================
// 4. Background Structural Fingerprint & Camera Bump Evaluator
// =============================================================================

export function computeBackgroundFingerprint(grayOrRgba, width, height) {
  const gray = toGrayscaleBuffer(grayOrRgba, width, height);
  const gridWidth = 16;
  const gridHeight = 9;
  const cellMeans = new Float64Array(gridWidth * gridHeight);

  let minVal = Infinity;
  let maxVal = -Infinity;
  let totalMean = 0;

  for (let gy = 0; gy < gridHeight; gy += 1) {
    const y0 = Math.floor((gy * height) / gridHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / gridHeight));
    for (let gx = 0; gx < gridWidth; gx += 1) {
      const x0 = Math.floor((gx * width) / gridWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / gridWidth));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1; x += 1) {
          sum += gray[row + x];
          count += 1;
        }
      }
      const mean = count > 0 ? sum / count : 0;
      cellMeans[gy * gridWidth + gx] = mean;
      totalMean += mean;
      if (mean < minVal) minVal = mean;
      if (mean > maxVal) maxVal = mean;
    }
  }

  const span = maxVal - minVal;
  let fingerprint = "";
  for (let i = 0; i < cellMeans.length; i += 1) {
    const q = span > 1e-6 ? Math.round(((cellMeans[i] - minVal) / span) * 15) : 8;
    fingerprint += Math.max(0, Math.min(15, q)).toString(16);
  }

  // Dominant horizontal structural row (10%..80% height) for horizon shift detection
  const yStart = Math.max(1, Math.floor(height * 0.1));
  const yEnd = Math.min(height - 2, Math.floor(height * 0.8));
  let bestRow = Math.floor(height * 0.5);
  let bestEnergy = 0;
  for (let y = yStart; y <= yEnd; y += 1) {
    let rowEnergy = 0;
    const rowM = (y - 1) * width;
    const rowP = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      rowEnergy += Math.abs(gray[rowP + x] - gray[rowM + x]);
    }
    if (rowEnergy > bestEnergy) {
      bestEnergy = rowEnergy;
      bestRow = y;
    }
  }

  return {
    fingerprint,
    gridWidth,
    gridHeight,
    horizonYNorm: round4(bestRow / height),
    meanLuminance: round2(totalMean / cellMeans.length),
  };
}

export function evaluateCameraBump(storedProfile, currentMetrics) {
  const stored = storedProfile && typeof storedProfile === "object" ? storedProfile : {};
  const current = currentMetrics && typeof currentMetrics === "object" ? currentMetrics : {};
  const reasons = [];

  const storedRoll = Number(stored.roll_deg ?? 0);
  const currentRoll = Number(current.rollDeg ?? storedRoll);
  const rollDeltaDeg =
    Number.isFinite(storedRoll) && Number.isFinite(currentRoll)
      ? Math.abs(currentRoll - storedRoll)
      : 0;
  if (rollDeltaDeg > 0.8) {
    reasons.push(`Roll drift ${round2(rollDeltaDeg)}° exceeds 0.8° camera-bump threshold`);
  }

  let pixelShiftPx = 0;
  if (typeof current.pixelShift === "number" && Number.isFinite(current.pixelShift)) {
    pixelShiftPx = Math.abs(current.pixelShift);
  } else {
    const storedVp = stored.vp_xy_json && typeof stored.vp_xy_json === "object" ? stored.vp_xy_json : null;
    const currentVp = current.vp && typeof current.vp === "object" ? current.vp : null;
    if (
      storedVp &&
      currentVp &&
      Number.isFinite(Number(storedVp.x)) &&
      Number.isFinite(Number(storedVp.y)) &&
      Number.isFinite(Number(currentVp.x)) &&
      Number.isFinite(Number(currentVp.y))
    ) {
      pixelShiftPx = Math.max(
        pixelShiftPx,
        Math.hypot(Number(currentVp.x) - Number(storedVp.x), Number(currentVp.y) - Number(storedVp.y)),
      );
    }

    const storedHorizon = Number(storedVp?.horizonYNorm ?? stored.horizonYNorm);
    const currentHorizon = Number(current.horizonYNorm);
    const frameHeight = Number.isFinite(Number(current.frameHeight ?? stored.frame_height))
      ? Number(current.frameHeight ?? stored.frame_height)
      : 720;
    if (Number.isFinite(storedHorizon) && Number.isFinite(currentHorizon)) {
      pixelShiftPx = Math.max(pixelShiftPx, Math.abs(currentHorizon - storedHorizon) * frameHeight);
    }
  }

  if (pixelShiftPx > 12) {
    reasons.push(`Image shift ${round2(pixelShiftPx)}px exceeds 12px camera-bump threshold`);
  }

  let fingerprintDistance = null;
  const storedFp =
    typeof stored.bg_structural_fingerprint === "string"
      ? stored.bg_structural_fingerprint.trim().toLowerCase()
      : "";
  const currentFp =
    typeof current.fingerprint === "string" ? current.fingerprint.trim().toLowerCase() : "";
  if (storedFp.length > 0 && storedFp.length === currentFp.length) {
    let sumDiff = 0;
    let validChars = 0;
    for (let i = 0; i < storedFp.length; i += 1) {
      const a = Number.parseInt(storedFp[i], 16);
      const b = Number.parseInt(currentFp[i], 16);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        sumDiff += Math.abs(a - b) / 15;
        validChars += 1;
      }
    }
    if (validChars > 0) {
      fingerprintDistance = sumDiff / validChars;
      if (fingerprintDistance > 0.25) {
        reasons.push(
          `Background structural fingerprint distance ${round3(fingerprintDistance)} exceeds 0.25 threshold`,
        );
      }
    }
  }

  return {
    bumped: reasons.length > 0,
    reasons,
    rollDeltaDeg: round3(rollDeltaDeg),
    pixelShiftPx: round2(pixelShiftPx),
    fingerprintDistance: fingerprintDistance !== null ? round3(fingerprintDistance) : null,
  };
}

// =============================================================================
// 5. Mat-Edge Vanishing Point Detector with Honest Abstention
// =============================================================================

function fitTotalLeastSquaresLine(points) {
  let wSum = 0;
  let mx = 0;
  let my = 0;
  for (const pt of points) {
    wSum += pt.w;
    mx += pt.x * pt.w;
    my += pt.y * pt.w;
  }
  if (wSum <= 0) return null;
  mx /= wSum;
  my /= wSum;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const pt of points) {
    const dx = pt.x - mx;
    const dy = pt.y - my;
    sxx += pt.w * dx * dx;
    syy += pt.w * dy * dy;
    sxy += pt.w * dx * dy;
  }
  sxx /= wSum;
  syy /= wSum;
  sxy /= wSum;

  const tangentRad = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const tx = Math.cos(tangentRad);
  const ty = Math.sin(tangentRad);
  const nx = -ty;
  const ny = tx;
  const c = -(nx * mx + ny * my);

  // Measure span along tangent axis & perpendicular RMS error
  let tMin = Infinity;
  let tMax = -Infinity;
  let perpSqSum = 0;
  for (const pt of points) {
    const dx = pt.x - mx;
    const dy = pt.y - my;
    const t = dx * tx + dy * ty;
    const d = dx * nx + dy * ny;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
    perpSqSum += pt.w * d * d;
  }

  return {
    a: nx,
    b: ny,
    c,
    mx,
    my,
    tx,
    ty,
    tMin,
    tMax,
    span: tMax - tMin,
    rmsPerp: Math.sqrt(perpSqSum / wSum),
    tangentDeg: wrapDeg90((tangentRad * 180) / Math.PI),
    weight: wSum,
    count: points.length,
  };
}

export function detectMatEdgeVanishingPoint(grayOrRgba, width, height, options = {}) {
  const minEdges = Number.isInteger(options.minEdges) && options.minEdges >= 1 ? options.minEdges : 1;
  const gradThreshold = Number.isFinite(options.gradThreshold) ? options.gradThreshold : 16;
  const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : 0.65;

  const gray = toGrayscaleBuffer(grayOrRgba, width, height);
  const blurred = gaussianBlur3x3(gray, width, height);

  const yStart = Math.max(2, Math.floor(height * 0.45));
  const yEnd = height - 2;
  const xStart = 2;
  const xEnd = width - 2;

  const gxMap = new Float32Array(width * height);
  const gyMap = new Float32Array(width * height);
  const magMap = new Float32Array(width * height);

  // Hough parameters: angle step 2°, rho step 2px
  const rhoStep = 2;
  const diag = Math.ceil(Math.hypot(width, height));
  const rhoOffset = diag;
  const numRhoBins = Math.ceil((2 * diag) / rhoStep) + 1;
  const numPhiBins = 90; // 0°..180° at 2° resolution

  const leftAccum = new Float64Array(numPhiBins * numRhoBins);
  const rightAccum = new Float64Array(numPhiBins * numRhoBins);
  const leftPixels = [];
  const rightPixels = [];

  for (let y = yStart; y < yEnd; y += 1) {
    const rowM = (y - 1) * width;
    const rowC = y * width;
    const rowP = (y + 1) * width;
    for (let x = xStart; x < xEnd; x += 1) {
      const gx =
        (3 * (blurred[rowM + x + 1] - blurred[rowM + x - 1]) +
          10 * (blurred[rowC + x + 1] - blurred[rowC + x - 1]) +
          3 * (blurred[rowP + x + 1] - blurred[rowP + x - 1])) /
        16;
      const gy =
        (3 * (blurred[rowP + x - 1] - blurred[rowM + x - 1]) +
          10 * (blurred[rowP + x] - blurred[rowM + x]) +
          3 * (blurred[rowP + x + 1] - blurred[rowM + x + 1])) /
        16;
      const mag = Math.hypot(gx, gy);
      const idx = rowC + x;
      gxMap[idx] = gx;
      gyMap[idx] = gy;
      magMap[idx] = mag;

      if (mag < gradThreshold) continue;

      const tangentDeg = wrapDeg90((Math.atan2(-gx, gy) * 180) / Math.PI);
      const isLeftConverging = tangentDeg <= -15 && tangentDeg >= -75;
      const isRightConverging = tangentDeg >= 15 && tangentDeg <= 75;
      if (!isLeftConverging && !isRightConverging) continue;

      let phiRad = Math.atan2(gy, gx);
      if (phiRad < 0) phiRad += Math.PI;
      if (phiRad >= Math.PI) phiRad -= Math.PI;
      const phiDeg = (phiRad * 180) / Math.PI;
      const phiBin = Math.min(numPhiBins - 1, Math.floor(phiDeg / 2));

      const rho = x * Math.cos(phiRad) + y * Math.sin(phiRad);
      const rhoBin = Math.max(0, Math.min(numRhoBins - 1, Math.round((rho + rhoOffset) / rhoStep)));

      const cell = phiBin * numRhoBins + rhoBin;
      if (isLeftConverging) {
        leftAccum[cell] += mag;
        leftPixels.push({ x, y, w: mag, gx, gy, phiRad, phiDeg });
      } else {
        rightAccum[cell] += mag;
        rightPixels.push({ x, y, w: mag, gx, gy, phiRad, phiDeg });
      }
    }
  }

  const minSpanPx = Math.max(20, Math.min(width, height) * 0.14);

  function extractValidatedLines(accum, sidePixels, expectNegativeTangent) {
    if (sidePixels.length < 15) return [];

    // Collect candidate peaks sorted by accumulated gradient weight
    const peaks = [];
    for (let pb = 0; pb < numPhiBins; pb += 1) {
      const base = pb * numRhoBins;
      for (let rb = 0; rb < numRhoBins; rb += 1) {
        const val = accum[base + rb];
        if (val < gradThreshold * 14) continue;
        // 3x3 local-maximum check
        let isMax = true;
        for (let dp = -1; dp <= 1 && isMax; dp += 1) {
          const np = pb + dp;
          if (np < 0 || np >= numPhiBins) continue;
          for (let dr = -1; dr <= 1; dr += 1) {
            if (dp === 0 && dr === 0) continue;
            const nr = rb + dr;
            if (nr < 0 || nr >= numRhoBins) continue;
            if (accum[np * numRhoBins + nr] > val) {
              isMax = false;
              break;
            }
          }
        }
        if (isMax) {
          peaks.push({ pb, rb, val });
        }
      }
    }
    peaks.sort((a, b) => b.val - a.val);

    const acceptedLines = [];
    for (const peak of peaks.slice(0, 12)) {
      if (acceptedLines.length >= 4) break;
      const peakPhiRad = ((peak.pb * 2 + 1) * Math.PI) / 180;
      const peakRho = peak.rb * rhoStep - rhoOffset;
      const cosP = Math.cos(peakPhiRad);
      const sinP = Math.sin(peakPhiRad);

      const inliers = [];
      for (const px of sidePixels) {
        const dist = Math.abs(px.x * cosP + px.y * sinP - peakRho);
        if (dist > 3.0) continue;
        let dPhi = Math.abs(px.phiDeg - (peak.pb * 2 + 1));
        if (dPhi > 90) dPhi = 180 - dPhi;
        if (dPhi <= 10) inliers.push(px);
      }
      if (inliers.length < 15) continue;

      const fitted = fitTotalLeastSquaresLine(inliers);
      if (!fitted || fitted.span < minSpanPx) continue;
      if (expectNegativeTangent && !(fitted.tangentDeg <= -15 && fitted.tangentDeg >= -75)) continue;
      if (!expectNegativeTangent && !(fitted.tangentDeg >= 15 && fitted.tangentDeg <= 75)) continue;

      // Deduplicate lines that are nearly identical to an already accepted line
      const duplicate = acceptedLines.some((existing) => {
        const angleDiff = Math.abs(existing.tangentDeg - fitted.tangentDeg);
        const midDist = Math.abs(existing.a * fitted.mx + existing.b * fitted.my + existing.c);
        return angleDiff < 4 && midDist < 8;
      });
      if (duplicate) continue;

      // Coherent-polarity segment continuity verification (rejects random white noise decisively!)
      const sampleSteps = Math.max(16, Math.round(fitted.span));
      let posAligned = 0;
      let negAligned = 0;
      let validSteps = 0;
      const cosTol = Math.cos((12 * Math.PI) / 180);

      for (let s = 0; s < sampleSteps; s += 1) {
        const t = fitted.tMin + (s / (sampleSteps - 1)) * fitted.span;
        const sx = fitted.mx + t * fitted.tx;
        const sy = fitted.my + t * fitted.ty;
        const ix = Math.round(sx);
        const iy = Math.round(sy);
        if (ix < 2 || ix >= width - 2 || iy < yStart || iy >= yEnd) continue;
        validSteps += 1;

        let hitPos = false;
        let hitNeg = false;
        for (let perp = -1; perp <= 1; perp += 1) {
          const px = Math.round(sx + perp * fitted.a);
          const py = Math.round(sy + perp * fitted.b);
          if (px < 1 || px >= width - 1 || py < yStart || py >= yEnd) continue;
          const pIdx = py * width + px;
          const m = magMap[pIdx];
          if (m < gradThreshold) continue;
          const dot = (gxMap[pIdx] * fitted.a + gyMap[pIdx] * fitted.b) / m;
          if (dot >= cosTol) hitPos = true;
          if (dot <= -cosTol) hitNeg = true;
        }
        if (hitPos) posAligned += 1;
        if (hitNeg) negAligned += 1;
      }

      if (validSteps < 14) continue;
      const continuity = Math.max(posAligned, negAligned) / validSteps;
      if (continuity < 0.55) continue;

      acceptedLines.push({ ...fitted, continuity });
    }

    return acceptedLines;
  }

  const leftLines = extractValidatedLines(leftAccum, leftPixels, true);
  const rightLines = extractValidatedLines(rightAccum, rightPixels, false);

  if (leftLines.length < minEdges || rightLines.length < minEdges) {
    return {
      status: "abstained",
      vp: null,
      confidence: 0,
      reason: "insufficient_coherent_mat_edges",
      leftSupport: leftLines.length,
      rightSupport: rightLines.length,
    };
  }

  const intersections = [];
  let maxAngularSpread = 0;

  for (const lLine of leftLines) {
    for (const rLine of rightLines) {
      const spread = Math.abs(rLine.tangentDeg - lLine.tangentDeg);
      if (spread < 12) continue;
      const det = lLine.a * rLine.b - rLine.a * lLine.b;
      if (Math.abs(det) < 1e-6) continue;
      const ix = (lLine.b * rLine.c - rLine.b * lLine.c) / det;
      const iy = (lLine.c * rLine.a - rLine.c * lLine.a) / det;
      if (!Number.isFinite(ix) || !Number.isFinite(iy)) continue;
      if (spread > maxAngularSpread) maxAngularSpread = spread;
      intersections.push({ x: ix, y: iy, quality: Math.min(lLine.continuity, rLine.continuity) });
    }
  }

  if (intersections.length === 0 || maxAngularSpread < 12) {
    return {
      status: "abstained",
      vp: null,
      confidence: 0,
      reason: "insufficient_angular_spread",
      leftSupport: leftLines.length,
      rightSupport: rightLines.length,
    };
  }

  const xs = intersections.map((p) => p.x).sort((a, b) => a - b);
  const ys = intersections.map((p) => p.y).sort((a, b) => a - b);
  const vx = medianOfSorted(xs);
  const vy = medianOfSorted(ys);

  // Geometric sanity gate: VP must fall inside realistic DL bay frame window
  const inBounds =
    vx >= 0.15 * width &&
    vx <= 0.85 * width &&
    vy >= 0.05 * height &&
    vy <= 0.65 * height;

  if (!inBounds) {
    return {
      status: "abstained",
      vp: null,
      confidence: 0,
      reason: "vp_out_of_geometric_bounds",
      leftSupport: leftLines.length,
      rightSupport: rightLines.length,
    };
  }

  // Evaluate consensus residuals of all validated lines against (vx, vy)
  const allLines = [...leftLines, ...rightLines];
  const avgContinuity = allLines.reduce((s, l) => s + l.continuity, 0) / allLines.length;
  const maxResidual = allLines.reduce(
    (m, l) => Math.max(m, Math.abs(l.a * vx + l.b * vy + l.c)),
    0,
  );
  const residualScore = Math.max(0, 1 - maxResidual / (0.08 * Math.min(width, height)));
  const confidence = Math.max(0, Math.min(1, avgContinuity * 0.6 + residualScore * 0.4));

  if (confidence < minConfidence) {
    return {
      status: "abstained",
      vp: null,
      confidence: round3(confidence),
      reason: "confidence_below_threshold",
      leftSupport: leftLines.length,
      rightSupport: rightLines.length,
    };
  }

  return {
    status: "detected",
    vp: { x: round2(vx), y: round2(vy) },
    confidence: round3(confidence),
    leftSupport: leftLines.length,
    rightSupport: rightLines.length,
    angularSpreadDeg: round2(maxAngularSpread),
  };
}

// =============================================================================
// 6. 2-Click Calibration, 3:1 Tempo, and Before-vs-After Composite Geometry
// =============================================================================

export function computeRollFromTwoClicks(p1, p2) {
  if (
    !p1 ||
    !p2 ||
    !Number.isFinite(Number(p1.x)) ||
    !Number.isFinite(Number(p1.y)) ||
    !Number.isFinite(Number(p2.x)) ||
    !Number.isFinite(Number(p2.y))
  ) {
    throw new TypeError("Both click points must have finite x and y coordinates");
  }
  const dx = Number(p2.x) - Number(p1.x);
  const dy = Number(p2.y) - Number(p1.y);
  if (Math.hypot(dx, dy) < 1) {
    throw new RangeError("Click two distinct points separated by at least 1 pixel");
  }

  let deg = wrapDeg90((Math.atan2(dy, dx) * 180) / Math.PI);
  if (deg > 45) deg -= 90;
  if (deg < -45) deg += 90;
  return round3(deg);
}

export function computeTempo3To1(p1Sec, p4Sec, p7Sec) {
  const p1 = Number(p1Sec);
  const p4 = Number(p4Sec);
  const p7 = Number(p7Sec);
  if (!Number.isFinite(p1) || !Number.isFinite(p4) || !Number.isFinite(p7)) {
    throw new RangeError("P1, P4, and P7 timestamps must be finite numbers");
  }
  if (p1 < 0 || p4 <= p1 || p7 <= p4) {
    throw new RangeError("Timestamps must satisfy 0 <= P1 < P4 < P7");
  }

  const backswingSec = round3(p4 - p1);
  const downswingSec = round3(p7 - p4);
  const ratio = round2(backswingSec / downswingSec);

  let band = "ideal_3_to_1";
  if (ratio < 2.7) band = "quick_transition";
  else if (ratio > 3.3) band = "slow_backswing";

  return {
    ratio,
    backswingSec,
    downswingSec,
    band,
  };
}

function fitRectInside(srcW, srcH, container) {
  const scale = Math.min(container.width / srcW, container.height / srcH);
  const drawW = Math.round(srcW * scale);
  const drawH = Math.round(srcH * scale);
  return {
    x: Math.round(container.x + (container.width - drawW) / 2),
    y: Math.round(container.y + (container.height - drawH) / 2),
    width: drawW,
    height: drawH,
  };
}

export function buildComparisonLayout(width, height) {
  const srcW = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 1280;
  const srcH = Number.isFinite(Number(height)) && Number(height) > 0 ? Number(height) : 720;

  const canvasWidth = 1600;
  const canvasHeight = 720;
  const padding = 16;
  const gap = 16;
  const headerHeight = 56;
  const footerHeight = 44;

  const panelWidth = Math.floor((canvasWidth - padding * 2 - gap) / 2); // 776
  const panelHeight = canvasHeight - headerHeight - footerHeight; // 620

  const beforeRect = {
    x: padding,
    y: headerHeight,
    width: panelWidth,
    height: panelHeight,
  };
  const afterRect = {
    x: padding + panelWidth + gap,
    y: headerHeight,
    width: panelWidth,
    height: panelHeight,
  };

  return {
    canvasWidth,
    canvasHeight,
    padding,
    gap,
    headerHeight,
    footerHeight,
    beforeRect,
    afterRect,
    beforeDrawRect: fitRectInside(srcW, srcH, beforeRect),
    afterDrawRect: fitRectInside(srcW, srcH, afterRect),
    sourceAspectRatio: round4(srcW / srcH),
    jpegQuality: 0.9,
  };
}

// =============================================================================
// 7. Leveled Canvas Projection, Frame-Busting, & Safe Storage Path Sanitization
// =============================================================================

export function projectRawPointToLeveledCanvas(point, srcSize, canvasSize, rollDeg = 0) {
  if (
    !point ||
    !srcSize ||
    !canvasSize ||
    !Number.isFinite(Number(point.x)) ||
    !Number.isFinite(Number(point.y)) ||
    !Number.isFinite(Number(srcSize.width)) ||
    !Number.isFinite(Number(srcSize.height)) ||
    !Number.isFinite(Number(canvasSize.width)) ||
    !Number.isFinite(Number(canvasSize.height)) ||
    Number(srcSize.width) <= 0 ||
    Number(srcSize.height) <= 0 ||
    Number(canvasSize.width) <= 0 ||
    Number(canvasSize.height) <= 0
  ) {
    throw new RangeError("projectRawPointToLeveledCanvas requires finite coordinates and positive dimensions");
  }

  const px = Number(point.x);
  const py = Number(point.y);
  const vw = Number(srcSize.width);
  const vh = Number(srcSize.height);
  const cw = Number(canvasSize.width);
  const ch = Number(canvasSize.height);
  const safeRoll = Number.isFinite(Number(rollDeg)) ? Number(rollDeg) : 0;

  const rollRad = (-safeRoll * Math.PI) / 180;
  const cosR = Math.cos(rollRad);
  const sinR = Math.sin(rollRad);
  const coverScale = Math.abs(cosR) + Math.abs(sinR) * Math.max(cw / ch, ch / cw);
  const fitScale = Math.min(cw / vw, ch / vh) * coverScale;

  const lx = (px - vw / 2) * fitScale;
  const ly = (py - vh / 2) * fitScale;

  const rx = lx * cosR - ly * sinR;
  const ry = lx * sinR + ly * cosR;

  return {
    x: round2(cw / 2 + rx),
    y: round2(ch / 2 + ry),
  };
}

export function isFramedWindow(win = typeof window !== "undefined" ? window : undefined) {
  if (!win) return false;
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

export function sanitizeStorageObjectPath(rawPath, expectedUserId) {
  const uid = typeof expectedUserId === "string" ? expectedUserId.trim().toLowerCase() : "";
  if (!UUID_REGEX.test(uid)) {
    throw new Error("Invalid expectedUserId: must be a valid UUID");
  }
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new Error("Storage object path must be a non-empty string");
  }
  const pathStr = rawPath.trim();
  if (/[\u0000-\u001F\u007F\\?#]/.test(pathStr)) {
    throw new Error("Storage object path contains forbidden characters");
  }
  if (/(?:%2e|%2f|%5c)/i.test(pathStr)) {
    throw new Error("Storage object path contains forbidden encoded traversal sequences");
  }
  if (pathStr.startsWith("/") || pathStr.endsWith("/")) {
    throw new Error("Storage object path must not have leading or trailing slashes");
  }

  const rawSegments = pathStr.split("/");
  if (rawSegments.length < 2) {
    throw new Error("Storage object path must include user folder and object key");
  }

  const normalizedSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (!seg || seg.trim() === "" || seg === "." || seg === "..") {
      throw new Error("Storage object path contains invalid or traversal segments");
    }
    normalizedSegments.push(i === 0 ? seg.toLowerCase() : seg);
  }

  if (normalizedSegments[0] !== uid) {
    throw new Error("Storage object path must begin with the authenticated user folder");
  }

  return {
    cleanPath: normalizedSegments.join("/"),
    encodedPath: normalizedSegments.map((s) => encodeURIComponent(s)).join("/"),
  };
}
