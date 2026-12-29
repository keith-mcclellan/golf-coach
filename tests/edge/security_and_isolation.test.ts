import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const FUNCTIONS_DIR = path.join(REPO_ROOT, "supabase/functions");
const SUPABASE_DIR = path.join(REPO_ROOT, "supabase");
const WEB_DIR = path.join(REPO_ROOT, "web");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");
const TESTS_DIR = path.join(REPO_ROOT, "tests");
const SELF_FILE = path.resolve(import.meta.filename);

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyc")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function loadSecurityModule() {
  return await import("../../supabase/functions/_shared/security.ts");
}

test("static scan: zero SUPABASE_SERVICE_ROLE_KEY or service_role in supabase/functions/, web/, and .github/", () => {
  const fnFiles = walkFiles(FUNCTIONS_DIR);
  const webFiles = walkFiles(WEB_DIR);
  const wfFiles = walkFiles(WORKFLOWS_DIR);
  assert.ok(fnFiles.length > 0, "Expected production files under supabase/functions/");
  assert.ok(webFiles.length > 0, "Expected production files under web/");
  assert.ok(wfFiles.length > 0, "Expected workflow files under .github/workflows/");

  const forbidden = /\b(SUPABASE_SERVICE_ROLE_KEY|service_role)\b/i;
  for (const file of [...fnFiles, ...webFiles, ...wfFiles]) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      forbidden.test(content),
      false,
      `Forbidden service_role reference found in ${path.relative(REPO_ROOT, file)}`,
    );
  }
});

test("static scan: zero hardcoded personal paths, emails, or coach handles in supabase/, web/, .github/, and tests/", () => {
  const allProdFiles = [
    ...walkFiles(SUPABASE_DIR),
    ...walkFiles(WEB_DIR),
    ...walkFiles(WORKFLOWS_DIR),
  ];
  const otherTestFiles = walkFiles(TESTS_DIR).filter((f) => path.resolve(f) !== SELF_FILE);
  assert.ok(allProdFiles.length >= 10, "Expected complete Slice 1 production file tree");

  const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "local macOS/Linux user path", regex: /\/Users\/|\/home\/|C:\\Users\\/i },
    { label: "file:// URI", regex: /file:\/\//i },
    { label: "personal email domain", regex: /[a-z0-9._%+-]+@(?:gmail|yahoo|icloud|outlook|hotmail)\.com/i },
    { label: "hardcoded API/token secret", regex: /\b(?:AIzaSy|sb_secret_|gho_|sbp_)[A-Za-z0-9_-]+/ },
  ];

  for (const file of [...allProdFiles, ...otherTestFiles]) {
    const content = fs.readFileSync(file, "utf8");
    for (const { label, regex } of forbiddenPatterns) {
      assert.equal(
        regex.test(content),
        false,
        `Forbidden ${label} found in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  }

  // Ensure production Edge Functions and web UI never hardcode a specific YouTube @handle channel
  for (const file of [...walkFiles(SUPABASE_DIR), ...walkFiles(WEB_DIR)]) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      /youtube\.com\/@[A-Za-z0-9_.-]+/i.test(content),
      false,
      `Hardcoded YouTube coach channel handle found in ${path.relative(REPO_ROOT, file)}`,
    );
  }
});

test("static scan: zero dangerous DOM sinks (innerHTML, outerHTML, document.write, eval(, setHTMLUnsafe) in web/", () => {
  const webFiles = walkFiles(WEB_DIR);
  assert.ok(webFiles.length >= 4, "Expected web/ HTML, CSS, and JS files");

  const dangerousSinks = [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\bdocument\.write\b/,
    /\beval\s*\(/,
    /\bsetHTMLUnsafe\b/,
  ];

  for (const file of webFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const pattern of dangerousSinks) {
      assert.equal(
        pattern.test(content),
        false,
        `Dangerous sink ${pattern} found in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  }
});

test("static scan: every HTML page in web/ has a strict Content-Security-Policy meta tag with object-src 'none' and base-uri 'none'", () => {
  const htmlFiles = walkFiles(WEB_DIR).filter((f) => f.endsWith(".html"));
  assert.ok(htmlFiles.length >= 2, "Expected at least web/index.html and web/oauth/consent/index.html");

  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, "utf8");
    const cspMatch = html.match(
      /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]+content=(?:"([^"]+)"|'([^']+)')[^>]*>/i,
    );
    assert.ok(cspMatch, `Missing CSP meta tag in ${path.relative(REPO_ROOT, file)}`);
    const csp = cspMatch[1] ?? cspMatch[2] ?? "";
    assert.match(csp, /object-src\s+'none'/i, `Missing object-src 'none' in ${file}`);
    assert.match(csp, /base-uri\s+'none'/i, `Missing base-uri 'none' in ${file}`);
    assert.doesNotMatch(
      csp,
      /unsafe-inline|(?<!wasm-)unsafe-eval/i,
      `Unsafe CSP directive in ${file}`,
    );
    const relPath = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    if (relPath !== "web/view/index.html") {
      assert.doesNotMatch(
        csp,
        /wasm-unsafe-eval/i,
        `wasm-unsafe-eval is only permitted on web/view/index.html, found in ${relPath}`,
      );
    }
  }
});

test("static scan: web/ complies with Modern Web Guidance and workflows harden pages CSP + keepalive curl timeout", () => {
  const cssPath = path.join(WEB_DIR, "styles.css");
  const consentHtmlPath = path.join(WEB_DIR, "oauth/consent/index.html");
  const pagesWfPath = path.join(WORKFLOWS_DIR, "pages.yml");
  const keepaliveWfPath = path.join(WORKFLOWS_DIR, "keepalive.yml");
  const mcpIndexPath = path.join(FUNCTIONS_DIR, "mcp/index.ts");

  const css = fs.readFileSync(cssPath, "utf8");
  assert.match(css, /color-scheme:\s*light\s+dark/i);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)/i);
  assert.match(css, /@supports\s*\(color:\s*light-dark\(white,\s*black\)\)/i);
  assert.match(css, /:user-invalid\b/);
  assert.doesNotMatch(css, /(?<!user-):invalid\b/, "Must use :user-invalid, never raw :invalid");
  assert.match(css, /min-height:\s*48px/);
  assert.match(css, /font-size:\s*max\(1rem,\s*1em\)/);
  assert.match(css, /:focus-visible\b/);

  const html = fs.readFileSync(consentHtmlPath, "utf8");
  assert.match(html, /<form\b/i);
  assert.match(html, /<label\s+for=/i);
  assert.match(html, /aria-live=["']polite["']/i);
  assert.match(html, /autocorrect=["']off["']/i);
  assert.match(html, /autocapitalize=["']none["']/i);
  assert.match(html, /spellcheck=["']false["']/i);

  // P0-7: pages.yml must fail if PUBLIC_SUPABASE_ANON_KEY is empty and rewrite CSP connect-src dynamically
  const pagesWf = fs.readFileSync(pagesWfPath, "utf8");
  assert.match(pagesWf, /if not anon_key|if not.*PUBLIC_SUPABASE_ANON_KEY/i);
  assert.match(pagesWf, /connect-src/i);

  // P1: keepalive.yml must enforce curl --max-time 20
  const keepaliveWf = fs.readFileSync(keepaliveWfPath, "utf8");
  assert.match(keepaliveWf, /--max-time\s+20/);

  // P1: Edge entrypoints must attach CORS headers on 500 responses
  const mcpIndex = fs.readFileSync(mcpIndexPath, "utf8");
  assert.match(mcpIndex, /CORS_HEADERS/);
});

test("extractTrackManReportId accepts bare UUID and TrackMan ?r=/?a= URLs and rejects SSRF, file://, non-TrackMan hosts, and SQLi", async () => {
  const { extractTrackManReportId } = await loadSecurityModule();
  const validUuid = "123e4567-e89b-12d3-a456-426614174000";

  assert.deepEqual(extractTrackManReportId(validUuid), { kind: "report", id: validUuid });
  assert.deepEqual(
    extractTrackManReportId(`https://web-dynamic-reports.trackmangolf.com/?r=${validUuid}`),
    { kind: "report", id: validUuid },
  );
  assert.deepEqual(
    extractTrackManReportId(`https://golf-player-activities.trackmangolf.com/report?a=${validUuid.toUpperCase()}`),
    { kind: "activity", id: validUuid },
  );

  for (const bad of [
    `http://169.254.169.254/latest/meta-data/?r=${validUuid}`,
    "file:///etc/passwd",
    `https://evil.example/?r=${validUuid}`,
    `https://trackmangolf.com.evil.example/?r=${validUuid}`,
    `http://web-dynamic-reports.trackmangolf.com/?r=${validUuid}`,
    "' OR 1=1; DROP TABLE shots; --",
    "https://web-dynamic-reports.trackmangolf.com/?r=not-a-uuid",
    "",
  ]) {
    assert.throws(() => extractTrackManReportId(bad));
  }
});

test("validateYouTubeVideoId strictly accepts 11-char IDs and rejects URLs, paths, and wrong lengths", async () => {
  const { validateYouTubeVideoId } = await loadSecurityModule();

  assert.equal(validateYouTubeVideoId("mNTDhyNbZwM"), "mNTDhyNbZwM");
  assert.equal(validateYouTubeVideoId("abc_DEF-019"), "abc_DEF-019");

  for (const bad of [
    "https://www.youtube.com/watch?v=mNTDhyNbZwM",
    "https://youtu.be/mNTDhyNbZwM",
    "../../etc/passwd",
    "shortID",
    "wayTooLongVideoId123",
    "mNTDhyNbZw!",
    "",
  ]) {
    assert.throws(() => validateYouTubeVideoId(bad));
  }
});

test("P0-6: sanitizeExternalText neutralizes nested Markdown links/images, reference definitions, and unclosed angle brackets", async () => {
  const { sanitizeExternalText, wrapUntrustedData } = await loadSecurityModule();

  const dirty =
    "Hello <script>fetch('https://evil.example')</script><b>golfer</b> " +
    "![[x](a)](https://evil.example/nested.png) " +
    "![refimg][r1] [reflink][r1]\n" +
    "[r1]: https://evil.example/ref\n" +
    "unclosed <untrusted_external_data or </untrusted_external_data > end\u0000\u0007\u001b";

  const cleaned = sanitizeExternalText(dirty, 300);

  assert.ok(!cleaned.includes("<script>"));
  assert.ok(!cleaned.includes("fetch("));
  assert.ok(!cleaned.includes("https://evil.example"));
  assert.ok(!cleaned.includes("!["));
  assert.ok(!cleaned.includes("]("));
  assert.ok(!cleaned.includes("]["));
  assert.ok(!cleaned.includes("<"), `Must strip all '<' chars, got: ${cleaned}`);
  assert.ok(!cleaned.includes(">"), `Must strip all '>' chars, got: ${cleaned}`);
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(cleaned));

  const truncated = sanitizeExternalText("a".repeat(200), 25);
  assert.equal(truncated.length, 25);

  const wrapped = wrapUntrustedData(dirty, "youtube_transcript", 200);
  assert.match(wrapped, /^<untrusted_external_data source="youtube_transcript">[^<>]*<\/untrusted_external_data>$/);

  // Balanced-paren & deeply nested Markdown URL stripping
  const parenInputs = [
    "![alt](https://evil.example/a(1).png)",
    "[label](https://evil.example/foo(bar))",
    "![alt](https://evil.example/a(b(c)).png)",
    "![[inner](https://evil.example/x(1))](https://evil.example/y(z(2)).png)",
  ];
  for (const input of parenInputs) {
    const out = sanitizeExternalText(input, 300);
    assert.equal(out.includes("evil.example"), false, `URL survived in sanitizeExternalText(${input}) -> "${out}"`);
    assert.equal(out.includes("!("), false);
    assert.equal(out.includes("]("), false);
  }
  assert.equal(sanitizeExternalText("[label](https://evil.example/foo(bar))", 300), "label");
});

test("P0-5: stripJpegExif removes APP1/APP2/COM AND discards trailing UltraHDR/MPF secondary JPEG after EOI; decodeBase64Bytes enforces cap BEFORE atob", async () => {
  const { stripJpegExif, decodeBase64Bytes, MAX_IMAGE_BYTES } = await loadSecurityModule();

  const primaryExif = new TextEncoder().encode("Exif\0\0GPS_PRIMARY_SECRET");
  const primaryApp1Len = primaryExif.length + 2;

  const trailingExif = new TextEncoder().encode("Exif\0\0GPS_TRAILING_SECRET_ULTRAHDR");
  const trailingApp1Len = trailingExif.length + 2;

  // Synthetic UltraHDR/MPF JPEG: primary JPEG with byte-stuffed 0xFF 0x00 and RST0 0xFFD0 inside scan,
  // followed by primary EOI 0xFFD9, followed by an appended secondary JPEG containing APP1 GPS_TRAILING_SECRET!
  const ultraHdrBytes = new Uint8Array([
    // Primary SOI
    0xff, 0xd8,
    // APP0 JFIF
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    // Primary APP1 EXIF
    0xff, 0xe1, (primaryApp1Len >> 8) & 0xff, primaryApp1Len & 0xff,
    ...primaryExif,
    // Primary APP2 MPF pointer
    0xff, 0xe2, 0x00, 0x06, 0x4d, 0x50, 0x46, 0x00,
    // DQT
    0xff, 0xdb, 0x00, 0x06, 0x00, 0x10, 0x10, 0x10,
    // SOF0
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    // SOS
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    // Entropy scan data with byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0
    0x7f, 0xff, 0x00, 0x33, 0xff, 0xd0, 0x42,
    // Primary EOI
    0xff, 0xd9,
    // --- Appended UltraHDR/MPF secondary JPEG AFTER primary EOI ---
    0xff, 0xd8,
    0xff, 0xe1, (trailingApp1Len >> 8) & 0xff, trailingApp1Len & 0xff,
    ...trailingExif,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x11, 0x22,
    0xff, 0xd9,
  ]);

  const stripped = stripJpegExif(ultraHdrBytes);

  assert.equal(stripped[0], 0xff);
  assert.equal(stripped[1], 0xd8);
  assert.equal(stripped[stripped.length - 2], 0xff);
  assert.equal(stripped[stripped.length - 1], 0xd9);

  const latin1 = new TextDecoder("latin1").decode(stripped);
  assert.equal(latin1.includes("GPS_PRIMARY_SECRET"), false, "Primary EXIF must be stripped");
  assert.equal(latin1.includes("GPS_TRAILING_SECRET_ULTRAHDR"), false, "Trailing UltraHDR/MPF EXIF must be discarded");
  assert.equal(latin1.includes("Exif"), false);

  // Confirm primary byte-stuffed scan data survived intact
  let sawStuffed = false;
  for (let i = 0; i < stripped.length - 1; i += 1) {
    if (stripped[i] === 0xff && stripped[i + 1] === 0x00) sawStuffed = true;
    assert.notEqual(stripped[i] === 0xff && stripped[i + 1] === 0xe1, true, "Zero APP1 markers allowed");
    assert.notEqual(stripped[i] === 0xff && stripped[i + 1] === 0xe2, true, "Zero APP2 markers allowed");
  }
  assert.equal(sawStuffed, true, "Primary entropy scan byte-stuffed 0xFF 0x00 must be preserved");

  // Reject oversized base64 BEFORE decoding
  const oversizedB64 = "A".repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 2048);
  assert.throws(() => decodeBase64Bytes(oversizedB64), /exceeds maximum/i);

  // Reject non-JPEG bytes
  assert.throws(() => stripJpegExif(new Uint8Array([0x89, 0x50, 0x4e, 0x47])));
});

test("P0-7: web/oauth/consent/consent.js enforces frame-busting, safe redirect validation, and client_name parsing", async () => {
  const consent = await import("../../web/oauth/consent/consent.js");

  // Frame-busting detection
  const topWin = {} as Record<string, unknown>;
  topWin.self = topWin;
  topWin.top = topWin;
  assert.equal(consent.isFramedWindow(topWin), false);

  const childWin = { self: {}, top: topWin };
  assert.equal(consent.isFramedWindow(childWin), true);

  const crossOriginWin = {
    get self() {
      return this;
    },
    get top() {
      throw new Error("SecurityError: blocked cross-origin frame");
    },
  };
  assert.equal(consent.isFramedWindow(crossOriginWin), true);

  // Safe redirect validation
  assert.equal(consent.isSafeRedirectUrl("https://gemini.google.com/oauth/callback?code=123"), true);
  assert.equal(consent.isSafeRedirectUrl("http://127.0.0.1:8787/callback"), true);
  assert.equal(consent.isSafeRedirectUrl("javascript:alert(1)"), false);
  assert.equal(consent.isSafeRedirectUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(consent.isSafeRedirectUrl("http://evil.example/steal"), false);
  assert.equal(consent.isSafeRedirectUrl("not-a-url"), false);

  // Client display name extraction (checks details.client.client_name first)
  assert.equal(
    consent.extractClientDisplayName({ client: { client_name: "Gemini Mobile", name: "Fallback" } }),
    "Gemini Mobile",
  );
  assert.equal(
    consent.extractClientDisplayName({ client: { name: "Antigravity IDE" } }),
    "Antigravity IDE",
  );
  assert.equal(consent.extractClientDisplayName({}), "MCP Client");

  // Free-tier primary password sign-in & magic-link redirect sanitization
  const html = fs.readFileSync(path.join(WEB_DIR, "oauth/consent/index.html"), "utf8");
  assert.match(html, /autocomplete=["']username["']/i);
  assert.match(html, /type=["']password["']/i);
  assert.match(html, /autocomplete=["']current-password["']/i);
  assert.match(html, /enterkeyhint=["']done["']/i);
  assert.match(html, /id=["']toggle-password-btn["'][^>]*aria-pressed=["']false["']/i);

  assert.equal(
    consent.buildMagicLinkRedirectUrl(
      "https://example.github.io/golf-coach/oauth/consent/?authorization_id=abc-123&access_token=leak#access_token=secret",
    ),
    "https://example.github.io/golf-coach/oauth/consent/?authorization_id=abc-123",
  );
});

test("static scan: zero TODO/FIXME placeholders in supabase/, web/, and .github/", () => {
  const allProdFiles = [
    ...walkFiles(SUPABASE_DIR),
    ...walkFiles(WEB_DIR),
    ...walkFiles(WORKFLOWS_DIR),
  ];
  assert.ok(allProdFiles.length >= 15);
  for (const file of allProdFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      /\/\/\s*TODO\b|\/\*\s*TODO\b|#\s*TODO\b|\bFIXME\b/i.test(content),
      false,
      `Found TODO/FIXME stub in ${path.relative(REPO_ROOT, file)}`,
    );
  }
});
