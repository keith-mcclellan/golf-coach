// Holistic Golf Coach v5.0 — Client-Side GPU Visual Studio Controller (/view).
// Strictly builds all dynamic DOM via document.createElement, textContent, and replaceChildren.

import { APP_CONFIG } from "../config.js";
import {
  buildComparisonLayout,
  classifyFrontVsRearFO,
  computeBackgroundFingerprint,
  computeRollFromTwoClicks,
  computeStaticMedianFrame,
  computeTempo3To1,
  detectMatEdgeVanishingPoint,
  detectStructuralRollDeg,
  evaluateCameraBump,
  extractTrackManViewParams,
  isFramedWindow,
  parseTrackManPasteInput,
  projectRawPointToLeveledCanvas,
  sanitizeStorageObjectPath,
} from "./calibration.js";

const SESSION_STORAGE_KEY = "hgc_web_session";
const TRACKMAN_API_BASE = "https://golf-player-activities.trackmangolf.com/api/reports";
const MEDIAPIPE_ESM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/+esm";
const MEDIAPIPE_WASM_ROOT = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const MEDIAPIPE_MODEL_FULL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task";
const MEDIAPIPE_MODEL_LITE =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const POSE_CONNECTIONS = [
  [11, 12], // shoulders
  [11, 23], // left torso
  [12, 24], // right torso
  [23, 24], // hips
  [11, 13],
  [13, 15], // left arm
  [12, 14],
  [14, 16], // right arm
  [23, 25],
  [25, 27], // left leg
  [24, 26],
  [26, 28], // right leg
];

function isMobilePoseProfile() {
  if (typeof navigator === "undefined") return false;
  const cores = Number(navigator.hardwareConcurrency || 8);
  const ua = String(navigator.userAgent || "");
  return cores <= 4 || /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

function initVisualStudio() {
  const statusBanner = document.getElementById("status-banner");
  const trackmanForm = document.getElementById("trackman-source-form");
  const trackmanInput = document.getElementById("trackman-input");
  const localVideoInput = document.getElementById("local-video-input");
  const sessionPickerRow = document.getElementById("session-picker-row");
  const shotSelect = document.getElementById("shot-select");
  const facilityKeyInput = document.getElementById("facility-key-input");
  const bayKeyInput = document.getElementById("bay-key-input");
  const cameraButtons = document.getElementById("camera-buttons");
  const showRearFoCb = document.getElementById("show-rear-fo-cb");
  const fpsBadge = document.getElementById("fps-badge");

  const metricRoll = document.getElementById("metric-roll");
  const metricVp = document.getElementById("metric-vp");
  const metricTempo = document.getElementById("metric-tempo");
  const metricPose = document.getElementById("metric-pose");

  const videoEl = document.getElementById("source-video");
  const canvasEl = document.getElementById("studio-canvas");
  const ctx = canvasEl?.getContext("2d");

  const timelineScrubber = document.getElementById("timeline-scrubber");
  const timeReadout = document.getElementById("time-readout");
  const playPauseBtn = document.getElementById("play-pause-btn");
  const stepBackBtn = document.getElementById("step-back-btn");
  const stepFwdBtn = document.getElementById("step-fwd-btn");
  const speedButtons = [...document.querySelectorAll(".speed-btn")];

  const setP1Btn = document.getElementById("set-p1-btn");
  const setP4Btn = document.getElementById("set-p4-btn");
  const setP7Btn = document.getElementById("set-p7-btn");
  const clearTempoBtn = document.getElementById("clear-tempo-btn");

  const autoCalibrateBtn = document.getElementById("auto-calibrate-btn");
  const toggleGridBtn = document.getElementById("toggle-grid-btn");
  const toggleVpBtn = document.getElementById("toggle-vp-btn");
  const togglePoseBtn = document.getElementById("toggle-pose-btn");
  const calibrateRollBtn = document.getElementById("calibrate-roll-btn");
  const calibrateVpBtn = document.getElementById("calibrate-vp-btn");
  const resetCalibrationBtn = document.getElementById("reset-calibration-btn");

  const captureBeforeBtn = document.getElementById("capture-before-btn");
  const captureAfterBtn = document.getElementById("capture-after-btn");
  const renderCompareBtn = document.getElementById("render-compare-btn");
  const clearCompareBtn = document.getElementById("clear-compare-btn");
  const savedBeforePathInput = document.getElementById("saved-before-path-input");
  const loadSavedBeforeBtn = document.getElementById("load-saved-before-btn");
  const compareStage = document.getElementById("compare-stage");
  const compareCanvas = document.getElementById("compare-canvas");

  const targetShotIdSelect = document.getElementById("target-shot-id-select");
  const exportSourceSelect = document.getElementById("export-source-select");
  const uploadSnapshotBtn = document.getElementById("upload-snapshot-btn");
  const downloadJpegBtn = document.getElementById("download-jpeg-btn");

  const authDetails = document.getElementById("auth-details");
  const authSummary = document.getElementById("auth-summary");
  const signedInBar = document.getElementById("signed-in-bar");
  const viewAccountLabel = document.getElementById("view-account-label");
  const viewSignoutBtn = document.getElementById("view-signout-btn");
  const viewSigninForm = document.getElementById("view-signin-form");
  const viewEmailInput = document.getElementById("view-email-input");
  const viewPasswordInput = document.getElementById("view-password-input");
  const viewTogglePasswordBtn = document.getElementById("view-toggle-password-btn");
  const viewSigninBtn = document.getElementById("view-signin-btn");

  // Shared application state
  const blockedByFraming = isFramedWindow(window);
  let session = { access_token: "", refresh_token: "", user_id: "", email: "" };
  let inflightRefresh = null;
  let urlContext = { sessionId: null, shotIds: [] };
  let localObjectUrl = "";
  let strokes = [];
  let classifiedCameras = { dl: null, frontFo: null, rearFoDuplicates: [], allStreams: [], primaryFps: 60 };
  let activeCamera = { role: "DL", label: "Local Video", cameraName: "Local", fps: 60, uri: "" };

  let rollDeg = 0;
  let vpState = { status: "uncalibrated", vp: null, confidence: 0 };
  let lastFingerprint = "";
  let lastHorizonYNorm = 0.5;
  let showGrid = true;
  let showVp = true;
  let poseEnabled = false;
  let poseLandmarker = null;
  let poseDelegateLabel = "Off";
  let lastPoseLandmarks = null;
  let lastPoseVideoTime = -1;

  let clickMode = null; // null | "roll" | "vp"
  let clickPoints = [];

  let tempoMarks = { p1: null, p4: null, p7: null, result: null };
  let beforeFrame = null; // { imageSource, label }
  let afterFrame = null; // { imageSource, label }
  let rafId = 0;

  function setBanner(message, stateKind = "info") {
    if (!statusBanner) return;
    if (!message) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
      statusBanner.removeAttribute("data-state");
      return;
    }
    statusBanner.hidden = false;
    statusBanner.textContent = message;
    statusBanner.setAttribute("data-state", stateKind);
  }

  function loadSession() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || "null");
      if (saved && typeof saved.access_token === "string" && saved.access_token) {
        session = {
          access_token: saved.access_token,
          refresh_token: typeof saved.refresh_token === "string" ? saved.refresh_token : "",
          user_id: typeof saved.user_id === "string" ? saved.user_id : "",
          email: typeof saved.email === "string" ? saved.email : "",
        };
      }
    } catch {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
    syncAuthUi();
  }

  function saveSession() {
    if (session.access_token) {
      sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    } else {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
    syncAuthUi();
  }

  function syncAuthUi() {
    const signedIn = Boolean(session.access_token);
    if (signedInBar) signedInBar.hidden = !signedIn;
    if (viewSigninForm) viewSigninForm.hidden = signedIn;
    if (viewAccountLabel) viewAccountLabel.textContent = session.email || "Signed in";
    if (authSummary) {
      authSummary.textContent = signedIn
        ? `Signed in (${session.email || "verified session"}) — Cloud Storage & bay calibration enabled`
        : "Sign in to Supabase for private Storage upload & bay profiles";
    }
  }

  function updateMetricDisplay() {
    if (metricRoll) metricRoll.textContent = `${rollDeg.toFixed(2)}°`;
    if (metricVp) {
      if (vpState.status === "detected" && vpState.vp) {
        metricVp.textContent = `(${Math.round(vpState.vp.x)}, ${Math.round(vpState.vp.y)})`;
      } else if (vpState.status === "manual" && vpState.vp) {
        metricVp.textContent = `Manual (${Math.round(vpState.vp.x)}, ${Math.round(vpState.vp.y)})`;
      } else if (vpState.status === "abstained") {
        metricVp.textContent = "VP Abstained — Use 2-Click Calibration";
      } else {
        metricVp.textContent = "Not calibrated";
      }
    }
    if (metricPose) metricPose.textContent = poseDelegateLabel;
    if (fpsBadge) fpsBadge.textContent = `${activeCamera.fps || 60} fps`;

    if (metricTempo) {
      if (tempoMarks.result) {
        metricTempo.textContent = `${tempoMarks.result.ratio}:1 (${tempoMarks.result.band})`;
      } else {
        const parts = [];
        if (tempoMarks.p1 !== null) parts.push(`P1 ${tempoMarks.p1.toFixed(2)}s`);
        if (tempoMarks.p4 !== null) parts.push(`P4 ${tempoMarks.p4.toFixed(2)}s`);
        if (tempoMarks.p7 !== null) parts.push(`P7 ${tempoMarks.p7.toFixed(2)}s`);
        metricTempo.textContent = parts.length > 0 ? parts.join(" · ") : "Set P1 / P4 / P7";
      }
    }
  }

  function populateTargetShotIds(ids) {
    if (!targetShotIdSelect) return;
    const opts = [
      (() => {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Ad-hoc snapshot (new UUID)";
        return opt;
      })(),
      ...ids.map((id, idx) => {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = `Shot #${idx + 1} (${id.slice(0, 8)}…)`;
        return opt;
      }),
    ];
    targetShotIdSelect.replaceChildren(...opts);
    if (ids.length > 0) targetShotIdSelect.value = ids[0];
  }

  async function tryRefreshSession() {
    if (!session.refresh_token) return false;
    if (inflightRefresh) return await inflightRefresh;
    inflightRefresh = (async () => {
      try {
        const res = await fetch(`${APP_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: {
            apikey: APP_CONFIG.SUPABASE_ANON_KEY,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ refresh_token: session.refresh_token }),
          credentials: "omit",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.access_token) return false;
        session = {
          access_token: data.access_token,
          refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : session.refresh_token,
          user_id: data.user?.id || session.user_id,
          email: data.user?.email || session.email,
        };
        saveSession();
        return true;
      } catch {
        return false;
      } finally {
        inflightRefresh = null;
      }
    })();
    return await inflightRefresh;
  }

  async function supabaseRequest(pathAndQuery, options = {}, isRetry = false) {
    if (!APP_CONFIG.SUPABASE_URL || !APP_CONFIG.SUPABASE_ANON_KEY) {
      throw new Error("Supabase public configuration is not set.");
    }
    if (!session.access_token) {
      throw new Error("Sign in first to access your private Supabase coaching folder.");
    }
    const headers = new Headers(options.headers || {});
    headers.set("apikey", APP_CONFIG.SUPABASE_ANON_KEY);
    headers.set("authorization", `Bearer ${session.access_token}`);
    const res = await fetch(`${APP_CONFIG.SUPABASE_URL}${pathAndQuery}`, {
      ...options,
      headers,
      credentials: "omit",
    });
    if (res.status === 401 && !isRetry && (await tryRefreshSession())) {
      return await supabaseRequest(pathAndQuery, options, true);
    }
    return res;
  }

  // =========================================================================
  // MediaPipe GPU PoseLandmarker Lazy Loader (Desktop Full / Mobile Lite + CPU Fallback)
  // =========================================================================

  async function ensurePoseLandmarker() {
    if (poseLandmarker) return poseLandmarker;
    poseDelegateLabel = "Loading…";
    updateMetricDisplay();

    const vision = await import(MEDIAPIPE_ESM_URL);
    const filesetResolver = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT);
    const isMobile = isMobilePoseProfile();
    const modelUrl = isMobile ? MEDIAPIPE_MODEL_LITE : MEDIAPIPE_MODEL_FULL;
    const variantLabel = isMobile ? "Lite" : "Full";

    try {
      poseLandmarker = await vision.PoseLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate: "GPU",
        },
        runningMode: "IMAGE",
        numPoses: 1,
      });
      poseDelegateLabel = `GPU (${variantLabel})`;
    } catch {
      poseLandmarker = await vision.PoseLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        numPoses: 1,
      });
      poseDelegateLabel = `CPU Fallback (${variantLabel})`;
    }
    updateMetricDisplay();
    return poseLandmarker;
  }

  // =========================================================================
  // Canvas Rendering Pipeline (Auto-Leveled Cover Rotation + Overlays)
  // =========================================================================

  function renderFrame() {
    if (!canvasEl || !ctx) return;
    const w = canvasEl.width;
    const h = canvasEl.height;

    ctx.save();
    ctx.fillStyle = "#0b110e";
    ctx.fillRect(0, 0, w, h);

    if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      const rollRad = (-rollDeg * Math.PI) / 180;
      const coverScale =
        Math.abs(Math.cos(rollRad)) + Math.abs(Math.sin(rollRad)) * Math.max(w / h, h / w);
      const fitScale = Math.min(w / vw, h / vh) * coverScale;
      const drawW = vw * fitScale;
      const drawH = vh * fitScale;

      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.rotate(rollRad);
      ctx.drawImage(videoEl, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      // Optional MediaPipe GPU pose detection (throttled to current video frame)
      if (poseEnabled && poseLandmarker && Math.abs(videoEl.currentTime - lastPoseVideoTime) > 0.002) {
        try {
          const result = poseLandmarker.detect(canvasEl);
          lastPoseLandmarks = result?.landmarks?.[0] || null;
          lastPoseVideoTime = videoEl.currentTime;
        } catch {
          lastPoseLandmarks = null;
        }
      }
    } else {
      ctx.fillStyle = "#b3c2b8";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Load a TrackMan link or local MP4 video to begin", w / 2, h / 2);
    }

    // Horizon Level Grid overlay
    if (showGrid) {
      ctx.save();
      ctx.strokeStyle = "rgba(46, 160, 102, 0.55)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([8, 6]);
      for (const frac of [0.25, 0.5, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(0, h * frac);
        ctx.lineTo(w, h * frac);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(w * 0.5, 0);
      ctx.lineTo(w * 0.5, h);
      ctx.stroke();
      ctx.restore();
    }

    // DL Vanishing Point & Target Line overlay (or honest abstention callout)
    if (showVp) {
      ctx.save();
      if ((vpState.status === "detected" || vpState.status === "manual") && vpState.vp) {
        const vx = vpState.vp.x;
        const vy = vpState.vp.y;
        ctx.strokeStyle = "#ffd166";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(vx, vy);
        ctx.lineTo(w * 0.2, h);
        ctx.moveTo(vx, vy);
        ctx.lineTo(w * 0.5, h);
        ctx.moveTo(vx, vy);
        ctx.lineTo(w * 0.8, h);
        ctx.stroke();

        ctx.fillStyle = "#ffd166";
        ctx.beginPath();
        ctx.arc(vx, vy, 7, 0, Math.PI * 2);
        ctx.fill();
      } else if (vpState.status === "abstained") {
        ctx.fillStyle = "rgba(44, 34, 16, 0.88)";
        ctx.fillRect(16, 16, 430, 42);
        ctx.strokeStyle = "#f2b866";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(16, 16, 430, 42);
        ctx.fillStyle = "#f2b866";
        ctx.font = "600 16px system-ui, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText("VP Abstained — Use 2-Click Calibration", 28, 42);
      }
      ctx.restore();
    }

    // MediaPipe Pose Skeleton overlay
    if (poseEnabled && Array.isArray(lastPoseLandmarks) && lastPoseLandmarks.length >= 29) {
      ctx.save();
      ctx.strokeStyle = "#6cb6ff";
      ctx.lineWidth = 3;
      for (const [a, b] of POSE_CONNECTIONS) {
        const pa = lastPoseLandmarks[a];
        const pb = lastPoseLandmarks[b];
        if (!pa || !pb) continue;
        ctx.beginPath();
        ctx.moveTo(pa.x * w, pa.y * h);
        ctx.lineTo(pb.x * w, pb.y * h);
        ctx.stroke();
      }
      ctx.fillStyle = "#ffffff";
      for (const idx of [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) {
        const pt = lastPoseLandmarks[idx];
        if (!pt) continue;
        ctx.beginPath();
        ctx.arc(pt.x * w, pt.y * h, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Active 2-click calibration markers
    if (clickMode && clickPoints.length > 0) {
      ctx.save();
      ctx.fillStyle = "#ff7b72";
      ctx.strokeStyle = "#ff7b72";
      ctx.lineWidth = 2;
      for (const pt of clickPoints) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.restore();
  }

  function updateScrubberReadout() {
    if (!videoEl) return;
    const duration = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;
    const current = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
    const fps = activeCamera.fps || 60;
    const frameNum = Math.round(current * fps);
    if (timelineScrubber && duration > 0) {
      timelineScrubber.value = String(Math.round((current / duration) * 1000));
    }
    if (timeReadout) {
      timeReadout.textContent = `${current.toFixed(3)}s / Frame ${frameNum}`;
    }
  }

  function startRenderLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    const tick = () => {
      updateScrubberReadout();
      renderFrame();
      if (videoEl && !videoEl.paused && !videoEl.ended) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };
    rafId = requestAnimationFrame(tick);
  }

  // =========================================================================
  // Bay Camera Profile Persistence & Camera Bump Verification
  // =========================================================================

  function normalizedCameraRole() {
    return activeCamera.role === "DL" ? "DL" : "FO";
  }

  async function ensureUserIdLoaded() {
    if (!session.access_token) return "";
    if (session.user_id) return session.user_id;
    const res = await supabaseRequest("/auth/v1/user", { method: "GET" });
    if (res.ok) {
      const data = await res.json();
      if (data?.id) {
        session.user_id = data.id;
        session.email = data.email || session.email;
        saveSession();
      }
    }
    return session.user_id;
  }

  async function hydrateShotsForSignedInUser() {
    if (!session.access_token || urlContext.shotIds.length > 0) return;
    const qs = new URLSearchParams({
      select: "id,club_name,carry_yds,created_at",
      order: "created_at.desc",
      limit: "20",
    });
    if (urlContext.sessionId) {
      qs.set("session_id", `eq.${urlContext.sessionId}`);
    }
    const res = await supabaseRequest(`/rest/v1/shots?${qs.toString()}`, { method: "GET" }).catch(() => null);
    if (!res || !res.ok) return;
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0 || !targetShotIdSelect) return;

    const opts = [
      (() => {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Ad-hoc snapshot (new UUID)";
        return opt;
      })(),
      ...rows.map((row) => {
        const opt = document.createElement("option");
        opt.value = row.id;
        const carryStr = row.carry_yds != null ? ` · ${row.carry_yds} yds` : "";
        opt.textContent = `${row.club_name || "Shot"}${carryStr} (${String(row.id).slice(0, 8)}…)`;
        return opt;
      }),
    ];
    targetShotIdSelect.replaceChildren(...opts);
  }

  async function saveBayCameraProfile(manualOverride = false) {
    if (blockedByFraming || isFramedWindow(window)) return;
    if (!session.access_token) return;
    const userId = await ensureUserIdLoaded();
    if (!userId) return;
    const facilityKey = (facilityKeyInput?.value.trim() || "default_facility").slice(0, 64);
    const bayKey = (bayKeyInput?.value.trim() || "bay_1").slice(0, 64);
    const role = normalizedCameraRole();
    const nowIso = new Date().toISOString();

    const payload = {
      user_id: userId,
      facility_key: facilityKey,
      bay_key: bayKey,
      camera_role: role,
      roll_deg: rollDeg,
      vp_xy_json: vpState.vp
        ? { x: vpState.vp.x, y: vpState.vp.y, status: vpState.status, horizonYNorm: lastHorizonYNorm }
        : { status: vpState.status, horizonYNorm: lastHorizonYNorm },
      bg_structural_fingerprint: lastFingerprint,
      manual_override_at: manualOverride ? nowIso : null,
      updated_at: nowIso,
    };

    const res = await supabaseRequest(
      "/rest/v1/bay_camera_profiles?on_conflict=user_id,facility_key,bay_key,camera_role",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Prefer: "resolution=merge-duplicates,return=representation",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Could not persist bay camera profile (${res.status}): ${txt}`);
    }
  }

  async function fetchStoredBayCameraProfile() {
    if (!session.access_token) return null;
    const facilityKey = (facilityKeyInput?.value.trim() || "default_facility").slice(0, 64);
    const bayKey = (bayKeyInput?.value.trim() || "bay_1").slice(0, 64);
    const role = normalizedCameraRole();
    const qs = new URLSearchParams({
      select: "*",
      facility_key: `eq.${facilityKey}`,
      bay_key: `eq.${bayKey}`,
      camera_role: `eq.${role}`,
      limit: "1",
    });
    const res = await supabaseRequest(`/rest/v1/bay_camera_profiles?${qs.toString()}`, { method: "GET" });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  async function runAutoCalibration() {
    if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth === 0) {
      setBanner("Load a video frame before running auto-calibration.", "warn");
      return;
    }

    const sampleW = 320;
    const sampleH = Math.max(120, Math.round((videoEl.videoHeight / videoEl.videoWidth) * sampleW));
    const offscreen = document.createElement("canvas");
    offscreen.width = sampleW;
    offscreen.height = sampleH;
    const offCtx = offscreen.getContext("2d", { willReadFrequently: true });
    if (!offCtx) return;

    const wasPaused = videoEl.paused;
    const originalTime = videoEl.currentTime;
    videoEl.pause();

    const frames = [];
    const duration = Number.isFinite(videoEl.duration) && videoEl.duration > 0.4 ? videoEl.duration : 0;
    const sampleCount = duration > 0 ? 5 : 1;

    try {
      for (let i = 0; i < sampleCount; i += 1) {
        if (duration > 0) {
          const targetT = Math.min(duration - 0.05, (duration * (i + 0.5)) / sampleCount);
          await seekVideoTo(targetT);
        }
        offCtx.drawImage(videoEl, 0, 0, sampleW, sampleH);
        frames.push(offCtx.getImageData(0, 0, sampleW, sampleH).data);
      }
      if (duration > 0) {
        await seekVideoTo(originalTime);
      }
    } catch {
      setBanner(
        "Cross-origin canvas read blocked on this stream. Use a local MP4 or 2-Click Calibration.",
        "warn",
      );
      return;
    }

    const medianGray = computeStaticMedianFrame(frames, sampleW, sampleH);
    const rollRes = detectStructuralRollDeg(medianGray, sampleW, sampleH);
    const fpRes = computeBackgroundFingerprint(medianGray, sampleW, sampleH);
    lastFingerprint = fpRes.fingerprint;
    lastHorizonYNorm = fpRes.horizonYNorm;

    rollDeg = rollRes.confidence >= 0.35 ? rollRes.rollDeg : 0;

    if (normalizedCameraRole() === "DL") {
      const vpRes = detectMatEdgeVanishingPoint(medianGray, sampleW, sampleH);
      if (vpRes.status === "detected" && vpRes.vp) {
        const projectedVp = projectRawPointToLeveledCanvas(
          vpRes.vp,
          { width: sampleW, height: sampleH },
          { width: canvasEl?.width || 1280, height: canvasEl?.height || 720 },
          rollDeg,
        );
        vpState = {
          status: "detected",
          vp: projectedVp,
          confidence: vpRes.confidence,
        };
      } else {
        vpState = { status: "abstained", vp: null, confidence: vpRes.confidence };
      }
    } else {
      vpState = { status: "uncalibrated", vp: null, confidence: 0 };
    }

    // Check against stored bay_camera_profiles for automatic camera-bump alert
    let bumpNote = "";
    if (session.access_token) {
      const stored = await fetchStoredBayCameraProfile().catch(() => null);
      if (stored) {
        const bump = evaluateCameraBump(stored, {
          rollDeg,
          vp: vpState.vp,
          horizonYNorm: lastHorizonYNorm,
          fingerprint: lastFingerprint,
          frameHeight: canvasEl?.height || 720,
        });
        if (bump.bumped) {
          bumpNote = ` Camera bump detected (${bump.reasons.join("; ")}) — profile refreshed.`;
        }
      }
      await saveBayCameraProfile(false).catch(() => {});
    }

    updateMetricDisplay();
    renderFrame();
    setBanner(
      `Calibration complete: roll ${rollDeg.toFixed(2)}° (conf ${rollRes.confidence}). ${
        vpState.status === "abstained" ? "VP abstained honestly — use 2-Click DL Target VP if desired." : ""
      }${bumpNote}`,
      bumpNote ? "warn" : "info",
    );
    if (!wasPaused) {
      videoEl.play().catch(() => {});
      startRenderLoop();
    }
  }

  function seekVideoTo(seconds) {
    return new Promise((resolve) => {
      if (!videoEl) {
        resolve();
        return;
      }
      const clamped = Math.max(
        0,
        Math.min(Number.isFinite(videoEl.duration) ? videoEl.duration : seconds, seconds),
      );
      if (Math.abs(videoEl.currentTime - clamped) < 0.001) {
        resolve();
        return;
      }
      const onSeeked = () => {
        videoEl.removeEventListener("seeked", onSeeked);
        resolve();
      };
      videoEl.addEventListener("seeked", onSeeked, { once: true });
      videoEl.currentTime = clamped;
    });
  }

  // =========================================================================
  // TrackMan Live CORS Loader & Camera Selector
  // =========================================================================

  function renderCameraSelector() {
    if (!cameraButtons) return;
    const includeRear = Boolean(showRearFoCb?.checked);
    const visibleStreams = [
      classifiedCameras.dl,
      classifiedCameras.frontFo,
      ...(includeRear ? classifiedCameras.rearFoDuplicates : []),
      ...classifiedCameras.otherStreams,
    ].filter(Boolean);

    if (visibleStreams.length === 0) {
      cameraButtons.replaceChildren();
      return;
    }

    cameraButtons.replaceChildren(
      ...visibleStreams.map((stream) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-secondary btn-compact";
        btn.textContent = `${stream.label} (${stream.cameraName})`;
        btn.setAttribute("aria-pressed", activeCamera.uri === stream.uri ? "true" : "false");
        btn.addEventListener("click", () => selectVideoStream(stream));
        return btn;
      }),
    );
  }

  function selectVideoStream(stream) {
    if (!stream || !stream.uri || !videoEl) return;
    activeCamera = stream;
    lastPoseVideoTime = -1;
    lastPoseLandmarks = null;
    videoEl.src = stream.uri;
    videoEl.load();
    renderCameraSelector();
    updateMetricDisplay();
  }

  function selectStrokeByIndex(index) {
    const stroke = strokes[index];
    if (!stroke) return;
    classifiedCameras = classifyFrontVsRearFO(stroke.Videos || []);
    const firstStream = classifiedCameras.dl || classifiedCameras.frontFo || classifiedCameras.allStreams[0];
    if (firstStream) {
      selectVideoStream(firstStream);
      setBanner(
        `Loaded ${stroke.clubName} stroke (${classifiedCameras.allStreams.length} camera stream(s)).`,
        "info",
      );
    } else {
      setBanner(
        "This TrackMan stroke has no video streams attached (or SAS link expired). Use local MP4 fallback.",
        "warn",
      );
      renderCameraSelector();
    }
  }

  async function fetchTrackManReport(sourceKind, sourceId) {
    const endpoint =
      sourceKind === "activity"
        ? `${TRACKMAN_API_BASE}/getactivityreport`
        : `${TRACKMAN_API_BASE}/getreport`;
    const body = sourceKind === "activity" ? { ActivityId: sourceId } : { ReportId: sourceId };
    setBanner(`Fetching TrackMan ${sourceKind} ${sourceId}…`, "info");

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
    });
    if (!res.ok) {
      throw new Error(`TrackMan API returned HTTP ${res.status}. If expired, use Local MP4 fallback.`);
    }
    const report = await res.json();
    const rootReport =
      report?.Report && typeof report.Report === "object" && !Array.isArray(report.Report)
        ? report.Report
        : report;

    // Prefill bay calibration keys from report Device/Client/Environment metadata when empty
    const device =
      (report?.Device && typeof report.Device === "object" ? report.Device : null) ||
      (rootReport?.Device && typeof rootReport.Device === "object" ? rootReport.Device : {}) ||
      {};
    const client =
      (report?.Client && typeof report.Client === "object" ? report.Client : null) ||
      (rootReport?.Client && typeof rootReport.Client === "object" ? rootReport.Client : {}) ||
      {};
    const env =
      (report?.Environment && typeof report.Environment === "object" ? report.Environment : null) ||
      (rootReport?.Environment && typeof rootReport.Environment === "object" ? rootReport.Environment : {}) ||
      {};
    const detectedFacility =
      device.FacilityName ??
      device.FacilityId ??
      env.FacilityName ??
      env.FacilityId ??
      env.Location ??
      report?.Location ??
      rootReport?.Location ??
      "";
    const detectedBay =
      device.BayName ??
      device.BayId ??
      device.Id ??
      client.DeviceId ??
      "";
    if (facilityKeyInput && !facilityKeyInput.value.trim() && typeof detectedFacility === "string" && detectedFacility.trim()) {
      facilityKeyInput.value = detectedFacility.trim().slice(0, 64);
    }
    if (bayKeyInput && !bayKeyInput.value.trim() && typeof detectedBay === "string" && detectedBay.trim()) {
      bayKeyInput.value = detectedBay.trim().slice(0, 64);
    }

    const groups = Array.isArray(report?.StrokeGroups)
      ? report.StrokeGroups
      : Array.isArray(rootReport?.StrokeGroups)
        ? rootReport.StrokeGroups
        : [];
    const parsedStrokes = [];
    for (const grp of groups) {
      const clubName = String(grp.Club || "Unknown");
      const grpStrokes = Array.isArray(grp.Strokes) ? grp.Strokes : [];
      for (const st of grpStrokes) {
        parsedStrokes.push({
          id: st.Id || "",
          clubName: String(st.Club || clubName),
          time: st.Time || "",
          carryM: st.Measurement?.Carry ?? null,
          Videos: Array.isArray(st.Videos) ? st.Videos : [],
        });
      }
    }

    strokes = parsedStrokes;
    if (strokes.length === 0) {
      setBanner("TrackMan report loaded, but contained zero strokes.", "warn");
      return;
    }

    if (sessionPickerRow) sessionPickerRow.hidden = false;
    if (shotSelect) {
      shotSelect.replaceChildren(
        ...strokes.map((st, idx) => {
          const opt = document.createElement("option");
          opt.value = String(idx);
          const carryTxt =
            typeof st.carryM === "number" && st.carryM > 0
              ? ` · ${Math.round(st.carryM * 1.09361)} yds`
              : "";
          const vidCount = st.Videos.length;
          opt.textContent = `#${idx + 1} ${st.clubName}${carryTxt} (${vidCount} video${vidCount === 1 ? "" : "s"})`;
          return opt;
        }),
      );
    }

    const firstWithVideo = strokes.findIndex((s) => s.Videos.length > 0);
    const initialIdx = firstWithVideo >= 0 ? firstWithVideo : 0;
    if (shotSelect) shotSelect.value = String(initialIdx);
    selectStrokeByIndex(initialIdx);
  }

  // =========================================================================
  // Before-vs-After Composite & 1-Tap EXIF-Free JPEG q=0.90 Export / Upload
  // =========================================================================

  function captureSnapshotOffscreen(label) {
    if (!canvasEl) return null;
    const copy = document.createElement("canvas");
    copy.width = canvasEl.width;
    copy.height = canvasEl.height;
    const copyCtx = copy.getContext("2d");
    copyCtx?.drawImage(canvasEl, 0, 0);
    return { imageSource: copy, label };
  }

  function updateCompareButtons() {
    if (renderCompareBtn) {
      renderCompareBtn.disabled = !(beforeFrame && afterFrame);
    }
  }

  function renderBeforeAfterComposite() {
    if (!beforeFrame || !afterFrame || !compareCanvas || !compareStage) return;
    const layout = buildComparisonLayout(
      beforeFrame.imageSource.width || 1280,
      beforeFrame.imageSource.height || 720,
    );
    compareCanvas.width = layout.canvasWidth;
    compareCanvas.height = layout.canvasHeight;
    const cctx = compareCanvas.getContext("2d");
    if (!cctx) return;

    cctx.fillStyle = "#0f1612";
    cctx.fillRect(0, 0, layout.canvasWidth, layout.canvasHeight);

    cctx.fillStyle = "#eef4ef";
    cctx.font = "700 22px system-ui, sans-serif";
    cctx.textAlign = "left";
    cctx.fillText(`BEFORE: ${beforeFrame.label}`, layout.beforeRect.x, 38);
    cctx.fillText(`AFTER: ${afterFrame.label}`, layout.afterRect.x, 38);

    cctx.drawImage(
      beforeFrame.imageSource,
      layout.beforeDrawRect.x,
      layout.beforeDrawRect.y,
      layout.beforeDrawRect.width,
      layout.beforeDrawRect.height,
    );
    cctx.drawImage(
      afterFrame.imageSource,
      layout.afterDrawRect.x,
      layout.afterDrawRect.y,
      layout.afterDrawRect.width,
      layout.afterDrawRect.height,
    );

    cctx.fillStyle = "#b3c2b8";
    cctx.font = "500 15px system-ui, sans-serif";
    const footerText = `Holistic Golf Coach · Roll ${rollDeg.toFixed(2)}°${
      tempoMarks.result ? ` · Tempo ${tempoMarks.result.ratio}:1` : ""
    }`;
    cctx.fillText(footerText, layout.padding, layout.canvasHeight - 16);

    compareStage.hidden = false;
    if (exportSourceSelect) exportSourceSelect.value = "compare";
    setBanner("Rendered 1600×720 Before-vs-After composite.", "info");
  }

  function canvasToJpegBlob(targetCanvas) {
    return new Promise((resolve, reject) => {
      targetCanvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error("Canvas JPEG export failed."));
        },
        "image/jpeg",
        0.9,
      );
    });
  }

  function getActiveExportCanvas() {
    if (exportSourceSelect?.value === "compare" && compareCanvas && !compareStage?.hidden) {
      return compareCanvas;
    }
    return canvasEl;
  }

  async function handleUploadSnapshot() {
    if (blockedByFraming || isFramedWindow(window)) {
      setBanner(
        "Security block: cloud uploads are disabled inside an embedded frame. Open this page in a top-level tab.",
        "error",
      );
      return;
    }
    if (!session.access_token) {
      setBanner("Sign in below to upload snapshots to your private Supabase Storage folder.", "warn");
      return;
    }
    const userId = await ensureUserIdLoaded();
    if (!userId) {
      setBanner("Could not verify your Supabase user ID. Please sign in again.", "error");
      return;
    }
    const targetCanvas = getActiveExportCanvas();
    if (!targetCanvas) return;

    if (uploadSnapshotBtn) uploadSnapshotBtn.disabled = true;
    try {
      const blob = await canvasToJpegBlob(targetCanvas);
      const selectedShotId = targetShotIdSelect?.value || "";
      const sessionSegment = urlContext.sessionId || "adhoc";
      const fileId = selectedShotId || crypto.randomUUID();
      const rawStoragePath = `${userId}/sessions/${sessionSegment}/${fileId}.jpg`;
      const { cleanPath, encodedPath } = sanitizeStorageObjectPath(rawStoragePath, userId);

      const uploadRes = await supabaseRequest(`/storage/v1/object/swing-visuals/${encodedPath}`, {
        method: "POST",
        headers: {
          "content-type": "image/jpeg",
          "x-upsert": "true",
        },
        body: blob,
      });
      if (!uploadRes.ok) {
        const txt = await uploadRes.text();
        throw new Error(`Storage upload failed (${uploadRes.status}): ${txt}`);
      }

      if (selectedShotId) {
        // Fetch existing pose_and_visual_json first so ingested TrackMan camera metadata is preserved
        let existingPose = {};
        const getRes = await supabaseRequest(
          `/rest/v1/shots?select=pose_and_visual_json&id=eq.${encodeURIComponent(selectedShotId)}&limit=1`,
          { method: "GET" },
        );
        if (!getRes.ok) {
          throw new Error(
            `Uploaded JPEG to ${cleanPath}, but could not load existing shot metadata (${getRes.status}) before merge.`,
          );
        }
        const rows = await getRes.json().catch(() => []);
        const currentVal = Array.isArray(rows) ? rows[0]?.pose_and_visual_json : null;
        if (currentVal && typeof currentVal === "object" && !Array.isArray(currentVal)) {
          existingPose = currentVal;
        }

        const visualMeta = {
          storage_path: cleanPath,
          roll_deg: rollDeg,
          vp: vpState.vp,
          vp_status: vpState.status,
          tempo_3_to_1: tempoMarks.result?.ratio ?? null,
          camera_role: normalizedCameraRole(),
          calibrated_at: new Date().toISOString(),
        };
        const mergedPoseAndVisual = {
          ...existingPose,
          ...visualMeta,
        };
        const patchRes = await supabaseRequest(`/rest/v1/shots?id=eq.${encodeURIComponent(selectedShotId)}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            Prefer: "return=representation",
          },
          body: JSON.stringify({
            pose_and_visual_json: mergedPoseAndVisual,
            ...(tempoMarks.result ? { tempo_3_to_1: tempoMarks.result.ratio } : {}),
          }),
        });
        if (!patchRes.ok) {
          throw new Error(`Uploaded JPEG to ${cleanPath}, but shot metadata PATCH failed (${patchRes.status}).`);
        }
      }

      if (savedBeforePathInput) savedBeforePathInput.value = cleanPath;
      setBanner(
        `Saved EXIF-free JPEG (${Math.round(blob.size / 1024)} KB) to private swing-visuals/${cleanPath}`,
        "info",
      );
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    } finally {
      if (uploadSnapshotBtn) uploadSnapshotBtn.disabled = false;
    }
  }

  // =========================================================================
  // Event Wiring
  // =========================================================================

  trackmanForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const parsed = parseTrackManPasteInput(trackmanInput?.value || "");
      await fetchTrackManReport(parsed.sourceKind, parsed.sourceId);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  localVideoInput?.addEventListener("change", () => {
    const file = localVideoInput.files?.[0];
    if (!file || !videoEl) return;
    if (localObjectUrl) URL.revokeObjectURL(localObjectUrl);
    localObjectUrl = URL.createObjectURL(file);
    activeCamera = {
      role: "DL",
      label: "Local Video",
      cameraName: file.name,
      fps: 60,
      uri: localObjectUrl,
    };
    videoEl.src = localObjectUrl;
    videoEl.load();
    updateMetricDisplay();
    setBanner(`Loaded local video "${file.name}".`, "info");
  });

  shotSelect?.addEventListener("change", () => {
    selectStrokeByIndex(Number.parseInt(shotSelect.value, 10) || 0);
  });

  showRearFoCb?.addEventListener("change", () => renderCameraSelector());

  videoEl?.addEventListener("loadeddata", () => {
    updateScrubberReadout();
    renderFrame();
  });

  videoEl?.addEventListener("seeked", () => {
    updateScrubberReadout();
    renderFrame();
  });

  videoEl?.addEventListener("ended", () => {
    if (playPauseBtn) playPauseBtn.textContent = "Play";
    updateScrubberReadout();
    renderFrame();
  });

  playPauseBtn?.addEventListener("click", () => {
    if (!videoEl || !videoEl.src) return;
    if (videoEl.paused) {
      videoEl.play().catch(() => {});
      playPauseBtn.textContent = "Pause";
      startRenderLoop();
    } else {
      videoEl.pause();
      playPauseBtn.textContent = "Play";
      renderFrame();
    }
  });

  stepBackBtn?.addEventListener("click", () => {
    if (!videoEl || !videoEl.src) return;
    videoEl.pause();
    if (playPauseBtn) playPauseBtn.textContent = "Play";
    const step = 1 / (activeCamera.fps || 60);
    videoEl.currentTime = Math.max(0, videoEl.currentTime - step);
  });

  stepFwdBtn?.addEventListener("click", () => {
    if (!videoEl || !videoEl.src) return;
    videoEl.pause();
    if (playPauseBtn) playPauseBtn.textContent = "Play";
    const step = 1 / (activeCamera.fps || 60);
    const maxT = Number.isFinite(videoEl.duration) ? videoEl.duration : videoEl.currentTime + step;
    videoEl.currentTime = Math.min(maxT, videoEl.currentTime + step);
  });

  for (const btn of speedButtons) {
    btn.addEventListener("click", () => {
      const rate = Number(btn.getAttribute("data-speed")) || 1;
      if (videoEl) videoEl.playbackRate = rate;
      for (const other of speedButtons) {
        other.setAttribute("aria-pressed", other === btn ? "true" : "false");
      }
    });
  }

  timelineScrubber?.addEventListener("input", () => {
    if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    videoEl.pause();
    if (playPauseBtn) playPauseBtn.textContent = "Play";
    videoEl.currentTime = (Number(timelineScrubber.value) / 1000) * videoEl.duration;
  });

  function recomputeTempo() {
    if (tempoMarks.p1 !== null && tempoMarks.p4 !== null && tempoMarks.p7 !== null) {
      try {
        tempoMarks.result = computeTempo3To1(tempoMarks.p1, tempoMarks.p4, tempoMarks.p7);
      } catch (err) {
        tempoMarks.result = null;
        setBanner(err instanceof Error ? err.message : String(err), "warn");
      }
    } else {
      tempoMarks.result = null;
    }
    updateMetricDisplay();
  }

  setP1Btn?.addEventListener("click", () => {
    if (!videoEl) return;
    tempoMarks.p1 = videoEl.currentTime;
    recomputeTempo();
  });

  setP4Btn?.addEventListener("click", () => {
    if (!videoEl) return;
    tempoMarks.p4 = videoEl.currentTime;
    recomputeTempo();
  });

  setP7Btn?.addEventListener("click", () => {
    if (!videoEl) return;
    tempoMarks.p7 = videoEl.currentTime;
    recomputeTempo();
  });

  clearTempoBtn?.addEventListener("click", () => {
    tempoMarks = { p1: null, p4: null, p7: null, result: null };
    updateMetricDisplay();
  });

  autoCalibrateBtn?.addEventListener("click", () => runAutoCalibration());

  toggleGridBtn?.addEventListener("click", () => {
    showGrid = !showGrid;
    toggleGridBtn.setAttribute("aria-pressed", showGrid ? "true" : "false");
    renderFrame();
  });

  toggleVpBtn?.addEventListener("click", () => {
    showVp = !showVp;
    toggleVpBtn.setAttribute("aria-pressed", showVp ? "true" : "false");
    renderFrame();
  });

  togglePoseBtn?.addEventListener("click", async () => {
    poseEnabled = !poseEnabled;
    togglePoseBtn.setAttribute("aria-pressed", poseEnabled ? "true" : "false");
    if (poseEnabled) {
      try {
        await ensurePoseLandmarker();
        lastPoseVideoTime = -1;
      } catch (err) {
        poseEnabled = false;
        poseDelegateLabel = "Unavailable";
        togglePoseBtn.setAttribute("aria-pressed", "false");
        updateMetricDisplay();
        setBanner(
          `MediaPipe Pose failed to initialize: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return;
      }
    } else {
      poseDelegateLabel = "Off";
      lastPoseLandmarks = null;
      updateMetricDisplay();
    }
    renderFrame();
  });

  function setClickMode(nextMode) {
    clickMode = clickMode === nextMode ? null : nextMode;
    clickPoints = [];
    calibrateRollBtn?.setAttribute("aria-pressed", clickMode === "roll" ? "true" : "false");
    calibrateVpBtn?.setAttribute("aria-pressed", clickMode === "vp" ? "true" : "false");
    if (clickMode === "roll") {
      setBanner("2-Click Horizon Level: click two points along a level wall or mat edge.", "info");
    } else if (clickMode === "vp") {
      setBanner("2-Click DL Target VP: click the mat origin and your far target vanishing point.", "info");
    }
    renderFrame();
  }

  calibrateRollBtn?.addEventListener("click", () => setClickMode("roll"));
  calibrateVpBtn?.addEventListener("click", () => setClickMode("vp"));

  resetCalibrationBtn?.addEventListener("click", () => {
    rollDeg = 0;
    vpState = { status: "uncalibrated", vp: null, confidence: 0 };
    setClickMode(null);
    updateMetricDisplay();
    renderFrame();
    setBanner("Calibration reset to 0.00°.", "info");
  });

  canvasEl?.addEventListener("click", async (event) => {
    if (!clickMode) return;
    const rect = canvasEl.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * canvasEl.width;
    const y = ((event.clientY - rect.top) / rect.height) * canvasEl.height;
    clickPoints.push({ x, y });

    if (clickPoints.length < 2) {
      renderFrame();
      return;
    }

    const [p1, p2] = clickPoints;
    const modeCompleted = clickMode;
    setClickMode(null);

    try {
      if (modeCompleted === "roll") {
        const delta = computeRollFromTwoClicks(p1, p2);
        rollDeg = Math.round((rollDeg + delta) * 100) / 100;
        setBanner(`2-Click Horizon Level set roll to ${rollDeg.toFixed(2)}°.`, "info");
      } else if (modeCompleted === "vp") {
        vpState = {
          status: "manual",
          vp: { x: Math.round(p2.x), y: Math.round(p2.y) },
          confidence: 1,
        };
        setBanner(`Manual DL Vanishing Point saved at (${Math.round(p2.x)}, ${Math.round(p2.y)}).`, "info");
      }
      updateMetricDisplay();
      renderFrame();
      if (session.access_token) {
        await saveBayCameraProfile(true);
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  captureBeforeBtn?.addEventListener("click", () => {
    beforeFrame = captureSnapshotOffscreen(`${activeCamera.role} @ ${(videoEl?.currentTime || 0).toFixed(2)}s`);
    updateCompareButtons();
    setBanner("Captured Before frame.", "info");
  });

  captureAfterBtn?.addEventListener("click", () => {
    afterFrame = captureSnapshotOffscreen(`${activeCamera.role} @ ${(videoEl?.currentTime || 0).toFixed(2)}s`);
    updateCompareButtons();
    setBanner("Captured After frame.", "info");
  });

  renderCompareBtn?.addEventListener("click", () => renderBeforeAfterComposite());

  clearCompareBtn?.addEventListener("click", () => {
    beforeFrame = null;
    afterFrame = null;
    if (compareStage) compareStage.hidden = true;
    if (exportSourceSelect) exportSourceSelect.value = "single";
    updateCompareButtons();
    setBanner("Cleared Before-vs-After comparison.", "info");
  });

  async function handleLoadSavedBefore() {
    if (blockedByFraming || isFramedWindow(window)) {
      setBanner(
        "Security block: private Storage reads are disabled inside an embedded frame. Open this page in a top-level tab.",
        "error",
      );
      return;
    }
    const rawPath = (savedBeforePathInput?.value || "").trim();
    if (!rawPath) {
      setBanner("Enter a saved private Storage object path first.", "warn");
      return;
    }
    try {
      const userId = await ensureUserIdLoaded();
      if (!userId) {
        setBanner("Sign in below to load snapshots from your private Supabase Storage folder.", "warn");
        return;
      }
      const { cleanPath, encodedPath } = sanitizeStorageObjectPath(rawPath, userId);
      const res = await supabaseRequest(`/storage/v1/object/swing-visuals/${encodedPath}`, {
        method: "GET",
      });
      if (!res.ok) {
        throw new Error(`Could not download saved snapshot (${res.status}).`);
      }
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);
      beforeFrame = { imageSource: bitmap, label: `Saved (${cleanPath.split("/").pop()})` };
      updateCompareButtons();
      setBanner("Loaded saved Before snapshot from private Supabase Storage.", "info");
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  }

  loadSavedBeforeBtn?.addEventListener("click", () => handleLoadSavedBefore());

  uploadSnapshotBtn?.addEventListener("click", () => handleUploadSnapshot());

  downloadJpegBtn?.addEventListener("click", async () => {
    const targetCanvas = getActiveExportCanvas();
    if (!targetCanvas) return;
    try {
      const blob = await canvasToJpegBlob(targetCanvas);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `golf-swing-snapshot-${Date.now()}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setBanner(`Downloaded EXIF-free JPEG (${Math.round(blob.size / 1024)} KB).`, "info");
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    }
  });

  viewTogglePasswordBtn?.addEventListener("click", () => {
    if (!viewPasswordInput) return;
    const showing = viewPasswordInput.type === "text";
    viewPasswordInput.type = showing ? "password" : "text";
    viewTogglePasswordBtn.setAttribute("aria-pressed", showing ? "false" : "true");
    viewTogglePasswordBtn.textContent = showing ? "Show" : "Hide";
  });

  viewSigninForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (blockedByFraming || isFramedWindow(window)) {
      setBanner(
        "Security block: Supabase sign-in is disabled inside an embedded frame. Open this page in a top-level browser tab.",
        "error",
      );
      return;
    }
    const email = viewEmailInput?.value.trim() || "";
    const password = viewPasswordInput?.value || "";
    if (!email || !password) {
      setBanner("Enter email and password to sign in.", "error");
      return;
    }
    if (viewSigninBtn) viewSigninBtn.disabled = true;
    try {
      const res = await fetch(`${APP_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: {
          apikey: APP_CONFIG.SUPABASE_ANON_KEY,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ email, password }),
        credentials: "omit",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        setBanner(data.error_description || data.msg || "Sign in failed.", "error");
        return;
      }
      if (viewPasswordInput) viewPasswordInput.value = "";
      session = {
        access_token: data.access_token,
        refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : "",
        user_id: data.user?.id || "",
        email: data.user?.email || email,
      };
      saveSession();
      await hydrateShotsForSignedInUser();
      setBanner("Signed in. Private Storage upload and bay camera profiles enabled.", "info");
    } finally {
      if (viewSigninBtn) viewSigninBtn.disabled = false;
    }
  });

  viewSignoutBtn?.addEventListener("click", () => {
    session = { access_token: "", refresh_token: "", user_id: "", email: "" };
    saveSession();
    setBanner("Signed out.", "info");
  });

  // Clickjacking defense: disable Supabase sign-in & private cloud Storage writes when embedded
  if (blockedByFraming) {
    if (authDetails) authDetails.hidden = true;
    if (viewSigninForm) viewSigninForm.hidden = true;
    if (viewSigninBtn) viewSigninBtn.disabled = true;
    if (uploadSnapshotBtn) uploadSnapshotBtn.disabled = true;
    if (loadSavedBeforeBtn) loadSavedBeforeBtn.disabled = true;
    setBanner(
      "Security block: Supabase sign-in and private cloud uploads are disabled inside an embedded frame. Open Visual Studio directly in a top-level browser tab.",
      "error",
    );
  } else {
    loadSession();
  }
  updateMetricDisplay();
  renderFrame();

  const params = extractTrackManViewParams(window.location.search);
  urlContext = { sessionId: params.sessionId, shotIds: params.shotIds };
  populateTargetShotIds(params.shotIds);
  if (!blockedByFraming && session.access_token) {
    hydrateShotsForSignedInUser();
  }

  if (params.errors.length > 0 && !blockedByFraming) {
    setBanner(`Ignored invalid URL parameters: ${params.errors.join("; ")}`, "warn");
  }
  if (params.sourceKind && params.sourceId) {
    if (trackmanInput) trackmanInput.value = params.sourceId;
    fetchTrackManReport(params.sourceKind, params.sourceId).catch((err) => {
      setBanner(err instanceof Error ? err.message : String(err), "error");
    });
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  initVisualStudio();
}
