import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SUPABASE_URL = "https://agqjpytysbszxbidloen.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test-anon-key.sig";
const WEB_APP_BASE_URL = "https://example.github.io/swing-coach";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJsonSegment(obj: Record<string, unknown>): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

async function createEs256TestKeypair(kid = "tm-adapter-key-1") {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwks = {
    keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig", key_ops: ["verify"] }],
  };

  async function signJwt(claims: Record<string, unknown> = {}): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", typ: "JWT", kid };
    const payload = {
      iss: `${SUPABASE_URL}/auth/v1`,
      sub: "11111111-1111-4111-8111-111111111111",
      email: "golfer@example.com",
      aud: "authenticated",
      role: "authenticated",
      iat: nowSec - 10,
      exp: nowSec + 3600,
      ...claims,
    };
    const signingInput = `${encodeJsonSegment(header)}.${encodeJsonSegment(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(sigBuffer))}`;
  }

  return { jwks, signJwt };
}

function createMockFetch(
  jwks: Record<string, unknown>,
  responder?: (
    url: string,
    method: string,
    headers: Record<string, string>,
    bodyText: string | null,
  ) => Response | Promise<Response> | undefined,
) {
  const calls: Array<{ url: string; method: string; bodyText: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const bodyText = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, bodyText });

    if (url.endsWith("/auth/v1/.well-known/jwks.json")) {
      return new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (responder) {
      const custom = await responder(url, method, headers, bodyText);
      if (custom) return custom;
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

test("classifyTrackManVideos separates DL vs dual FO cameras, parses FramesPrSecond & Duration, detects expired SAS, and strips all URIs/tokens", async () => {
  const { classifyTrackManVideos } = await import(
    "../../supabase/functions/_shared/trackman_adapter.ts"
  );

  const nowMs = Date.parse("2026-12-29T12:00:00Z");
  const videos = [
    {
      Id: "vid-dl",
      Angle: "DL",
      Uri: "https://storage.example.net/videos/abc/20261228_DL_See3CAM_24CUG.mp4?se=2027-01-04T00:00:00Z&sig=SECRET_DL_TOKEN",
      Poster: "https://storage.example.net/posters/dl.jpg?sig=SECRET_POSTER",
      Metadata: {
        CameraName: "See3CAM_24CUG",
        FramesPrSecond: 120.32784,
        Width: 1280,
        Height: 720,
        Duration: "00:00:03.1000000",
      },
    },
    {
      Id: "vid-fo-rear",
      Angle: "FO",
      Uri: "https://storage.example.net/videos/def/20261228_FO_See3CAM_24CUG_2_.mp4?se=2026-12-01T00:00:00Z&sig=SECRET_REAR_TOKEN",
      Metadata: {
        CameraName: "See3CAM_24CUG[2]",
        FramesPrSecond: 116.1225,
        Width: 1280,
        Height: 720,
        Duration: "00:00:03.1000000",
      },
    },
    {
      Id: "vid-fo-front",
      Angle: "FO",
      Uri: "https://storage.example.net/videos/ghi/20261228_FO_See3CAM_24CUG_3_.mp4?se=2027-01-04T00:00:00Z&sig=SECRET_FRONT_TOKEN",
      Metadata: {
        CameraName: "See3CAM_24CUG[3]",
        FramesPrSecond: 38.2053,
        Width: 1280,
        Height: 720,
        Duration: "00:00:03.0890000",
      },
    },
  ];

  const classified = classifyTrackManVideos(videos, { nowMs });
  assert.equal(classified.length, 3);

  const dl = classified.find((v) => v.role === "dl");
  const frontFo = classified.find((v) => v.role === "front_fo");
  const rearFo = classified.find((v) => v.role === "rear_fo_duplicate");

  assert.ok(dl, "Expected DL video classified");
  assert.ok(frontFo, "Expected front FO video classified");
  assert.ok(rearFo, "Expected rear FO duplicate classified");

  assert.equal(dl.angle, "DL");
  assert.equal(dl.camera_name, "See3CAM_24CUG");
  assert.equal(dl.fps, 120.328);
  assert.equal(dl.width, 1280);
  assert.equal(dl.height, 720);
  assert.equal(dl.duration_sec, 3.1);
  assert.equal(dl.sas_expired, false);

  // Camera index [3] MUST win front_fo even when [2] has higher FPS!
  assert.equal(frontFo.angle, "FO");
  assert.equal(frontFo.camera_name, "See3CAM_24CUG[3]");
  assert.equal(frontFo.fps, 38.205);
  assert.equal(frontFo.duration_sec, 3.089);
  assert.equal(frontFo.sas_expired, false);

  assert.equal(rearFo.angle, "FO");
  assert.equal(rearFo.camera_name, "See3CAM_24CUG[2]");
  assert.equal(rearFo.sas_expired, true);

  // Explicit "Front" camera label overrides numeric index
  const labeled = classifyTrackManVideos([
    {
      Angle: "FO",
      Uri: "https://storage.example.net/v1.mp4?se=2027-01-04T00:00:00Z&sig=TOK1",
      Metadata: { CameraName: "BayCam_Front[1]", FramesPrSecond: 60, Width: 1920, Height: 1080, Duration: "00:01:02.5000000" },
    },
    {
      Angle: "FO",
      Uri: "https://storage.example.net/v2.mp4?se=2027-01-04T00:00:00Z&sig=TOK2",
      Metadata: { CameraName: "BayCam_Rear[4]", FramesPrSecond: 120, Width: 1920, Height: 1080, Duration: "00:00:04.0000000" },
    },
  ], { nowMs });
  assert.equal(labeled.find((v) => v.camera_name === "BayCam_Front[1]")?.role, "front_fo");
  assert.equal(labeled.find((v) => v.camera_name === "BayCam_Front[1]")?.duration_sec, 62.5);
  assert.equal(labeled.find((v) => v.camera_name === "BayCam_Rear[4]")?.role, "rear_fo_duplicate");

  // Missing Metadata.CameraName falls back to URI basename (_3_.mp4 vs _2_.mp4) without leaking URI/tokens
  const uriFallback = classifyTrackManVideos([
    {
      Angle: "FO",
      Uri: "https://storage.example.net/videos/id1/20261228_FO_See3CAM_24CUG_2_.mp4?se=2027-01-04T00:00:00Z&sig=SECRET_U2",
      Metadata: { FramesPrSecond: 120, Width: 1280, Height: 720, Duration: "00:00:03.1000000" },
    },
    {
      Angle: "FO",
      Uri: "https://storage.example.net/videos/id2/20261228_FO_See3CAM_24CUG_3_.mp4?se=2027-01-04T00:00:00Z&sig=SECRET_U3",
      Metadata: { FramesPrSecond: 60, Width: 1280, Height: 720, Duration: "00:00:03.1000000" },
    },
  ], { nowMs });
  assert.equal(uriFallback.find((v) => v.role === "front_fo")?.camera_name, "See3CAM_24CUG[3]");
  assert.equal(uriFallback.find((v) => v.role === "rear_fo_duplicate")?.camera_name, "See3CAM_24CUG[2]");

  // Strictly ZERO SAS URLs or query tokens persisted anywhere
  const serialized = JSON.stringify([...classified, ...labeled, ...uriFallback]);
  assert.equal(serialized.includes("SECRET_"), false);
  assert.equal(serialized.includes("sig="), false);
  assert.equal(serialized.includes("https://"), false);
  assert.equal(serialized.includes("Uri"), false);
});

test("parseTrackManReportPayload handles ImpactLocation fallback, sentinels, Tempo ratio, ReducedAccuracy, guest rep exclusion, Mat-Lie, and facility/bay metadata", async () => {
  const { parseTrackManReportPayload } = await import(
    "../../supabase/functions/_shared/trackman_adapter.ts"
  );

  const nowMs = Date.parse("2026-12-29T18:00:00Z");
  const report = {
    Id: "11111111-2222-4333-8444-555555555555",
    Time: "2026-12-29T17:00:00Z",
    Device: {
      Id: "bay-sensor-04",
      FacilityName: "Metro Indoor Golf",
      BayName: "Bay 4",
      Model: "TrackMan iO",
    },
    Client: {
      Name: "TrackMan Performance Studio",
      DeviceId: "bay-sensor-04",
    },
    StrokeGroups: [
      {
        Club: "7Iron",
        Date: "2026-12-29T17:01:00Z",
        Player: { Name: "  Demo Fitter  " },
        Strokes: [
          {
            Id: "guest-1",
            Time: "2026-12-29T17:01:10Z",
            Measurement: {
              ClubSpeed: 42.0,
              BallSpeed: 57.0,
              SmashFactor: 1.36,
              Carry: 160.0,
              Total: 170.0,
              SpinRate: 6500,
              LaunchAngle: 16.0,
              LandingAngle: 48.0,
              LowPointDistance: 0.06,
            },
          },
        ],
      },
      {
        Club: "7Iron",
        Date: "2026-12-29T17:05:00Z",
        Player: { Name: "Primary Golfer" },
        Tags: ["<b>Impact Drill</b>"],
        Strokes: [
          {
            Id: "clean-with-impactloc-and-tempo-ratio",
            Time: "2026-12-29T17:05:10Z",
            ImpactTime: "2026-12-29T17:05:10.500Z",
            ImpactLocation: { ImpactOffset: -0.0045, ImpactHeight: 0.0032 },
            Measurement: {
              ClubSpeed: 40.0,
              BallSpeed: 54.0,
              SmashFactor: 1.35,
              Carry: 150.0,
              Total: 160.0,
              SpinRate: 6800,
              LaunchAngle: 16.5,
              LandAngle: 47.0,
              AttackAngle: -5.1,
              ClubPath: -1.2,
              FaceAngle: 0.3,
              FaceToPath: 1.5,
              CarrySide: -3.0,
              LowPointDistance: 0.08,
              BackswingTime: 0.93,
              ForwardswingTime: 0.31,
            },
            Videos: [
              {
                Angle: "DL",
                Uri: "https://storage.example.net/v_dl.mp4?se=2027-01-01T00:00:00Z&sig=NEVER_STORE",
                Metadata: { CameraName: "See3CAM_24CUG", FramesPrSecond: 120.0, Width: 1280, Height: 720, Duration: "00:00:03.1000000" },
              },
              {
                Angle: "FO",
                Uri: "https://storage.example.net/v_fo2.mp4?se=2027-01-01T00:00:00Z&sig=NEVER_STORE",
                Metadata: { CameraName: "See3CAM_24CUG[2]", FramesPrSecond: 120.0, Width: 1280, Height: 720, Duration: "00:00:03.1000000" },
              },
              {
                Angle: "FO",
                Uri: "https://storage.example.net/v_fo3.mp4?se=2027-01-01T00:00:00Z&sig=NEVER_STORE",
                Metadata: { CameraName: "See3CAM_24CUG[3]", FramesPrSecond: 120.0, Width: 1280, Height: 720, Duration: "00:00:03.1000000" },
              },
            ],
          },
          {
            Id: "shallow-lp-turf-risk",
            Time: "2026-12-29T17:06:00Z",
            Measurement: {
              ClubSpeed: 39.0,
              BallSpeed: -1.0,
              SmashFactor: -1.0,
              Carry: 145.0,
              Total: 0,
              SpinRate: 6400,
              LaunchAngle: 17.5,
              LandingAngle: -1.0,
              LowPointDistance: 0.015,
              Tempo: 2.85,
            },
          },
          {
            Id: "negative-lp-heavy",
            Time: "2026-12-29T17:07:00Z",
            Measurement: {
              ClubSpeed: 39.0,
              BallSpeed: 50.0,
              SmashFactor: 1.28,
              Carry: 138.0,
              Total: 148.0,
              SpinRate: 5100,
              LaunchAngle: 19.5,
              LandingAngle: 44.0,
              LowPointDistance: -0.03,
            },
          },
          {
            Id: "reduced-bool",
            Time: "2026-12-29T17:08:00Z",
            ReducedAccuracy: true,
            Measurement: {
              ClubSpeed: 40.0,
              BallSpeed: 55.0,
              SmashFactor: 1.37,
              Carry: 165.0,
              SpinRate: 7000,
            },
          },
        ],
      },
      {
        Club: "Driver",
        Date: "2026-12-29T17:10:00Z",
        Player: { Name: "Primary Golfer" },
        Strokes: [
          {
            Id: "driver-neg-lp",
            Time: "2026-12-29T17:10:10Z",
            Measurement: {
              ClubSpeed: 48.0,
              BallSpeed: 71.0,
              SmashFactor: 1.48,
              Carry: 235.0,
              Total: 255.0,
              SpinRate: 2400,
              LaunchAngle: 12.5,
              LandingAngle: 37.0,
              LowPointDistance: -0.05,
            },
          },
        ],
      },
    ],
  };

  const parsed = parseTrackManReportPayload(report, {
    userId: "11111111-1111-4111-8111-111111111111",
    sessionId: "22222222-2222-4222-8222-222222222222",
    ignoredFacilityRepNames: ["demo fitter", "bay attendant"],
    nowMs,
  });

  assert.equal(parsed.session_meta.facility_key, "Metro Indoor Golf");
  assert.equal(parsed.session_meta.bay_key, "Bay 4");
  assert.equal(parsed.session_meta.sensor_model, "trackman_io");
  assert.equal(parsed.shots.length, 6);
  assert.equal(parsed.guest_shot_count, 1);

  const guest = parsed.shots.find((s) => s.external_shot_id === "guest-1")!;
  assert.equal(guest.exclude_reason, "guest_shot");

  const clean = parsed.shots.find((s) => s.external_shot_id === "clean-with-impactloc-and-tempo-ratio")!;
  assert.equal(clean.exclude_reason, null);
  assert.equal(clean.impact_offset_mm, -4.5);
  assert.equal(clean.impact_height_mm, 3.2);
  assert.equal(clean.tempo_3_to_1, 3);
  assert.equal(clean.land_angle_deg, 47);
  assert.equal(clean.mat_fat_risk, "clean_turf");
  assert.equal(clean.drill_tag, "Impact Drill");
  assert.equal(clean.pose_and_visual_json.has_dl, true);
  assert.equal(clean.pose_and_visual_json.has_front_fo, true);
  assert.equal(clean.pose_and_visual_json.sas_expired, false);
  assert.equal(clean.pose_and_visual_json.impact_time, "2026-12-29T17:05:10.500Z");
  assert.equal(JSON.stringify(clean.pose_and_visual_json).includes("NEVER_STORE"), false);

  const shallow = parsed.shots.find((s) => s.external_shot_id === "shallow-lp-turf-risk")!;
  assert.equal(shallow.ball_speed_mph, null);
  assert.equal(shallow.smash_factor, null);
  assert.equal(shallow.total_yds, null);
  assert.equal(shallow.land_angle_deg, null);
  assert.equal(shallow.mat_fat_risk, "turf_fat_risk");
  assert.equal(shallow.tempo_3_to_1, 2.85);

  const heavy = parsed.shots.find((s) => s.external_shot_id === "negative-lp-heavy")!;
  assert.equal(heavy.mat_fat_risk, "mat_forgiven_heavy");

  const reduced = parsed.shots.find((s) => s.external_shot_id === "reduced-bool")!;
  assert.equal(reduced.reduced_accuracy, true);

  // Driver MUST NEVER be flagged as mat_forgiven_heavy even with negative low point
  const driver = parsed.shots.find((s) => s.external_shot_id === "driver-neg-lp")!;
  assert.equal(driver.mat_fat_risk, "clean_turf");

  assert.deepEqual(parsed.videos_summary, {
    has_dl: true,
    has_front_fo: true,
    rear_fo_duplicates_filtered: 1,
    sas_expired: false,
  });
});

test("parseTrackManReportPayload validates real local multishot fixture when present without leaking SAS tokens", async () => {
  const { parseTrackManReportPayload } = await import(
    "../../supabase/functions/_shared/trackman_adapter.ts"
  );

  const fixturePath = path.resolve(
    import.meta.dirname,
    "../../.local_archive/fixtures/trackman_json/trackman_multishot_report.json",
  );
  if (!fs.existsSync(fixturePath)) {
    // CI runs without gitignored .local_archive; validate minimal synthetic activity wrapper instead
    const syntheticActivity = {
      Id: "33333333-3333-4333-8333-333333333333",
      StrokeGroups: [
        {
          Club: "8Iron",
          Strokes: [{ Id: "a1", Time: "2026-12-29T10:00:00Z", Measurement: { Carry: 140, SpinRate: 7600 } }],
        },
      ],
    };
    const res = parseTrackManReportPayload(syntheticActivity, {
      userId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      nowMs: Date.parse("2026-12-29T12:00:00Z"),
    });
    assert.equal(res.shots.length, 1);
    return;
  }

  const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const parsed = parseTrackManReportPayload(raw, {
    userId: "11111111-1111-4111-8111-111111111111",
    sessionId: "22222222-2222-4222-8222-222222222222",
    nowMs: Date.parse("2026-12-29T12:00:00Z"),
  });

  assert.equal(parsed.shots.length, 21);
  assert.equal(parsed.videos_summary.has_dl, true);
  assert.equal(parsed.videos_summary.has_front_fo, true);
  assert.ok(parsed.videos_summary.rear_fo_duplicates_filtered >= 20);
  const serializedPose = JSON.stringify(parsed.shots.map((s) => s.pose_and_visual_json));
  assert.equal(serializedPose.includes("sig="), false);
  assert.equal(serializedPose.includes("https://"), false);
});

test("ingest_trackman_session enforces idempotency on report_uuid, auto-excludes facility reps, and computes arc_baseline_deltas", async () => {
  const { handleMcpRequest } = await import(
    "../../supabase/functions/_shared/mcp_protocol.ts"
  );
  const { jwks, signJwt } = await createEs256TestKeypair();
  const token = await signJwt({});

  const reportUuid = "99999999-8888-4777-8666-555555555555";
  let existingSessions: Array<Record<string, unknown>> = [];
  let trackmanFetchCount = 0;
  let insertedShots: Array<Record<string, unknown>> = [];

  const mockReport = {
    Id: reportUuid,
    Time: "2026-12-29T15:00:00Z",
    Device: { Id: "bay-9", FacilityName: "Range Club" },
    StrokeGroups: [
      {
        Club: "7Iron",
        Player: { Name: "Facility Rep" },
        Strokes: [
          {
            Id: "rep-shot",
            Time: "2026-12-29T15:01:00Z",
            Measurement: { Carry: 175.0, SmashFactor: 1.41, AttackAngle: -6.0, ClubPath: 0.0, FaceToPath: 0.0, LowPointDistance: 0.1 },
          },
        ],
      },
      {
        Club: "7Iron",
        Player: { Name: "Member Golfer" },
        Strokes: [
          {
            Id: "g-shot-1",
            Time: "2026-12-29T15:02:00Z",
            Measurement: {
              Carry: 150.0,
              SmashFactor: 1.36,
              AttackAngle: -4.8,
              ClubPath: -1.0,
              FaceToPath: 1.0,
              LowPointDistance: 0.08,
            },
            Videos: [
              { Angle: "DL", Uri: "https://storage.example.net/dl.mp4?se=2027-01-01T00:00:00Z&sig=SECRET", Metadata: { CameraName: "See3CAM_24CUG", FramesPrSecond: 120, Width: 1280, Height: 720, Duration: "00:00:03.1000000" } },
              { Angle: "FO", Uri: "https://storage.example.net/f2.mp4?se=2027-01-01T00:00:00Z&sig=SECRET", Metadata: { CameraName: "See3CAM_24CUG[2]", FramesPrSecond: 120, Width: 1280, Height: 720, Duration: "00:00:03.1000000" } },
              { Angle: "FO", Uri: "https://storage.example.net/f3.mp4?se=2027-01-01T00:00:00Z&sig=SECRET", Metadata: { CameraName: "See3CAM_24CUG[3]", FramesPrSecond: 120, Width: 1280, Height: 720, Duration: "00:00:03.1000000" } },
            ],
          },
          {
            Id: "g-shot-2",
            Time: "2026-12-29T15:03:00Z",
            Measurement: {
              Carry: 154.0,
              SmashFactor: 1.38,
              AttackAngle: -5.2,
              ClubPath: -0.6,
              FaceToPath: 0.6,
              LowPointDistance: 0.07,
            },
          },
        ],
      },
    ],
  };

  const { fetchImpl } = createMockFetch(jwks, (url, method, _headers, bodyText) => {
    if (url.includes("/rest/v1/golfer_profiles") && method === "GET") {
      return new Response(JSON.stringify([{ ignored_facility_rep_names: ["Facility Rep"] }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/coaching_arcs") && method === "GET") {
      return new Response(
        JSON.stringify([
          {
            id: "arc-1",
            slot: "primary_impact",
            title: "Low point forward",
            status: "active",
            baseline_metrics_json: {
              avg_carry_yds: 160.0,
              avg_smash_factor: 1.32,
              mat_fat_pct: 30.0,
              avg_attack_angle_deg: -3.0,
              avg_club_path_deg: -3.0,
              avg_face_to_path_deg: 2.5,
            },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/rest/v1/sessions") && method === "GET") {
      return new Response(JSON.stringify(existingSessions), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/sessions") && method === "POST") {
      return new Response(JSON.stringify([{ id: "sess-fresh-1", report_uuid: reportUuid, env_context: "indoor_mat" }]), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/shots") && method === "GET") {
      return new Response(JSON.stringify(insertedShots), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/shots") && method === "POST") {
      insertedShots = JSON.parse(bodyText ?? "[]");
      return new Response(
        JSON.stringify(insertedShots.map((s, i) => ({ id: `shot-db-${i + 1}`, ...s }))),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://golf-player-activities.trackmangolf.com/api/reports/getreport") {
      trackmanFetchCount += 1;
      return new Response(JSON.stringify(mockReport), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return undefined;
  });

  const config = {
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    webAppBaseUrl: WEB_APP_BASE_URL,
    fetchImpl,
  };

  // First ingest succeeds and computes arc_baseline_deltas + videos_summary
  const res1 = await handleMcpRequest(
    new Request(`${SUPABASE_URL}/functions/v1/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ingest_trackman_session", arguments: { source: reportUuid } },
      }),
    }),
    config,
  );
  const body1 = JSON.parse((await res1.json()).result.content[0].text);
  assert.equal(body1.already_ingested, false);
  assert.equal(trackmanFetchCount, 1);
  assert.equal(body1.summary.total_shot_count, 3);
  assert.equal(body1.summary.valid_shot_count, 2);
  assert.equal(body1.summary.excluded_guest_shot_count, 1);
  assert.deepEqual(body1.videos_summary, {
    has_dl: true,
    has_front_fo: true,
    rear_fo_duplicates_filtered: 1,
    sas_expired: false,
  });
  assert.equal(body1.arc_baseline_deltas.length, 1);
  const arcDelta = body1.arc_baseline_deltas[0].deltas;
  // avg carry of 150m & 154m = 166.23 yds -> delta vs 160.0 = +6.23
  assert.ok(Math.abs(arcDelta.avg_carry_yds - 6.23) < 0.05);
  assert.equal(arcDelta.avg_smash_factor, 0.05);
  assert.equal(arcDelta.mat_fat_pct, -30);
  assert.equal(arcDelta.avg_attack_angle_deg, -2);
  assert.equal(arcDelta.avg_club_path_deg, 2.2);
  assert.equal(arcDelta.avg_face_to_path_deg, -1.7);

  // Second ingest of same report_uuid MUST be idempotent without calling TrackMan API!
  existingSessions = [{ id: "sess-fresh-1", report_uuid: reportUuid, env_context: "indoor_mat" }];
  const res2 = await handleMcpRequest(
    new Request(`${SUPABASE_URL}/functions/v1/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "ingest_trackman_session", arguments: { source: reportUuid } },
      }),
    }),
    config,
  );
  const body2 = JSON.parse((await res2.json()).result.content[0].text);
  assert.equal(body2.already_ingested, true);
  assert.equal(body2.session_id, "sess-fresh-1");
  assert.equal(body2.report_uuid, reportUuid);
  assert.equal(trackmanFetchCount, 1, "Idempotent repeat ingest must not re-fetch TrackMan API");

  // force_reingest: true bypasses idempotency gate and re-fetches TrackMan API
  const res3 = await handleMcpRequest(
    new Request(`${SUPABASE_URL}/functions/v1/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "ingest_trackman_session", arguments: { source: reportUuid, force_reingest: true } },
      }),
    }),
    config,
  );
  const body3 = JSON.parse((await res3.json()).result.content[0].text);
  assert.equal(body3.already_ingested, false);
  assert.equal(trackmanFetchCount, 2);
});

test("/batch-import supports trackman_practice (caps, dedup, imperial sanitization) and trackman_rounds deduplication", async () => {
  const { handleBatchImportRequest } = await import(
    "../../supabase/functions/_shared/mcp_protocol.ts"
  );
  const { jwks, signJwt } = await createEs256TestKeypair();
  const token = await signJwt({});

  const existingReportUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const newReportUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const persistedSessions: Array<Record<string, unknown>> = [];
  const persistedPracticeShots: Array<Record<string, unknown>> = [];
  const persistedRounds: Array<Record<string, unknown>> = [];

  const { fetchImpl } = createMockFetch(jwks, (url, method, _headers, bodyText) => {
    if (url.includes("/rest/v1/sessions") && method === "GET") {
      if (url.includes(existingReportUuid)) {
        return new Response(JSON.stringify([{ id: "existing-sess-1", report_uuid: existingReportUuid }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/sessions") && method === "POST") {
      const row = JSON.parse(bodyText ?? "{}");
      persistedSessions.push(row);
      return new Response(JSON.stringify([{ id: `new-sess-${persistedSessions.length}`, ...row }]), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/shots") && method === "POST") {
      const rows = JSON.parse(bodyText ?? "[]");
      persistedPracticeShots.push(...rows);
      return new Response(JSON.stringify(rows), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/virtual_rounds") && method === "GET") {
      if (url.includes("ext-round-dup")) {
        return new Response(JSON.stringify([{ id: "existing-round-1", external_round_id: "ext-round-dup" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/virtual_rounds") && method === "POST") {
      const row = JSON.parse(bodyText ?? "{}");
      persistedRounds.push(row);
      return new Response(JSON.stringify([{ id: `round-${persistedRounds.length}`, ...row }]), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/round_shots") && method === "POST") {
      return new Response(bodyText ?? "[]", { status: 201, headers: { "content-type": "application/json" } });
    }
    return undefined;
  });

  const config = {
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    webAppBaseUrl: WEB_APP_BASE_URL,
    fetchImpl,
  };

  // Cap check: 51 practice sessions -> 400
  const tooManySessionsRes = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_practice",
        sessions: Array.from({ length: 51 }, () => ({ shots: [] })),
      }),
    }),
    config,
  );
  assert.equal(tooManySessionsRes.status, 400);

  // Invalid report_uuid -> 400
  const badUuidRes = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_practice",
        sessions: [{ report_uuid: "not-a-uuid", shots: [] }],
      }),
    }),
    config,
  );
  assert.equal(badUuidRes.status, 400);

  // Cap check: 251 shots in one practice session -> 400
  const capRes = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_practice",
        sessions: [
          {
            shots: Array.from({ length: 251 }, () => ({ club_name: "7Iron", carry_yds: 160 })),
          },
        ],
      }),
    }),
    config,
  );
  assert.equal(capRes.status, 400);

  // Dedup + import for trackman_practice
  const practiceRes = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_practice",
        sessions: [
          {
            report_uuid: existingReportUuid,
            env_context: "indoor_mat",
            shots: [{ club_name: "7Iron", carry_yds: 162 }],
          },
          {
            report_uuid: newReportUuid,
            env_context: "indoor_mat",
            practice_stage: "random_transfer",
            facility_key: "<b>Bay Club</b>",
            shots: [
              {
                club_name: "7Iron",
                carry_yds: 164.5,
                total_yds: 173.2,
                club_speed_mph: 88.4,
                ball_speed_mph: 119.3,
                smash_factor: 1.35,
                spin_rate_rpm: 6750,
                launch_angle_deg: 16.4,
                attack_angle_deg: -4.9,
                club_path_deg: -0.8,
                face_angle_deg: 0.4,
                face_to_path_deg: 1.2,
                land_angle_deg: 47.5,
                carry_side_yds: -2.4,
                impact_offset_mm: -3.2,
                impact_height_mm: 2.1,
                low_point_distance_in: -1.2,
                tempo_3_to_1: 2.95,
                reduced_accuracy: false,
              },
            ],
          },
          // Intra-batch duplicate of newReportUuid -> skipped!
          {
            report_uuid: newReportUuid,
            shots: [{ club_name: "7Iron", carry_yds: 164.5 }],
          },
        ],
      }),
    }),
    config,
  );
  assert.equal(practiceRes.status, 200);
  const practiceBody = await practiceRes.json();
  assert.deepEqual(practiceBody, {
    ok: true,
    import_type: "trackman_practice",
    sessions_saved: 1,
    shots_saved: 1,
    skipped_duplicates: 2,
  });
  assert.equal(persistedSessions[0].facility_key, "Bay Club");
  assert.equal(persistedPracticeShots[0].mat_fat_risk, "mat_forgiven_heavy");
  assert.equal(persistedPracticeShots[0].tempo_3_to_1, 2.95);

  // Dedup for trackman_rounds
  const roundsRes = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_rounds",
        rounds: [
          { external_round_id: "ext-round-dup", course_name: "Links", shots: [] },
          { external_round_id: "ext-round-new", course_name: "Valley", shots: [{ hole_no: 1, shot_no: 1, club: "Driver" }] },
          { external_round_id: "ext-round-new", course_name: "Valley", shots: [] },
        ],
      }),
    }),
    config,
  );
  assert.equal(roundsRes.status, 200);
  const roundsBody = await roundsRes.json();
  assert.deepEqual(roundsBody, {
    ok: true,
    import_type: "trackman_rounds",
    rounds_saved: 1,
    rounds_upgraded: 0,
    shots_saved: 1,
    skipped_duplicates: 2,
  });
});

test("P0-1 regression: /batch-import trackman_practice supports BOTH canonical flat fields AND nested measurement_json fallback without dropping telemetry", async () => {
  const { handleBatchImportRequest } = await import(
    "../../supabase/functions/_shared/mcp_protocol.ts"
  );
  const { jwks, signJwt } = await createEs256TestKeypair();
  const token = await signJwt({});

  const persistedShots: Array<Record<string, unknown>> = [];
  const { fetchImpl } = createMockFetch(jwks, (url, method, _headers, bodyText) => {
    if (url.includes("/rest/v1/sessions") && method === "GET") {
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/rest/v1/sessions") && method === "POST") {
      return new Response(JSON.stringify([{ id: "sess-mixed-1" }]), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/rest/v1/shots") && method === "POST") {
      const rows = JSON.parse(bodyText ?? "[]");
      persistedShots.push(...rows);
      return new Response(JSON.stringify(rows), { status: 201, headers: { "content-type": "application/json" } });
    }
    return undefined;
  });

  const res = await handleBatchImportRequest(
    new Request(`${SUPABASE_URL}/functions/v1/batch-import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        import_type: "trackman_practice",
        sessions: [
          {
            report_uuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            env_context: "indoor_mat",
            shots: [
              // 1) Canonical flat practice shot
              {
                club_name: "7Iron",
                shot_time: "2026-12-20T14:00:00Z",
                carry_yds: 164.0,
                total_yds: 173.0,
                club_speed_mph: 88.5,
                ball_speed_mph: 119.5,
                smash_factor: 1.35,
                spin_rate_rpm: 6800,
                launch_angle_deg: 16.5,
                attack_angle_deg: -5.0,
                club_path_deg: -1.0,
                face_angle_deg: 0.4,
                face_to_path_deg: 1.4,
                land_angle_deg: 47.5,
                carry_side_yds: -3.0,
                impact_offset_mm: -2.0,
                impact_height_mm: 1.5,
                low_point_distance_in: 2.5,
                tempo_3_to_1: 3.0,
                reduced_accuracy: false,
              },
              // 2) Nested TrackMan CLI shape (club + measurement_json with landing_angle_deg, low_point_in, tempo, carry_side_ft)
              {
                club: "8Iron",
                shot_time: "2026-12-20T14:02:00Z",
                reduced_accuracy: false,
                measurement_json: {
                  carry_yds: 151.2,
                  total_yds: 158.4,
                  club_speed_mph: 84.1,
                  ball_speed_mph: 111.8,
                  smash_factor: 1.329,
                  spin_rate_rpm: 7600,
                  launch_angle_deg: 18.4,
                  attack_angle_deg: -5.4,
                  club_path_deg: -0.9,
                  face_angle_deg: 0.2,
                  face_to_path_deg: 1.1,
                  landing_angle_deg: 49.2,
                  carry_side_ft: -9.0,
                  impact_offset_mm: -1.5,
                  impact_height_mm: 2.0,
                  low_point_in: -0.8,
                  tempo: 2.95,
                },
              },
            ],
          },
        ],
      }),
    }),
    {
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: SUPABASE_ANON_KEY,
      webAppBaseUrl: WEB_APP_BASE_URL,
      fetchImpl,
    },
  );

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.shots_saved, 2);
  assert.equal(persistedShots.length, 2);

  // Flat shot verified intact
  assert.equal(persistedShots[0].club_name, "7Iron");
  assert.equal(persistedShots[0].carry_yds, 164);
  assert.equal(persistedShots[0].land_angle_deg, 47.5);
  assert.equal(persistedShots[0].carry_side_yds, -3);
  assert.equal(persistedShots[0].low_point_distance_in, 2.5);
  assert.equal(persistedShots[0].tempo_3_to_1, 3);
  assert.equal(persistedShots[0].mat_fat_risk, "clean_turf");

  // Nested measurement_json shot verified mapped completely with zero dropped fields!
  assert.equal(persistedShots[1].club_name, "8Iron");
  assert.equal(persistedShots[1].carry_yds, 151.2);
  assert.equal(persistedShots[1].total_yds, 158.4);
  assert.equal(persistedShots[1].club_speed_mph, 84.1);
  assert.equal(persistedShots[1].ball_speed_mph, 111.8);
  assert.equal(persistedShots[1].smash_factor, 1.329);
  assert.equal(persistedShots[1].spin_rate_rpm, 7600);
  assert.equal(persistedShots[1].launch_angle_deg, 18.4);
  assert.equal(persistedShots[1].attack_angle_deg, -5.4);
  assert.equal(persistedShots[1].club_path_deg, -0.9);
  assert.equal(persistedShots[1].face_angle_deg, 0.2);
  assert.equal(persistedShots[1].face_to_path_deg, 1.1);
  assert.equal(persistedShots[1].land_angle_deg, 49.2);
  assert.equal(persistedShots[1].carry_side_yds, -3); // -9.0 ft / 3 = -3.0 yds
  assert.equal(persistedShots[1].impact_offset_mm, -1.5);
  assert.equal(persistedShots[1].impact_height_mm, 2);
  assert.equal(persistedShots[1].low_point_distance_in, -0.8);
  assert.equal(persistedShots[1].tempo_3_to_1, 2.95);
  assert.equal(persistedShots[1].mat_fat_risk, "mat_forgiven_heavy");
});
