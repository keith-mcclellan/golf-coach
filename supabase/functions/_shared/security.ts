// Pure Web Standard security, JWT verification, SSRF defense, sanitization,
// streaming size limits, and ITU-T T.81 binary JPEG EXIF/UltraHDR stripping.
// Runs identically in Node 26 (native type-stripping) and Deno (Supabase Edge).

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_BASE64_IMAGE_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 128;

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

const ALLOWED_TRACKMAN_HOSTS = new Set([
  "web-dynamic-reports.trackmangolf.com",
  "golf-player-activities.trackmangolf.com",
  "reports.trackmangolf.com",
  "portal.trackmangolf.com",
  "mytrackman.com",
  "www.mytrackman.com",
]);

export interface TrackManShareRef {
  kind: "report" | "activity";
  id: string;
}

export interface VerifiedUser {
  sub: string;
  email?: string;
  clientId?: string;
  isOAuthClient: boolean;
  rawToken: string;
  claims: Record<string, unknown>;
}

export interface JwksCacheEntry {
  keys: JsonWebKey[];
  fetchedAtMs: number;
}

export interface VerifyJwtOptions {
  jwksUrl: string;
  expectedIssuer?: string;
  allowedOAuthClientIds?: string[];
  allowedUserEmails?: string[];
  fetchImpl?: typeof fetch;
  nowMs?: number;
  minRemainingSec?: number;
  jwksCache?: Map<string, JwksCacheEntry>;
}

export class AuthError extends Error {
  readonly status: 401 | 403;
  readonly code: string;

  constructor(status: 401 | 403, code: string, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

const DEFAULT_JWKS_CACHE = new Map<string, JwksCacheEntry>();
const JWKS_TTL_MS = 5 * 60 * 1000;

export function assertUuid(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a valid UUID string`);
  }
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new Error(`${fieldName} must be a valid UUID`);
  }
  return trimmed.toLowerCase();
}

export function base64UrlDecode(segment: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new AuthError(401, "invalid_token", "Malformed base64url segment");
  }
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (segment.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64Bytes(input: string): Uint8Array {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Base64 image payload must be a non-empty string");
  }
  const withoutPrefix = input.replace(/^data:[^;]+;base64,/i, "");
  // Enforce encoded length limit BEFORE regex stripping or atob() allocation
  if (withoutPrefix.length > MAX_BASE64_IMAGE_CHARS + 1024) {
    throw new Error(
      `Base64 image payload exceeds maximum allowed size (${MAX_IMAGE_BYTES} bytes decoded)`,
    );
  }
  const cleaned = withoutPrefix.replace(/\s+/g, "");
  if (cleaned.length === 0 || cleaned.length > MAX_BASE64_IMAGE_CHARS) {
    throw new Error(
      `Base64 image payload exceeds maximum allowed size (${MAX_IMAGE_BYTES} bytes decoded)`,
    );
  }
  const binary = atob(cleaned);
  if (binary.length > MAX_IMAGE_BYTES) {
    throw new Error(`Decoded image payload exceeds maximum allowed size (${MAX_IMAGE_BYTES} bytes)`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function readJsonWithByteLimit(
  source: Request | Response,
  maxBytes: number,
): Promise<unknown> {
  const contentLengthHeader = source.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(`Payload exceeds maximum size of ${maxBytes} bytes`);
    }
  }

  let rawBytes: Uint8Array;
  if (source.body) {
    const reader = source.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new PayloadTooLargeError(`Payload exceeds maximum size of ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    rawBytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      rawBytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    const buf = await source.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new PayloadTooLargeError(`Payload exceeds maximum size of ${maxBytes} bytes`);
    }
    rawBytes = new Uint8Array(buf);
  }

  const text = new TextDecoder().decode(rawBytes);
  return JSON.parse(text);
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function fetchJwksKeys(
  jwksUrl: string,
  fetchImpl: typeof fetch,
  cache: Map<string, JwksCacheEntry>,
  nowMs: number,
  forceRefresh: boolean,
): Promise<{ keys: JsonWebKey[]; fromCache: boolean }> {
  const cached = cache.get(jwksUrl);
  if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < JWKS_TTL_MS) {
    return { keys: cached.keys, fromCache: true };
  }

  const res = await fetchImpl(jwksUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
  });
  if (!res.ok) {
    throw new AuthError(401, "jwks_unavailable", `Unable to fetch JWKS (${res.status})`);
  }

  const data = (await res.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(data?.keys) || data.keys.length === 0) {
    throw new AuthError(401, "jwks_empty", "JWKS response contains no signing keys");
  }

  cache.set(jwksUrl, { keys: data.keys, fetchedAtMs: nowMs });
  return { keys: data.keys, fromCache: false };
}

function selectEcP256Jwk(keys: JsonWebKey[], kid?: string): JsonWebKey | undefined {
  const candidates = keys.filter(
    (k) =>
      k.kty === "EC" &&
      k.crv === "P-256" &&
      typeof k.x === "string" &&
      typeof k.y === "string" &&
      (k.use === undefined || k.use === "sig"),
  );
  if (kid) {
    return candidates.find((k) => (k as Record<string, unknown>).kid === kid);
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

export async function verifySupabaseJwt(
  token: string,
  options: VerifyJwtOptions,
): Promise<VerifiedUser> {
  const trimmed = token.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3) {
    throw new AuthError(401, "invalid_token", "JWT must contain 3 segments");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let sigBytes: Uint8Array;

  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
    sigBytes = base64UrlDecode(sigB64);
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(401, "invalid_token", "Malformed JWT JSON or signature encoding");
  }

  if (header.alg !== "ES256") {
    throw new AuthError(401, "unsupported_alg", "Only ES256 JWT signatures are accepted");
  }

  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new AuthError(401, "token_expired", "JWT has expired");
  }
  const minRemainingSec = options.minRemainingSec ?? 0;
  if (minRemainingSec > 0 && payload.exp - nowSec < minRemainingSec) {
    throw new AuthError(401, "token_expired", "JWT expires too soon");
  }
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 5) {
    throw new AuthError(401, "token_not_active", "JWT is not yet valid");
  }
  if (typeof payload.sub !== "string" || payload.sub.trim() === "") {
    throw new AuthError(401, "missing_sub", "JWT missing required subject claim");
  }
  if (options.expectedIssuer && payload.iss !== options.expectedIssuer) {
    throw new AuthError(401, "invalid_issuer", "JWT issuer mismatch");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const cache = options.jwksCache ??
    (options.fetchImpl ? new Map<string, JwksCacheEntry>() : DEFAULT_JWKS_CACHE);
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  let fetched = await fetchJwksKeys(options.jwksUrl, fetchImpl, cache, nowMs, false);
  let jwk = selectEcP256Jwk(fetched.keys, kid);
  if (!jwk && fetched.fromCache) {
    fetched = await fetchJwksKeys(options.jwksUrl, fetchImpl, cache, nowMs, true);
    jwk = selectEcP256Jwk(fetched.keys, kid);
  }
  if (!jwk) {
    throw new AuthError(401, "unknown_key", "Matching ES256 JWK not found in JWKS");
  }

  // Strip extra JWK properties to strictly { kty, crv, x, y } before importKey
  const verifyWithJwk = async (candidateJwk: JsonWebKey): Promise<boolean> => {
    const minimalPublicJwk: JsonWebKey = {
      kty: candidateJwk.kty,
      crv: candidateJwk.crv,
      x: candidateJwk.x,
      y: candidateJwk.y,
    };
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      minimalPublicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const signingInputBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      sigBytes as BufferSource,
      signingInputBytes,
    );
  };

  let validSig = await verifyWithJwk(jwk);
  if (!validSig && fetched.fromCache) {
    const refreshed = await fetchJwksKeys(options.jwksUrl, fetchImpl, cache, nowMs, true);
    const refreshedJwk = selectEcP256Jwk(refreshed.keys, kid);
    if (refreshedJwk) {
      validSig = await verifyWithJwk(refreshedJwk);
    }
  }
  if (!validSig) {
    throw new AuthError(401, "invalid_signature", "JWT cryptographic signature verification failed");
  }

  const clientId = typeof payload.client_id === "string" && payload.client_id.trim() !== ""
    ? payload.client_id.trim()
    : undefined;
  const email = typeof payload.email === "string" && payload.email.trim() !== ""
    ? payload.email.trim().toLowerCase()
    : undefined;

  if (
    clientId !== undefined &&
    options.allowedOAuthClientIds &&
    options.allowedOAuthClientIds.length > 0 &&
    !options.allowedOAuthClientIds.includes(clientId)
  ) {
    throw new AuthError(403, "oauth_client_not_allowed", `OAuth client "${clientId}" is not allowlisted`);
  }

  if (options.allowedUserEmails && options.allowedUserEmails.length > 0) {
    const normalizedAllowlist = options.allowedUserEmails.map((e) => e.trim().toLowerCase());
    if (!email || !normalizedAllowlist.includes(email)) {
      throw new AuthError(403, "user_email_not_allowed", "Authenticated user email is not allowlisted");
    }
  }

  return {
    sub: payload.sub.trim(),
    email,
    clientId,
    isOAuthClient: clientId !== undefined,
    rawToken: trimmed,
    claims: payload,
  };
}

export function extractTrackManReportId(input: string): TrackManShareRef {
  if (typeof input !== "string") {
    throw new Error("TrackMan report reference must be a string");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new Error("TrackMan report reference is empty or exceeds maximum length");
  }

  if (UUID_REGEX.test(trimmed)) {
    return { kind: "report", id: trimmed.toLowerCase() };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid TrackMan share URL or report UUID");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("TrackMan share URL must use https://");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    throw new Error("TrackMan share URL must not contain credentials or custom ports");
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_TRACKMAN_HOSTS.has(host)) {
    throw new Error(`Untrusted host "${host}": only official TrackMan hosts are permitted`);
  }

  const reportParam = parsed.searchParams.get("r")?.trim();
  if (reportParam && UUID_REGEX.test(reportParam)) {
    return { kind: "report", id: reportParam.toLowerCase() };
  }

  const activityParam = parsed.searchParams.get("a")?.trim();
  if (activityParam && UUID_REGEX.test(activityParam)) {
    return { kind: "activity", id: activityParam.toLowerCase() };
  }

  throw new Error("TrackMan share URL must contain a valid UUID in ?r= or ?a=");
}

export function validateYouTubeVideoId(videoId: string): string {
  if (typeof videoId !== "string") {
    throw new Error("YouTube video_id must be a string");
  }
  const trimmed = videoId.trim();
  if (!YOUTUBE_ID_REGEX.test(trimmed)) {
    throw new Error("Invalid YouTube video_id: expected exactly 11 URL-safe characters");
  }
  return trimmed;
}

function stripMarkdownLinksAndImagesOnce(input: string): string {
  let out = "";
  let i = 0;

  while (i < input.length) {
    const isImage = input[i] === "!" && input[i + 1] === "[";
    const isLink = input[i] === "[";
    if (!isImage && !isLink) {
      out += input[i];
      i += 1;
      continue;
    }

    const bracketStart = isImage ? i + 1 : i;
    let b = bracketStart + 1;
    let bracketDepth = 1;
    while (b < input.length && bracketDepth > 0) {
      if (input[b] === "\\" && b + 1 < input.length) {
        b += 2;
        continue;
      }
      if (input[b] === "[") bracketDepth += 1;
      else if (input[b] === "]") bracketDepth -= 1;
      b += 1;
    }

    if (bracketDepth !== 0) {
      out += input[i];
      i += 1;
      continue;
    }

    const bracketEnd = b - 1;
    const label = input.slice(bracketStart + 1, bracketEnd);
    const nextChar = input[bracketEnd + 1];

    // Inline Markdown link/image: !?[label](url-with-arbitrary-balanced-parens)
    if (nextChar === "(") {
      let p = bracketEnd + 2;
      let parenDepth = 1;
      while (p < input.length && parenDepth > 0) {
        if (input[p] === "\\" && p + 1 < input.length) {
          p += 2;
          continue;
        }
        if (input[p] === "(") parenDepth += 1;
        else if (input[p] === ")") parenDepth -= 1;
        p += 1;
      }
      if (parenDepth === 0) {
        out += isImage ? " " : label;
        i = p;
        continue;
      }
    }

    // Reference-style Markdown link/image: !?[label][ref]
    if (nextChar === "[") {
      let r = bracketEnd + 2;
      let refDepth = 1;
      while (r < input.length && refDepth > 0) {
        if (input[r] === "\\" && r + 1 < input.length) {
          r += 2;
          continue;
        }
        if (input[r] === "[") refDepth += 1;
        else if (input[r] === "]") refDepth -= 1;
        r += 1;
      }
      if (refDepth === 0) {
        out += isImage ? " " : label;
        i = r;
        continue;
      }
    }

    out += input[i];
    i += 1;
  }

  return out;
}

export function sanitizeExternalText(input: string, maxLen = 500): string {
  if (typeof input !== "string") return "";
  let text = input;

  // Strip <script>...</script> and <style>...</style> blocks iteratively
  for (let i = 0; i < 8; i += 1) {
    const prev = text;
    text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
    text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
    if (text === prev) break;
  }

  // Strip Markdown reference-link definitions before collapsing newlines
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, " ");

  // Iteratively strip nested inline/reference Markdown images & links with arbitrary balanced parens
  for (let i = 0; i < 10; i += 1) {
    const prev = text;
    text = stripMarkdownLinksAndImagesOnce(text);
    if (text === prev) break;
  }

  // Strip HTML/XML tags and all remaining raw angle brackets so envelope breakout is impossible
  text = text.replace(/<[^>]*>/g, " ");
  text = text.replace(/[<>]/g, " ");

  // Strip ASCII control characters
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");

  // Collapse whitespace cleanly
  text = text.replace(/\s+/g, " ").trim();
  if (maxLen > 0 && text.length > maxLen) {
    text = text.slice(0, maxLen).trimEnd();
  }
  return text;
}

export function wrapUntrustedData(
  content: string,
  source = "external",
  maxLen = 1000,
): string {
  const safeSource = source.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64) || "external";
  const safeBody = sanitizeExternalText(content, maxLen);
  return `<untrusted_external_data source="${safeSource}">${safeBody}</untrusted_external_data>`;
}

/**
 * Pure binary ITU-T T.81 JPEG metadata & UltraHDR/MPF stripper (SEC-04):
 * - Strips APP1 (0xFFE1 EXIF/GPS/XMP), APP2 (0xFFE2 MPF/UltraHDR/ICC),
 *   APP13 (0xFFED IPTC), and COM (0xFFFE) segments (including between progressive scans).
 * - Scans FORWARD through SOS entropy-coded scan streams (respecting byte-stuffed
 *   0xFF 0x00, 0xFF 0xFF padding, and RST0..RST7 markers).
 * - Stops at the FIRST true EOI (0xFFD9), discarding any appended secondary
 *   UltraHDR/MPF JPEG or trailing EXIF payload.
 */
export function stripJpegExif(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("JPEG payload must be a Uint8Array");
  }
  if (bytes.length < 4 || bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`JPEG payload size out of bounds (must be 4..${MAX_IMAGE_BYTES} bytes)`);
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("Invalid JPEG header: missing SOI marker 0xFFD8");
  }

  const STRIP_MARKERS = new Set([
    0xe1, // APP1 (EXIF, GPS, XMP)
    0xe2, // APP2 (MPF / UltraHDR / extended metadata)
    0xed, // APP13 (IPTC / Photoshop metadata)
    0xfe, // COM (Text comments)
  ]);

  const chunks: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let sawEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error(`Corrupt JPEG structure at byte ${offset}: expected 0xFF marker prefix`);
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      throw new Error("Truncated JPEG marker");
    }

    const marker = bytes[offset];
    offset += 1;

    // First true EOI marker: emit and stop immediately (discards any trailing UltraHDR/MPF data)
    if (marker === 0xd9) {
      chunks.push(new Uint8Array([0xff, 0xd9]));
      sawEoi = true;
      break;
    }

    // Standalone markers with no length field (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      chunks.push(new Uint8Array([0xff, marker]));
      continue;
    }

    // Length-prefixed segment header
    if (offset + 2 > bytes.length) {
      throw new Error(`Truncated JPEG segment length for marker 0xFF${marker.toString(16)}`);
    }
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) {
      throw new Error(`Invalid JPEG segment length ${segLen} for marker 0xFF${marker.toString(16)}`);
    }

    // SOS (Start of Scan): emit SOS header, then forward-scan entropy-coded data to next real marker
    if (marker === 0xda) {
      chunks.push(new Uint8Array([0xff, 0xda]));
      chunks.push(bytes.subarray(offset, offset + segLen));
      offset += segLen;

      const scanStart = offset;
      let foundNextMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        if (offset + 1 >= bytes.length) {
          throw new Error("Truncated JPEG entropy scan stream");
        }
        const nextByte = bytes[offset + 1];
        if (nextByte === 0x00) {
          // Byte-stuffed literal 0xFF inside entropy data
          offset += 2;
          continue;
        }
        if (nextByte === 0xff) {
          // Fill byte preceding marker
          offset += 1;
          continue;
        }
        if (nextByte >= 0xd0 && nextByte <= 0xd7) {
          // Restart marker RST0..RST7 inside scan stream
          offset += 2;
          continue;
        }
        // Found a real non-RST marker (e.g. 0xD9 EOI, next 0xDA scan, 0xC4 DHT, or inter-scan APP1/APP2)
        chunks.push(bytes.subarray(scanStart, offset));
        foundNextMarker = true;
        break;
      }

      if (!foundNextMarker) {
        throw new Error("Invalid JPEG: missing marker after SOS entropy scan stream");
      }
      continue;
    }

    if (!STRIP_MARKERS.has(marker)) {
      chunks.push(new Uint8Array([0xff, marker]));
      chunks.push(bytes.subarray(offset, offset + segLen));
    }

    offset += segLen;
  }

  if (!sawEoi) {
    throw new Error("Invalid JPEG: reached end of stream without EOI marker 0xFFD9");
  }

  let totalLen = 0;
  for (const chunk of chunks) {
    totalLen += chunk.length;
  }
  const output = new Uint8Array(totalLen);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}
