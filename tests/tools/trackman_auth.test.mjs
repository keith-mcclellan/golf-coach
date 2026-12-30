import test from "node:test";
import assert from "node:assert/strict";

function makeFakeJwt(payload) {
  const b64 = (obj) =>
    Buffer.from(JSON.stringify(obj))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.fake_sig_segment_1234567890`;
}

test("parseJwtMeta and isTokenValid enforce JWT structure and expiry headroom without leaking token", async () => {
  const { parseJwtMeta, isTokenValid, formatSafeStatus } = await import(
    "../../tools/trackman_auth.mjs"
  );

  const nowMs = Date.parse("2026-12-30T12:00:00Z");
  const validTok = makeFakeJwt({
    iss: "https://login.trackmangolf.com",
    iat: Math.floor(nowMs / 1000) - 60,
    exp: Math.floor(nowMs / 1000) + 7 * 24 * 3600,
  });
  const soonExpiringTok = makeFakeJwt({
    exp: Math.floor(nowMs / 1000) + 120,
  });
  const expiredTok = makeFakeJwt({
    exp: Math.floor(nowMs / 1000) - 10,
  });

  const meta = parseJwtMeta(validTok);
  assert.ok(meta);
  assert.equal(meta.expSec, Math.floor(nowMs / 1000) + 7 * 24 * 3600);
  assert.equal(isTokenValid(validTok, { nowMs, minHeadroomSec: 600 }), true);
  assert.equal(isTokenValid(soonExpiringTok, { nowMs, minHeadroomSec: 600 }), false);
  assert.equal(isTokenValid(expiredTok, { nowMs, minHeadroomSec: 600 }), false);
  assert.equal(isTokenValid("not-a-jwt", { nowMs }), false);

  const safeStatus = formatSafeStatus(validTok, { nowMs, source: "keychain" });
  assert.equal(safeStatus.valid, true);
  assert.equal(safeStatus.source, "keychain");
  assert.equal(safeStatus.remaining_hours, 168);
  assert.equal(JSON.stringify(safeStatus).includes(validTok), false);
});

test("isTrackManGraphqlUrl accepts only HTTPS api.trackmangolf.com/graphql", async () => {
  const { isTrackManGraphqlUrl } = await import("../../tools/trackman_auth.mjs");

  assert.equal(isTrackManGraphqlUrl("https://api.trackmangolf.com/graphql"), true);
  assert.equal(isTrackManGraphqlUrl("https://api.trackmangolf.com/graphql?op=Me"), true);
  assert.equal(isTrackManGraphqlUrl("http://api.trackmangolf.com/graphql"), false);
  assert.equal(isTrackManGraphqlUrl("https://api.trackmangolf.com.evil.com/graphql"), false);
  assert.equal(isTrackManGraphqlUrl("https://portal.trackmangolf.com/graphql"), false);
  assert.equal(isTrackManGraphqlUrl("https://login.trackmangolf.com/connect/token"), false);
  assert.equal(isTrackManGraphqlUrl("not a url"), false);
});

test("TrackManCdpCapture captures Bearer JWT from both requestWillBeSent and requestWillBeSentExtraInfo while ignoring non-TrackMan hosts", async () => {
  const { createCdpTokenCapture } = await import("../../tools/trackman_auth.mjs");

  const nowMs = Date.parse("2026-12-30T12:00:00Z");
  const evilTok = makeFakeJwt({ exp: Math.floor(nowMs / 1000) + 3600, sub: "evil" });
  const expiredTok = makeFakeJwt({ exp: Math.floor(nowMs / 1000) - 60, sub: "expired" });
  const realTok = makeFakeJwt({ exp: Math.floor(nowMs / 1000) + 604800, sub: "real" });

  // Case 1: direct header in Network.requestWillBeSent
  const cap1 = createCdpTokenCapture({ nowMs });
  assert.equal(
    cap1.handleCdpEvent("Network.requestWillBeSent", {
      requestId: "req-evil",
      request: {
        url: "https://api.trackmangolf.com.evil.com/graphql",
        headers: { Authorization: `Bearer ${evilTok}` },
      },
    }),
    null,
  );
  assert.equal(
    cap1.handleCdpEvent("Network.requestWillBeSent", {
      requestId: "req-expired",
      request: {
        url: "https://api.trackmangolf.com/graphql",
        headers: { authorization: `Bearer ${expiredTok}` },
      },
    }),
    null,
  );
  assert.equal(
    cap1.handleCdpEvent("Network.requestWillBeSent", {
      requestId: "req-real",
      request: {
        url: "https://api.trackmangolf.com/graphql",
        headers: { authorization: `Bearer ${realTok}` },
      },
    }),
    realTok,
  );

  // Case 2: URL seen in requestWillBeSent without Authorization, header arrives in ExtraInfo!
  const cap2 = createCdpTokenCapture({ nowMs });
  assert.equal(
    cap2.handleCdpEvent("Network.requestWillBeSent", {
      requestId: "req-split",
      request: {
        url: "https://api.trackmangolf.com/graphql",
        headers: { "Content-Type": "application/json" },
      },
    }),
    null,
  );
  assert.equal(
    cap2.handleCdpEvent("Network.requestWillBeSentExtraInfo", {
      requestId: "req-split",
      headers: { Authorization: `Bearer ${realTok}` },
    }),
    realTok,
  );
});

test("buildKeychainAddStdin encodes token safely via stdin rather than argv", async () => {
  const { buildKeychainAddStdin, KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT } = await import(
    "../../tools/trackman_auth.mjs"
  );

  const tok = makeFakeJwt({ exp: 1800000000 });
  const script = buildKeychainAddStdin(tok);
  assert.match(script, /^add-generic-password -U -s /);
  assert.ok(script.includes(KEYCHAIN_SERVICE));
  assert.ok(script.includes(KEYCHAIN_ACCOUNT));
  assert.ok(script.includes(tok));
  assert.equal(script.endsWith("\n"), true);

  assert.throws(() => buildKeychainAddStdin("bad\nnewline"), /Invalid token characters/);
});
