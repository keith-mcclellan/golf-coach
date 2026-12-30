import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXT_DIR = path.join(REPO_ROOT, "extension");

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `PNG too small: ${filePath}`);
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results;
}

test("Chrome Extension manifest.json obeys MV3 rules, narrowly scoped host_permissions, and exact PNG icon dimensions", () => {
  const manifestPath = path.join(EXT_DIR, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), "Missing extension/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.name, "string");
  assert.equal(typeof manifest.version, "string");
  assert.equal(manifest.background?.service_worker, "background.js");
  assert.equal(manifest.background?.type, "module");
  assert.equal(manifest.action?.default_popup, "popup/popup.html");

  for (const perm of ["storage", "tabs", "scripting"]) {
    assert.ok(manifest.permissions?.includes(perm), `Missing required MV3 permission: ${perm}`);
  }
  assert.equal(manifest.permissions?.includes("activeTab"), false, "Use tabs + host_permissions for popup-driven scripting");

  const hosts = manifest.host_permissions ?? [];
  assert.ok(hosts.includes("https://portal.trackmangolf.com/*"));
  assert.ok(hosts.includes("https://api.trackmangolf.com/*"));
  assert.ok(hosts.some((h) => h.includes("supabase.co")));
  assert.equal(hosts.includes("<all_urls>"), false, "Must NOT request <all_urls>");

  for (const [sizeStr, relPath] of Object.entries(manifest.icons ?? {})) {
    const size = Number(sizeStr);
    const full = path.join(EXT_DIR, relPath);
    assert.ok(fs.existsSync(full), `Missing icon file referenced in manifest: ${relPath}`);
    const dims = readPngDimensions(full);
    assert.equal(dims.width, size, `${relPath} width mismatch`);
    assert.equal(dims.height, size, `${relPath} height mismatch`);
  }
});

test("Chrome Extension popup HTML, CSS, and JS comply with MV3 CSP, Modern Web Guidance, and zero-leak hygiene", () => {
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, "popup/popup.html"), "utf8");
  const popupCss = fs.readFileSync(path.join(EXT_DIR, "popup/popup.css"), "utf8");

  // MV3 CSP & accessibility
  assert.doesNotMatch(popupHtml, /\son[a-z]+\s*=/i, "Inline event handlers forbidden in MV3");
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)[^>]*>/i, "Inline <script> forbidden in MV3");
  assert.match(popupHtml, /<form\b/i);
  assert.match(popupHtml, /<label\s+for=/i);
  assert.match(popupHtml, /autocomplete=["']username["']/i);
  assert.match(popupHtml, /autocomplete=["']current-password["']/i);
  assert.match(popupHtml, /enterkeyhint=["']done["']/i);
  assert.match(popupHtml, /aria-live=["']polite["']/i);
  assert.match(popupHtml, /aria-pressed=["']false["']/i);
  assert.match(popupHtml, /data-error=["'][^"']+["']/i);

  // Modern Web Guidance CSS
  assert.match(popupCss, /color-scheme:\s*light\s+dark/i);
  assert.match(popupCss, /@media\s*\(prefers-color-scheme:\s*dark\)/i);
  assert.match(popupCss, /@supports\s*\(color:\s*light-dark\(white,\s*black\)\)/i);
  assert.match(popupCss, /:user-invalid\b/);
  assert.doesNotMatch(popupCss, /(?<!user-):invalid\b/);
  assert.match(popupCss, /:focus-visible\b/);

  // Zero dangerous sinks, zero personal leaks, zero service_role across extension/
  const files = walkFiles(EXT_DIR).filter((f) => /\.(js|mjs|html|css|json)$/i.test(f));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const bad of [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /\bdocument\.write\b/,
      /\beval\s*\(/,
      /\bSUPABASE_SERVICE_ROLE_KEY\b/i,
      /\bservice_role\b/i,
      /\/Users\/|\/home\/|C:\\Users\\/i,
      /[a-z0-9._%+-]+@(?:gmail|yahoo|icloud|outlook|hotmail)\.com/i,
    ]) {
      assert.equal(bad.test(text), false, `Forbidden pattern ${bad} found in ${path.relative(REPO_ROOT, file)}`);
    }
  }
});

test("trackman_sync.js converts TrackMan SI metrics, normalizes Virtual Golf scorecards & practice sessions, strips PII, and passes real Edge /batch-import wire check", async () => {
  const syncMod = await import("../../extension/lib/trackman_sync.js");
  const { handleBatchImportRequest } = await import("../../supabase/functions/_shared/mcp_protocol.ts");

  // 1) SI conversion + sentinel dropping
  const m = syncMod.convertMeasurementToImperial({
    clubSpeed: 45.0,
    ballSpeed: 67.0,
    smashFactor: 1.488,
    carry: 150.0,
    total: -1.0, // sentinel must drop
    spinRate: 0.0, // sentinel must drop
    attackAngle: -2.4,
    clubPath: 1.2,
    faceToPath: -1.8,
    landingAngle: 46.5,
    carrySide: -3.0,
    lowPointDistance: -0.05,
    impactOffset: 0.008,
    impactHeight: -0.003,
    tempo: 3.02,
  });
  assert.ok(Math.abs(m.club_speed_mph - 100.66) < 0.1);
  assert.ok(Math.abs(m.carry_yds - 164.04) < 0.1);
  assert.equal("total_yds" in m, false);
  assert.equal("spin_rate_rpm" in m, false);
  assert.equal(m.attack_angle_deg, -2.4);
  assert.equal(m.land_angle_deg, 46.5);
  assert.ok(Math.abs(m.carry_side_yds - (-3.28)) < 0.1);
  assert.ok(Math.abs(m.low_point_distance_in - (-1.97)) < 0.1);

  // 2) Virtual Golf scorecard normalization (PII stripped, shots whitelisted & capped <= 200)
  const rawScorecards = [
    {
      id: "tm-sc-001",
      startedAt: "2026-12-29T20:20:00Z",
      course: { displayName: "Pinehurst No.2" },
      teeName: "Tufts",
      grossScore: 84,
      greenStimp: 11,
      facility: { name: "Private Facility Name" },
      gameSettings: {
        puttingSettings: {
          puttingMode: "AutoFixed",
          gimmieDistance: 2.4384, // 8 ft in meters
        },
      },
      holes: [
        {
          holeNumber: 1,
          par: 4,
          distance: 343.8, // ~376 yds
          gimmeWasGiven: true,
          shots: [
            {
              shotNumber: 1,
              club: "Driver",
              launchLie: "Tee",
              finalLie: "Fairway",
              shotsToAdd: 0,
              measurement: {
                carry: 225.0,
                total: 245.0,
                clubSpeed: 47.0,
                ballSpeed: 67.5,
                smashFactor: 1.436,
                attackAngle: -1.8,
                distanceFromPin: 118.0,
              },
            },
            {
              shotNumber: 2,
              club: "PW",
              launchLie: "Fairway",
              finalLie: "Green",
              shotsToAdd: 0,
              measurement: {
                carry: 116.0,
                landingAngle: 51.2,
                distanceFromPin: 1.8,
              },
            },
          ],
        },
      ],
    },
    // Empty/aborted 0-score round must be skipped
    {
      id: "tm-sc-empty",
      startedAt: "2026-12-29T21:00:00Z",
      course: { displayName: "Pinehurst No.2" },
      grossScore: 0,
      holes: [],
    },
  ];

  const rounds = syncMod.normalizeScorecardsToBatchRounds(rawScorecards);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].external_round_id, "tm-sc-001");
  assert.equal(rounds[0].course_name, "Pinehurst No.2");
  assert.equal(rounds[0].gross_score, 84);
  assert.equal(rounds[0].putting_settings_json.gimme_circle_ft, 8);
  assert.equal(rounds[0].shots.length, 2);
  assert.ok(Math.abs(rounds[0].shots[0].start_dist_yds - 376) < 1);
  assert.ok(Math.abs(rounds[0].shots[0].end_dist_yds - 129) < 1);
  assert.equal(rounds[0].shots[1].gimme_given, true);
  assert.equal(JSON.stringify(rounds).includes("Private Facility Name"), false);

  // 3) Practice activity normalization
  const rawPractice = [
    {
      id: "act-001",
      time: "2026-12-28T18:16:15Z",
      reportLink: "https://web-dynamic-reports.trackmangolf.com/?a=672346c4-ea02-f211-aae8-08f97e631674",
      strokes: [
        {
          time: "2026-12-28T18:17:00Z",
          club: "7Iron",
          measurement: {
            carry: 146.3,
            clubSpeed: 39.2,
            lowPointDistance: -0.04,
            reducedAccuracy: false,
          },
        },
      ],
    },
  ];
  const practiceSessions = syncMod.normalizeActivitiesToBatchPractice(rawPractice);
  assert.equal(practiceSessions.length, 1);
  assert.equal(practiceSessions[0].report_uuid, "672346c4-ea02-f211-aae8-08f97e631674");
  assert.equal(practiceSessions[0].shots[0].club_name, "7Iron");
  assert.ok(Math.abs(practiceSessions[0].shots[0].carry_yds - 160.0) < 0.2);

  // 4) OIDC token finder & Supabase session refresh
  const foundTok = syncMod.extractOidcAccessTokenFromStorageEntries([
    ["unrelated", "hello"],
    ["oidc.user:https://login.trackmangolf.com:portal", JSON.stringify({ access_token: "eyJ.abc.def", expires_at: 9999999999 })],
  ]);
  assert.equal(foundTok, "eyJ.abc.def");

  assert.throws(() => syncMod.validateSupabaseConfig("http://insecure.supabase.co", "anon"));
  const validCfg = syncMod.validateSupabaseConfig("https://agqjpytysbszxbidloen.supabase.co/", "anon-key");
  assert.equal(validCfg.supabaseUrl, "https://agqjpytysbszxbidloen.supabase.co");

  // 5) Real cross-layer wire test directly into Edge handleBatchImportRequest!
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const nowSec = Math.floor(Date.now() / 1000);
  const hdr = b64u(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "ext-k1" }));
  const clm = b64u(JSON.stringify({ iss: "https://exttest.supabase.co/auth/v1", sub: "11111111-1111-4111-8111-111111111111", exp: nowSec + 3600 }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, new TextEncoder().encode(`${hdr}.${clm}`));
  const jwt = `${hdr}.${clm}.${b64u(sig)}`;

  const capturedRoundShots = [];
  const mockFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    if (url.endsWith("/jwks.json")) {
      return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid: "ext-k1", alg: "ES256", use: "sig" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "GET") return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/rest/v1/virtual_rounds") && method === "POST") {
      return new Response(JSON.stringify([{ id: "vr-ext-1" }]), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/round_shots") && method === "POST") {
      const rows = JSON.parse(String(init.body ?? "[]"));
      capturedRoundShots.push(...rows);
      return new Response(JSON.stringify(rows), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };

  const wireRes = await handleBatchImportRequest(
    new Request("https://exttest.supabase.co/functions/v1/batch-import", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ import_type: "trackman_rounds", rounds }),
    }),
    {
      supabaseUrl: "https://exttest.supabase.co",
      supabaseAnonKey: "anon-key",
      webAppBaseUrl: "https://example.github.io/golf-coach",
      fetchImpl: mockFetch,
    },
  );
  assert.equal(wireRes.status, 200);
  const wireJson = await wireRes.json();
  assert.equal(wireJson.ok, true);
  assert.equal(wireJson.rounds_saved, 1);
  assert.equal(wireJson.shots_saved, 2);
  assert.equal(capturedRoundShots.length, 2);
  assert.equal(capturedRoundShots[0].club, "Driver");
  assert.equal(capturedRoundShots[0].measurement_json.attack_angle_deg, -1.8);
});
