import test from "node:test";
import assert from "node:assert/strict";

async function loadCalibrationModule() {
  return await import("../../web/view/calibration.js");
}

/**
 * Renders a synthetic structural architectural scene (horizontal ceiling/mat beams + vertical bay walls)
 * rotated clockwise by `tiltDeg` degrees in screen coordinates (+x right, +y down) with smooth anti-aliasing.
 */
function renderTiltedStructuralRgba(width, height, tiltDeg) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const rad = (tiltDeg * Math.PI) / 180;
  const cos = Math.cos(-rad);
  const sin = Math.sin(-rad);
  const cx = width / 2;
  const cy = height / 2;

  const smoothStep = (edge0, edge1, x) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // Map screen (x, y) back to canonical unrotated scene coordinates (ux, uy)
      const dx = x - cx;
      const dy = y - cy;
      const ux = dx * cos - dy * sin + cx;
      const uy = dx * sin + dy * cos + cy;

      let lum = 40;
      // Strong horizontal screen top edge at uy = 38 and bottom mat edge at uy = 142
      if (uy >= 38 && uy <= 142 && ux >= 48 && ux <= width - 48) {
        lum = 210;
      }
      // Smooth anti-aliased transitions across edges for realistic sub-pixel gradients
      const topTransition = smoothStep(36.5, 39.5, uy);
      const bottomTransition = 1 - smoothStep(140.5, 143.5, uy);
      const leftTransition = smoothStep(46.5, 49.5, ux);
      const rightTransition = 1 - smoothStep(width - 49.5, width - 46.5, ux);
      const screenMask = topTransition * bottomTransition * leftTransition * rightTransition;

      // Secondary interior horizontal beam at uy = 90
      const midBeam = 1 - Math.min(1, Math.abs(uy - 90) / 2.2);
      lum = Math.round(35 + screenMask * 175 - screenMask * midBeam * 95);

      const idx = (y * width + x) * 4;
      rgba[idx] = lum;
      rgba[idx + 1] = lum;
      rgba[idx + 2] = lum;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Renders a synthetic DL bay mat trapezoid whose left & right edges converge exactly to (vpX, vpY).
 */
function renderMatTrapezoidRgba(width, height, vpX, vpY) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const yTopMat = Math.floor(height * 0.50);
  const yBottomMat = height - 4;
  // Left bottom corner at x = width * 0.14, right bottom corner at x = width * 0.86
  const xLeftBottom = width * 0.14;
  const xRightBottom = width * 0.86;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let lum = 45;
      if (y >= yTopMat && y <= yBottomMat) {
        const t = (y - vpY) / (yBottomMat - vpY);
        const xLeft = vpX + (xLeftBottom - vpX) * t;
        const xRight = vpX + (xRightBottom - vpX) * t;

        // Smooth edge transition (1.5 px) across mat boundary
        const leftEdge = Math.max(0, Math.min(1, (x - (xLeft - 1.0)) / 2.0));
        const rightEdge = Math.max(0, Math.min(1, ((xRight + 1.0) - x) / 2.0));
        const insideMat = leftEdge * rightEdge;

        // Also add an inner turf alignment stripe converging to the SAME VP
        const xInnerL = vpX + (width * 0.30 - vpX) * t;
        const xInnerR = vpX + (width * 0.70 - vpX) * t;
        const stripeL = Math.max(0, 1 - Math.abs(x - xInnerL) / 1.8);
        const stripeR = Math.max(0, 1 - Math.abs(x - xInnerR) / 1.8);

        lum = Math.round(45 + insideMat * 145 + Math.max(stripeL, stripeR) * 55);
      }
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.min(255, lum);
      rgba[idx + 1] = Math.min(255, lum);
      rgba[idx + 2] = Math.min(255, lum);
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Deterministic LCG pseudo-random white noise image for testing honest VP abstention.
 */
function renderDeterministicNoiseRgba(width, height, seed = 424242) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  let state = seed >>> 0;
  for (let i = 0; i < width * height; i += 1) {
    state = (1664525 * state + 1013904223) >>> 0;
    const v = (state >>> 24) & 0xff;
    const idx = i * 4;
    rgba[idx] = v;
    rgba[idx + 1] = v;
    rgba[idx + 2] = v;
    rgba[idx + 3] = 255;
  }
  return rgba;
}

test("detectStructuralRollDeg: recovers +5.0°, -5.0°, and 0.0° tilt accurately on synthetic RGBA buffers", async () => {
  const { detectStructuralRollDeg } = await loadCalibrationModule();
  const w = 320;
  const h = 180;

  const plus5 = detectStructuralRollDeg(renderTiltedStructuralRgba(w, h, 5.0), w, h);
  assert.ok(plus5.edgeCount >= 100, `Expected strong edge count, got ${plus5.edgeCount}`);
  assert.ok(plus5.confidence >= 0.65, `Expected high confidence, got ${plus5.confidence}`);
  assert.ok(
    Math.abs(plus5.rollDeg - 5.0) <= 0.6,
    `Expected +5.0° ± 0.6°, got ${plus5.rollDeg}°`,
  );

  const minus5 = detectStructuralRollDeg(renderTiltedStructuralRgba(w, h, -5.0), w, h);
  assert.ok(minus5.confidence >= 0.65, `Expected high confidence, got ${minus5.confidence}`);
  assert.ok(
    Math.abs(minus5.rollDeg - -5.0) <= 0.6,
    `Expected -5.0° ± 0.6°, got ${minus5.rollDeg}°`,
  );

  const zero = detectStructuralRollDeg(renderTiltedStructuralRgba(w, h, 0.0), w, h);
  assert.ok(zero.confidence >= 0.65, `Expected high confidence, got ${zero.confidence}`);
  assert.ok(
    Math.abs(zero.rollDeg) <= 0.3,
    `Expected 0.0° ± 0.3°, got ${zero.rollDeg}°`,
  );
});

test("computeStaticMedianFrame: removes transient moving golfer occlusion and recovers clean static background", async () => {
  const { computeStaticMedianFrame } = await loadCalibrationModule();
  const w = 32;
  const h = 18;
  const bgVal = 120;
  const frames = [];

  for (let f = 0; f < 5; f += 1) {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        // Moving bright bar occupies different x slice in each frame (only 1 of 5 frames per pixel)
        const isGolfer = x >= f * 6 && x < (f + 1) * 6;
        const val = isGolfer ? 250 : bgVal;
        const idx = (y * w + x) * 4;
        buf[idx] = val;
        buf[idx + 1] = val;
        buf[idx + 2] = val;
        buf[idx + 3] = 255;
      }
    }
    frames.push(buf);
  }

  const median = computeStaticMedianFrame(frames, w, h);
  assert.equal(median.length, w * h);
  for (let i = 0; i < median.length; i += 1) {
    assert.equal(median[i], bgVal, `Pixel ${i} should recover static background ${bgVal}, got ${median[i]}`);
  }
});

test("evaluateCameraBump: passes within tolerance (0.5°, 4px), triggers on roll > 0.8° (1.1°) or shift > 12px (15px) or fingerprint drift", async () => {
  const { evaluateCameraBump, computeBackgroundFingerprint } = await loadCalibrationModule();

  const w = 320;
  const h = 180;
  const fpA = computeBackgroundFingerprint(renderTiltedStructuralRgba(w, h, 0), w, h);
  assert.equal(fpA.fingerprint.length, 144);
  assert.equal(fpA.gridWidth, 16);
  assert.equal(fpA.gridHeight, 9);

  const stored = {
    roll_deg: 1.0,
    vp_xy_json: { x: 160, y: 50 },
    bg_structural_fingerprint: fpA.fingerprint,
  };

  // Within tolerances: 0.5° delta, 4px shift, identical fingerprint
  const ok = evaluateCameraBump(stored, {
    rollDeg: 1.5,
    vp: { x: 164, y: 50 },
    fingerprint: fpA.fingerprint,
  });
  assert.equal(ok.bumped, false);
  assert.deepEqual(ok.reasons, []);
  assert.equal(ok.rollDeltaDeg, 0.5);
  assert.equal(ok.pixelShiftPx, 4);

  // Roll drift > 0.8° (1.1° delta)
  const rollBumped = evaluateCameraBump(stored, {
    rollDeg: 2.1,
    vp: { x: 160, y: 50 },
    fingerprint: fpA.fingerprint,
  });
  assert.equal(rollBumped.bumped, true);
  assert.equal(rollBumped.rollDeltaDeg, 1.1);
  assert.ok(rollBumped.reasons.some((r) => /roll/i.test(r)));

  // Pixel shift > 12px (15px shift)
  const shiftBumped = evaluateCameraBump(stored, {
    rollDeg: 1.2,
    vp: { x: 175, y: 50 },
    fingerprint: fpA.fingerprint,
  });
  assert.equal(shiftBumped.bumped, true);
  assert.equal(shiftBumped.pixelShiftPx, 15);
  assert.ok(shiftBumped.reasons.some((r) => /shift/i.test(r)));

  // Fingerprint drift
  const invertedFp = fpA.fingerprint
    .split("")
    .map((ch) => (15 - parseInt(ch, 16)).toString(16))
    .join("");
  const fpBumped = evaluateCameraBump(stored, {
    rollDeg: 1.0,
    vp: { x: 160, y: 50 },
    fingerprint: invertedFp,
  });
  assert.equal(fpBumped.bumped, true);
  assert.ok(fpBumped.reasons.some((r) => /fingerprint/i.test(r)));
});

test("detectMatEdgeVanishingPoint: recovers synthetic perspective trapezoid VP accurately and HONESTLY ABSTAINS on noise and flat frames", async () => {
  const { detectMatEdgeVanishingPoint } = await loadCalibrationModule();
  const w = 320;
  const h = 180;
  const targetVpX = 162;
  const targetVpY = 52;

  const trapezoid = renderMatTrapezoidRgba(w, h, targetVpX, targetVpY);
  const detected = detectMatEdgeVanishingPoint(trapezoid, w, h);

  assert.equal(detected.status, "detected", `Expected detected VP, got ${JSON.stringify(detected)}`);
  assert.ok(detected.vp !== null);
  assert.ok(
    Math.abs(detected.vp.x - targetVpX) <= 6,
    `Expected vp.x ≈ ${targetVpX} ± 6, got ${detected.vp.x}`,
  );
  assert.ok(
    Math.abs(detected.vp.y - targetVpY) <= 6,
    `Expected vp.y ≈ ${targetVpY} ± 6, got ${detected.vp.y}`,
  );
  assert.ok(detected.confidence >= 0.65, `Expected confidence >= 0.65, got ${detected.confidence}`);

  // Random white noise MUST abstain honestly!
  const noise = renderDeterministicNoiseRgba(w, h);
  const noiseRes = detectMatEdgeVanishingPoint(noise, w, h);
  assert.equal(noiseRes.status, "abstained", `Expected abstained on noise, got ${JSON.stringify(noiseRes)}`);
  assert.equal(noiseRes.vp, null);

  // Uniform flat gray frame MUST abstain honestly!
  const flat = new Uint8ClampedArray(w * h * 4).fill(128);
  const flatRes = detectMatEdgeVanishingPoint(flat, w, h);
  assert.equal(flatRes.status, "abstained");
  assert.equal(flatRes.vp, null);
});

test("P0-2 classifyFrontVsRearFO: aligns with backend trackman_adapter (higher camera index [3]/_3_ wins Front FO over [2]/_2_, including URI basename fallback when CameraName omitted)", async () => {
  const { classifyFrontVsRearFO } = await loadCalibrationModule();

  // Bay 1 ground truth: See3CAM_24CUG[3] -> frontFo, See3CAM_24CUG[2] -> rearFoDuplicates
  const videos = [
    {
      Angle: "DL",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/dl.mp4",
      Metadata: { CameraName: "See3CAM_24CUG", FramesPrSecond: 120 },
    },
    {
      Angle: "FO",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/fo_cam2.mp4",
      Metadata: { CameraName: "See3CAM_24CUG[2]", FramesPrSecond: 90 },
    },
    {
      Angle: "FO",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/fo_cam3.mp4",
      Metadata: { CameraName: "See3CAM_24CUG[3]", FramesPrSecond: 60 },
    },
  ];

  const classified = classifyFrontVsRearFO(videos);
  assert.equal(classified.dl.cameraName, "See3CAM_24CUG");
  assert.equal(classified.dl.fps, 120);
  assert.equal(classified.dl.uri, "https://tmgolffiles.blob.core.windows.net/videos/dl.mp4");

  assert.equal(classified.frontFo.cameraName, "See3CAM_24CUG[3]");
  assert.equal(classified.frontFo.fps, 60);
  assert.equal(classified.frontFo.uri, "https://tmgolffiles.blob.core.windows.net/videos/fo_cam3.mp4");

  assert.equal(classified.rearFoDuplicates.length, 1);
  assert.equal(classified.rearFoDuplicates[0].cameraName, "See3CAM_24CUG[2]");
  assert.equal(classified.rearFoDuplicates[0].fps, 90);
  assert.equal(classified.rearFoDuplicates[0].uri, "https://tmgolffiles.blob.core.windows.net/videos/fo_cam2.mp4");

  // Omitted Metadata.CameraName: classify identically from URI pathname basenames (..._2_.mp4 vs ..._3_.mp4)
  const uriOnlyVideos = [
    {
      Angle: "DL",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/shot1_DL_See3CAM_24CUG.mp4?se=2099-01-01T00:00:00Z",
    },
    {
      Angle: "FO",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/shot1_FO_See3CAM_24CUG_2_.mp4?se=2099-01-01T00:00:00Z",
      Metadata: { FramesPrSecond: 60 },
    },
    {
      Angle: "FO",
      Uri: "https://tmgolffiles.blob.core.windows.net/videos/shot1_FO_See3CAM_24CUG_3_.mp4?se=2099-01-01T00:00:00Z",
      Metadata: { FramesPrSecond: 60 },
    },
  ];
  const classifiedUriOnly = classifyFrontVsRearFO(uriOnlyVideos);
  assert.equal(
    classifiedUriOnly.frontFo.uri,
    "https://tmgolffiles.blob.core.windows.net/videos/shot1_FO_See3CAM_24CUG_3_.mp4?se=2099-01-01T00:00:00Z",
  );
  assert.equal(classifiedUriOnly.rearFoDuplicates.length, 1);
  assert.equal(
    classifiedUriOnly.rearFoDuplicates[0].uri,
    "https://tmgolffiles.blob.core.windows.net/videos/shot1_FO_See3CAM_24CUG_2_.mp4?se=2099-01-01T00:00:00Z",
  );

  // Explicit Rear/Front labels beat numeric index and default FPS falls back to 60
  const explicit = classifyFrontVsRearFO([
    { Angle: "FO", Uri: "https://tmgolffiles.blob.core.windows.net/a_9_.mp4", Metadata: { CameraName: "Rear FO [9]" } },
    { Angle: "FO", Uri: "https://tmgolffiles.blob.core.windows.net/b_1_.mp4", Metadata: { CameraName: "Front FO [1]" } },
  ]);
  assert.equal(explicit.frontFo.cameraName, "Front FO [1]");
  assert.equal(explicit.frontFo.fps, 60);
  assert.equal(explicit.rearFoDuplicates.length, 1);
  assert.equal(explicit.rearFoDuplicates[0].cameraName, "Rear FO [9]");
});

test("P1-3 projectRawPointToLeveledCanvas: matches renderFrame exact fitScale*coverScale and -rollDeg rotation", async () => {
  const { projectRawPointToLeveledCanvas } = await loadCalibrationModule();

  // Case 1: rollDeg = 0 pure linear scaling (320x180 -> 1280x720 => 4x)
  const zeroCenter = projectRawPointToLeveledCanvas(
    { x: 160, y: 90 },
    { width: 320, height: 180 },
    { width: 1280, height: 720 },
    0,
  );
  assert.deepEqual(zeroCenter, { x: 640, y: 360 });

  const zeroVp = projectRawPointToLeveledCanvas(
    { x: 162, y: 52 },
    { width: 320, height: 180 },
    { width: 1280, height: 720 },
    0,
  );
  assert.deepEqual(zeroVp, { x: 648, y: 208 });

  // Case 2: rollDeg = +5.0° levels a +5° sloped point back onto horizontal center line y = 360
  const tiltRad = (5 * Math.PI) / 180;
  const rawTiltedPoint = { x: 160 + 100, y: 90 + 100 * Math.tan(tiltRad) };
  const projected = projectRawPointToLeveledCanvas(
    rawTiltedPoint,
    { width: 320, height: 180 },
    { width: 1280, height: 720 },
    5,
  );
  assert.ok(
    Math.abs(projected.y - 360) <= 0.05,
    `Expected leveled y ≈ 360.0, got ${projected.y}`,
  );
  const coverScale = Math.cos(tiltRad) + Math.sin(tiltRad) * (1280 / 720);
  const expectedX = 640 + (100 * 4 * coverScale) / Math.cos(tiltRad);
  assert.ok(
    Math.abs(projected.x - expectedX) <= 0.1,
    `Expected projected x ≈ ${expectedX.toFixed(2)}, got ${projected.x}`,
  );

  // Center point stays invariant under any roll
  const rotCenter = projectRawPointToLeveledCanvas(
    { x: 160, y: 90 },
    { width: 320, height: 180 },
    { width: 1280, height: 720 },
    5,
  );
  assert.deepEqual(rotCenter, { x: 640, y: 360 });
});

test("P1-5 isFramedWindow and sanitizeStorageObjectPath: frame-busting detection and strict per-user storage path validation/encoding", async () => {
  const { isFramedWindow, sanitizeStorageObjectPath } = await loadCalibrationModule();

  // Frame-busting tests
  const topWin = {};
  topWin.self = topWin;
  topWin.top = topWin;
  assert.equal(isFramedWindow(topWin), false);
  assert.equal(isFramedWindow({ self: {}, top: topWin }), true);
  assert.equal(
    isFramedWindow({
      get self() {
        return this;
      },
      get top() {
        throw new Error("Blocked cross-origin");
      },
    }),
    true,
  );

  const uid = "123e4567-e89b-12d3-a456-426614174000";
  const otherUid = "999e4567-e89b-12d3-a456-426614174000";

  // Valid user-scoped path with spaces and '+' special characters
  const clean = sanitizeStorageObjectPath(`${uid.toUpperCase()}/sessions/bay 1/shot+1.jpg`, uid);
  assert.equal(clean.cleanPath, `${uid}/sessions/bay 1/shot+1.jpg`);
  assert.equal(clean.encodedPath, `${uid}/sessions/bay%201/shot%2B1.jpg`);

  // Must reject traversal, dot segments, empty segments, leading/trailing slashes, encoded traversal, and cross-user paths
  for (const badPath of [
    "../other-user/x.jpg",
    `${uid}/../${otherUid}/x.jpg`,
    `${uid}/./sessions/x.jpg`,
    `${uid}//sessions/x.jpg`,
    `/${uid}/sessions/x.jpg`,
    `${uid}/sessions/x.jpg/`,
    `${otherUid}/sessions/x.jpg`,
    `${uid}/sessions/%2e%2e/x.jpg`,
    `${uid}/sessions/x.jpg?download=1`,
    `${uid}/sessions/x.jpg#frag`,
    `${uid}\\sessions\\x.jpg`,
    "",
  ]) {
    assert.throws(
      () => sanitizeStorageObjectPath(badPath, uid),
      `Expected sanitizeStorageObjectPath to reject: ${badPath}`,
    );
  }
});

test("P1-1 & P1-3 view.js integration: merges existing pose_and_visual_json before PATCH, unwraps Report.StrokeGroups, prefills bay keys, and enforces frame-busting + sanitizeStorageObjectPath", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const viewJs = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../web/view/view.js"),
    "utf8",
  );

  // P1-1: GET existing pose_and_visual_json before PATCH and shallow-merge
  assert.match(viewJs, /select=pose_and_visual_json/);
  assert.match(viewJs, /\.\.\.existingPose[\s\S]*?\.\.\.visualMeta/);

  // P1-3: projectRawPointToLeveledCanvas used in runAutoCalibration + Report.StrokeGroups fallback + Device/Client prefill
  assert.match(viewJs, /projectRawPointToLeveledCanvas\s*\(/);
  assert.match(viewJs, /report\?\.Report\?\.StrokeGroups|rootReport\?\.StrokeGroups/);
  assert.match(viewJs, /FacilityName/);
  assert.match(viewJs, /BayName/);

  // P1-5: isFramedWindow enforcement and sanitizeStorageObjectPath used in upload & saved-before loader
  assert.match(viewJs, /isFramedWindow\s*\(\s*window\s*\)/);
  assert.ok(
    (viewJs.match(/sanitizeStorageObjectPath\s*\(/g) || []).length >= 2,
    "sanitizeStorageObjectPath must be enforced in both upload and saved-before load paths",
  );
});

test("computeRollFromTwoClicks, computeTempo3To1, extractTrackManViewParams, and buildComparisonLayout: exact geometry and validation", async () => {
  const {
    computeRollFromTwoClicks,
    computeTempo3To1,
    extractTrackManViewParams,
    buildComparisonLayout,
  } = await loadCalibrationModule();

  // 2-click roll angle (+5°, -5°, right-to-left click, and vertical wall post)
  const dy5 = 200 * Math.tan((5 * Math.PI) / 180);
  assert.ok(Math.abs(computeRollFromTwoClicks({ x: 0, y: 100 }, { x: 200, y: 100 + dy5 }) - 5.0) < 0.01);
  assert.ok(Math.abs(computeRollFromTwoClicks({ x: 200, y: 100 + dy5 }, { x: 0, y: 100 }) - 5.0) < 0.01);
  assert.ok(Math.abs(computeRollFromTwoClicks({ x: 0, y: 100 }, { x: 200, y: 100 - dy5 }) - -5.0) < 0.01);
  assert.throws(() => computeRollFromTwoClicks({ x: 10, y: 10 }, { x: 10, y: 10 }));

  // 3:1 Tempo math
  const ideal = computeTempo3To1(1.0, 1.9, 2.2);
  assert.deepEqual(ideal, {
    ratio: 3,
    backswingSec: 0.9,
    downswingSec: 0.3,
    band: "ideal_3_to_1",
  });

  const quick = computeTempo3To1(0.5, 1.1, 1.4);
  assert.equal(quick.ratio, 2);
  assert.equal(quick.band, "quick_transition");

  const slow = computeTempo3To1(0.2, 1.4, 1.7);
  assert.equal(slow.ratio, 4);
  assert.equal(slow.band, "slow_backswing");

  assert.throws(() => computeTempo3To1(1.0, 0.9, 2.0));
  assert.throws(() => computeTempo3To1(1.0, 1.5, 1.5));

  // URL parameter parsing & SSRF rejection
  const rUuid = "123e4567-e89b-12d3-a456-426614174000";
  const sUuid = "223e4567-e89b-12d3-a456-426614174000";
  const shot1 = "323e4567-e89b-12d3-a456-426614174000";
  const parsed = extractTrackManViewParams(`?r=${rUuid.toUpperCase()}&session=${sUuid}&shots=${shot1},bad-id`);
  assert.equal(parsed.reportId, rUuid);
  assert.equal(parsed.sourceKind, "report");
  assert.equal(parsed.sourceId, rUuid);
  assert.equal(parsed.sessionId, sUuid);
  assert.deepEqual(parsed.shotIds, [shot1]);
  assert.equal(parsed.errors.length, 1);

  const ssrf = extractTrackManViewParams("?r=http://169.254.169.254/latest/meta-data/");
  assert.equal(ssrf.reportId, null);
  assert.equal(ssrf.sourceId, null);
  assert.ok(ssrf.errors.length >= 1);

  // Before-vs-After layout
  const layout = buildComparisonLayout(1280, 720);
  assert.equal(layout.canvasWidth, 1600);
  assert.equal(layout.canvasHeight, 720);
  assert.equal(layout.jpegQuality, 0.9);
  assert.equal(layout.beforeRect.width, layout.afterRect.width);
  assert.ok(layout.afterRect.x > layout.beforeRect.x + layout.beforeRect.width);
  assert.ok(layout.beforeDrawRect.width <= layout.beforeRect.width);
  assert.ok(layout.beforeDrawRect.height <= layout.beforeRect.height);
});
