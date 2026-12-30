#!/usr/bin/env node
/**
 * Zero-Dependency TrackMan GraphQL Auth Helper (Local Agent CLI)
 * ==============================================================
 * Opens an isolated Chrome window with a persistent profile for the user to sign
 * into https://portal.trackmangolf.com once (~every 30 days), observes the
 * browser's own outgoing `Authorization: Bearer` header on
 * `https://api.trackmangolf.com/graphql` via local CDP WebSocket (Node 24+
 * native WebSocket, zero npm packages, zero Chrome extensions), and stores ONLY
 * the ~7-day Bearer token encrypted in macOS Keychain (or 0600 file on Linux).
 *
 * Security guarantees:
 * - Never touches the user's daily browser profile.
 * - Never sees or stores the user's TrackMan password.
 * - Never prints the raw Bearer token to stdout or stderr.
 * - Strictly ignores headers for any URL other than https://api.trackmangolf.com/graphql.
 * - Passes secrets to macOS `security -i` via stdin (never in process argv).
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KEYCHAIN_SERVICE = "golf-coach-trackman-token";
export const KEYCHAIN_ACCOUNT = "default";
export const TRACKMAN_GRAPHQL_ORIGIN = "https://api.trackmangolf.com";
export const TRACKMAN_GRAPHQL_PATH = "/graphql";
export const TRACKMAN_PORTAL_URL = "https://portal.trackmangolf.com/activities";

const DEFAULT_MIN_HEADROOM_SEC = 600;
const DEFAULT_HEADLESS_TIMEOUT_SEC = 18;
const DEFAULT_INTERACTIVE_TIMEOUT_SEC = 300;

export function getConfigDir() {
  return path.join(os.homedir(), ".config", "golf-coach");
}

export function getChromeProfileDir() {
  return path.join(getConfigDir(), "tm-chrome-profile");
}

export function getFallbackTokenFile() {
  return path.join(getConfigDir(), "trackman_token.json");
}

export function parseJwtMeta(token) {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length < 4)) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    if (!json || typeof json !== "object") return null;
    const expSec = typeof json.exp === "number" && Number.isFinite(json.exp) ? json.exp : null;
    const iatSec = typeof json.iat === "number" && Number.isFinite(json.iat) ? json.iat : null;
    const iss = typeof json.iss === "string" ? json.iss : null;
    return { expSec, iatSec, iss };
  } catch {
    return null;
  }
}

export function isTokenValid(token, { nowMs = Date.now(), minHeadroomSec = DEFAULT_MIN_HEADROOM_SEC } = {}) {
  const meta = parseJwtMeta(token);
  if (!meta || meta.expSec === null) return false;
  const nowSec = Math.floor(nowMs / 1000);
  return meta.expSec - nowSec >= minHeadroomSec;
}

export function formatSafeStatus(token, { nowMs = Date.now(), source = "none" } = {}) {
  const meta = parseJwtMeta(token);
  if (!meta || meta.expSec === null) {
    return {
      ok: true,
      valid: false,
      expires_at: null,
      remaining_hours: 0,
      source,
    };
  }
  const nowSec = Math.floor(nowMs / 1000);
  const remainingSec = Math.max(0, meta.expSec - nowSec);
  const remainingHours = Math.round((remainingSec / 3600) * 100) / 100;
  return {
    ok: true,
    valid: remainingSec >= DEFAULT_MIN_HEADROOM_SEC,
    expires_at: new Date(meta.expSec * 1000).toISOString(),
    remaining_hours: remainingHours,
    source,
  };
}

export function isTrackManGraphqlUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "api.trackmangolf.com" &&
      (parsed.pathname === TRACKMAN_GRAPHQL_PATH || parsed.pathname === `${TRACKMAN_GRAPHQL_PATH}/`)
    );
  } catch {
    return false;
  }
}

function extractBearerFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "authorization") continue;
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed.toLowerCase().startsWith("bearer ")) continue;
    const tok = trimmed.slice(7).trim();
    if (tok.length >= 20) return tok;
  }
  return null;
}

export function createCdpTokenCapture({ nowMs = () => Date.now(), minHeadroomSec = 60 } = {}) {
  const getNowMs = typeof nowMs === "function" ? nowMs : () => nowMs;
  const graphqlRequestIds = new Set();

  function validateCandidate(tok) {
    if (!tok) return null;
    if (!isTokenValid(tok, { nowMs: getNowMs(), minHeadroomSec })) return null;
    return tok;
  }

  return {
    handleCdpEvent(method, params) {
      if (!params || typeof params !== "object") return null;
      if (method === "Network.requestWillBeSent") {
        const reqUrl = params.request?.url;
        if (!isTrackManGraphqlUrl(reqUrl)) return null;
        if (typeof params.requestId === "string" && params.requestId) {
          graphqlRequestIds.add(params.requestId);
          if (graphqlRequestIds.size > 500) {
            const first = graphqlRequestIds.values().next().value;
            if (first) graphqlRequestIds.delete(first);
          }
        }
        return validateCandidate(extractBearerFromHeaders(params.request?.headers));
      }
      if (method === "Network.requestWillBeSentExtraInfo") {
        const reqId = params.requestId;
        if (typeof reqId !== "string" || !graphqlRequestIds.has(reqId)) return null;
        return validateCandidate(extractBearerFromHeaders(params.headers));
      }
      return null;
    },
  };
}

export function buildKeychainAddStdin(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9._-]+$/.test(token)) {
    throw new Error("Invalid token characters for Keychain storage");
  }
  return `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w "${token}"\n`;
}

export function saveTokenToStore(token) {
  if (process.platform === "darwin") {
    const stdinScript = buildKeychainAddStdin(token);
    const res = spawnSync("/usr/bin/security", ["-i"], {
      input: stdinScript,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (res.status !== 0) {
      throw new Error(`macOS Keychain save failed (exit ${res.status})`);
    }
    return "keychain";
  }

  const cfgDir = getConfigDir();
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const tokFile = getFallbackTokenFile();
  const payload = JSON.stringify({ token, saved_at: new Date().toISOString() }, null, 2);
  fs.writeFileSync(tokFile, payload, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tokFile, 0o600);
  return "file";
}

export function readTokenFromStore() {
  if (process.platform === "darwin") {
    try {
      const out = execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-w", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const tok = out.trim();
      return tok ? { token: tok, source: "keychain" } : { token: null, source: "none" };
    } catch {
      return { token: null, source: "none" };
    }
  }

  const tokFile = getFallbackTokenFile();
  if (!fs.existsSync(tokFile)) return { token: null, source: "none" };
  try {
    const parsed = JSON.parse(fs.readFileSync(tokFile, "utf8"));
    const tok = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    return tok ? { token: tok, source: "file" } : { token: null, source: "none" };
  } catch {
    return { token: null, source: "none" };
  }
}

export function clearTokenFromStore({ resetProfile = false } = {}) {
  if (process.platform === "darwin") {
    spawnSync(
      "/usr/bin/security",
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
      { stdio: "ignore" },
    );
  } else {
    const tokFile = getFallbackTokenFile();
    if (fs.existsSync(tokFile)) fs.unlinkSync(tokFile);
  }
  if (resetProfile) {
    const profileDir = getChromeProfileDir();
    if (fs.existsSync(profileDir)) {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }
}

export function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Chromium/Chrome executable found. Install Google Chrome or set CHROME_PATH.",
  );
}

function waitForBrowserWsUrl(child, profileDir, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrBuf = "";
    const activePortPath = path.join(profileDir, "DevToolsActivePort");

    const finish = (err, wsUrl) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      if (err) reject(err);
      else resolve(wsUrl);
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for Chrome DevTools WebSocket endpoint"));
    }, timeoutMs);

    const onData = (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/devtools\/browser\/[^\s]+)/);
      if (m) finish(null, m[1]);
    };

    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      finish(new Error(`Chrome exited before DevTools became ready (code=${code})`));
    });

    // Fallback: poll DevToolsActivePort written inside isolated profile dir
    const poller = setInterval(() => {
      try {
        if (!fs.existsSync(activePortPath)) return;
        const lines = fs.readFileSync(activePortPath, "utf8").trim().split(/\r?\n/);
        if (lines.length >= 2 && /^\d+$/.test(lines[0].trim()) && lines[1].trim().startsWith("/devtools/")) {
          finish(null, `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`);
        }
      } catch {
        // Ignore transient read errors while Chrome writes file
      }
    }, 150);
  });
}

async function captureTokenInChrome({ headless, timeoutSec }) {
  const chromeBin = findChromeExecutable();
  const profileDir = getChromeProfileDir();
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  // Clean stale DevToolsActivePort before spawning
  const stalePortFile = path.join(profileDir, "DevToolsActivePort");
  if (fs.existsSync(stalePortFile)) {
    try {
      fs.unlinkSync(stalePortFile);
    } catch {
      // Ignore
    }
  }

  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--window-size=1180,820",
  ];
  if (headless) {
    args.push("--headless=new");
  }
  args.push("about:blank");

  const child = spawn(chromeBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let ws = null;
  const cleanup = async () => {
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id: 999999, method: "Browser.close", params: {} }));
      }
    } catch {
      // Ignore
    }
    try {
      ws?.close();
    } catch {
      // Ignore
    }
    await new Promise((r) => setTimeout(r, 400));
    if (child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      await new Promise((r) => setTimeout(r, 500));
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }
    }
  };

  try {
    const browserWsUrl = await waitForBrowserWsUrl(child, profileDir, 15_000);
    const capture = createCdpTokenCapture();

    const capturedToken = await new Promise((resolve, reject) => {
      let nextId = 1;
      let resolved = false;
      const pending = new Map();
      const attachedSessions = new Set();
      let initialPageNavigated = false;

      const finish = (err, tok) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(overallTimer);
        if (err) reject(err);
        else resolve(tok);
      };

      const overallTimer = setTimeout(() => {
        finish(
          new Error(
            headless
              ? "Headless refresh did not observe a TrackMan GraphQL token (session login required)"
              : `Timed out after ${timeoutSec}s waiting for TrackMan login`,
          ),
        );
      }, timeoutSec * 1000);

      child.once("exit", () => {
        finish(new Error("Chrome window was closed before TrackMan login completed"));
      });

      ws = new WebSocket(browserWsUrl);

      const sendCdp = (method, params = {}, sessionId = undefined) => {
        const id = nextId++;
        const msg = sessionId ? { id, method, params, sessionId } : { id, method, params };
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          try {
            ws.send(JSON.stringify(msg));
          } catch (e) {
            pending.delete(id);
            rej(e);
          }
        });
      };

      const enableNetworkOnSession = async (sessionId, targetType) => {
        if (!sessionId || attachedSessions.has(sessionId)) return;
        attachedSessions.add(sessionId);
        try {
          await sendCdp("Network.enable", {}, sessionId);
        } catch {
          // Some internal targets do not support Network.enable
        }
        try {
          await sendCdp(
            "Target.setAutoAttach",
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            sessionId,
          );
        } catch {
          // Ignore on non-page targets
        }
        if (targetType === "page" && !initialPageNavigated) {
          initialPageNavigated = true;
          try {
            await sendCdp("Page.navigate", { url: TRACKMAN_PORTAL_URL }, sessionId);
          } catch {
            // Ignore navigation race
          }
        }
      };

      ws.addEventListener("error", () => {
        finish(new Error("CDP WebSocket connection error"));
      });

      ws.addEventListener("close", () => {
        finish(new Error("CDP WebSocket closed before token capture completed"));
      });

      ws.addEventListener("message", async (evt) => {
        let msg;
        try {
          msg = JSON.parse(typeof evt.data === "string" ? evt.data : evt.data.toString());
        } catch {
          return;
        }

        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || "CDP error"));
          else res(msg.result);
          return;
        }

        if (msg.method === "Target.attachedToTarget") {
          const sessionId = msg.params?.sessionId;
          const targetType = msg.params?.targetInfo?.type;
          await enableNetworkOnSession(sessionId, targetType);
          return;
        }

        if (msg.method === "Target.targetCreated") {
          const info = msg.params?.targetInfo;
          if (info?.targetId && (info.type === "page" || info.type === "service_worker" || info.type === "iframe")) {
            sendCdp("Target.attachToTarget", { targetId: info.targetId, flatten: true })
              .then((r) => enableNetworkOnSession(r?.sessionId, info.type))
              .catch(() => {});
          }
          return;
        }

        const tok = capture.handleCdpEvent(msg.method, msg.params);
        if (tok) {
          finish(null, tok);
        }
      });

      ws.addEventListener("open", async () => {
        try {
          await sendCdp("Target.setDiscoverTargets", { discover: true });
          await sendCdp("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
          });
          const targetsRes = await sendCdp("Target.getTargets", {});
          const pageTargets = (targetsRes?.targetInfos || []).filter((t) => t.type === "page");
          if (pageTargets.length > 0) {
            for (const t of pageTargets) {
              const attached = await sendCdp("Target.attachToTarget", {
                targetId: t.targetId,
                flatten: true,
              });
              await enableNetworkOnSession(attached?.sessionId, "page");
            }
          } else {
            const created = await sendCdp("Target.createTarget", { url: "about:blank" });
            const attached = await sendCdp("Target.attachToTarget", {
              targetId: created.targetId,
              flatten: true,
            });
            await enableNetworkOnSession(attached?.sessionId, "page");
          }
        } catch (err) {
          finish(err);
        }
      });
    });

    return capturedToken;
  } finally {
    await cleanup();
  }
}

async function runCli(argv) {
  const args = argv.slice(2);
  const cmd = args.find((a) => !a.startsWith("-")) || "status";
  const hasFlag = (f) => args.includes(f);
  const getArgValue = (name, fallback) => {
    const idx = args.indexOf(name);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return fallback;
  };

  const timeoutSec = Math.max(
    15,
    Number.parseInt(getArgValue("--timeout", String(DEFAULT_INTERACTIVE_TIMEOUT_SEC)), 10) ||
      DEFAULT_INTERACTIVE_TIMEOUT_SEC,
  );
  const noHeadless = hasFlag("--no-headless");
  const forceLogin = hasFlag("--force") || cmd === "login";

  if (cmd === "status") {
    const { token, source } = readTokenFromStore();
    process.stdout.write(JSON.stringify(formatSafeStatus(token, { source })) + "\n");
    return 0;
  }

  if (cmd === "clear") {
    clearTokenFromStore({ resetProfile: hasFlag("--reset-profile") });
    process.stdout.write(JSON.stringify({ ok: true, cleared: true }) + "\n");
    return 0;
  }

  if (cmd === "ensure" || cmd === "login") {
    if (!forceLogin) {
      const existing = readTokenFromStore();
      if (existing.token && isTokenValid(existing.token)) {
        process.stdout.write(
          JSON.stringify({
            ...formatSafeStatus(existing.token, { source: existing.source }),
            refreshed: false,
          }) + "\n",
        );
        return 0;
      }

      // Tier 2: Try silent headless refresh if persistent browser profile already exists
      if (!noHeadless && fs.existsSync(getChromeProfileDir())) {
        try {
          const freshTok = await captureTokenInChrome({
            headless: true,
            timeoutSec: DEFAULT_HEADLESS_TIMEOUT_SEC,
          });
          const savedTo = saveTokenToStore(freshTok);
          process.stdout.write(
            JSON.stringify({
              ...formatSafeStatus(freshTok, { source: savedTo }),
              refreshed: true,
              mode: "headless",
            }) + "\n",
          );
          return 0;
        } catch {
          // Session cookie expired or interactive login required — fall through to visible Chrome
        }
      }
    }

    // Tier 3: Interactive visible Chrome login
    process.stderr.write(
      "\nOpening TrackMan Portal in an isolated Chrome window...\n" +
        "Sign in to your TrackMan account. The window will close automatically once connected.\n\n",
    );
    const captured = await captureTokenInChrome({
      headless: false,
      timeoutSec,
    });
    const savedTo = saveTokenToStore(captured);
    process.stdout.write(
      JSON.stringify({
        ...formatSafeStatus(captured, { source: savedTo }),
        refreshed: true,
        mode: "interactive",
      }) + "\n",
    );
    return 0;
  }

  process.stderr.write(`Unknown command: ${cmd}. Use: status | ensure | login | clear\n`);
  return 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv)
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      process.exit(1);
    });
}
