# Holistic Golf Coach — Architecture & Specification Blueprint (v5.0 — Zero-GCP Supabase Edge MCP & Client-Side GPU Visual Studio)

> [!NOTE]
> **Status:** Design & Specification Blueprint **v5.0** — **100% Zero-GCP, Zero-Docker, \$0/month**, working 24/7 across **`gemini.google.com` (laptop), Gemini Mobile (Android phone), and Antigravity** with zero localhost tunnels. Built on **Supabase Free** (Auth/OAuth 2.1 + 12 RLS Postgres tables + Storage + 7-Tool Edge Functions MCP), **GitHub Pages/Actions** (`/oauth/consent`, `/matrix`, and live-verified **Client-Side WebGPU/Canvas Swing Visual Studio** `/view` + CI + 4-day keepalive), and **2 local zero-dep Python CLIs**.
> **Scope:** Public zero-PII repository architecture; personal fixtures, transcripts, and notes live strictly in gitignored `.local_archive/`.
> **Operating Cost:** **\$0/month** (Supabase Free + GitHub Pages/Actions Free — zero GCP billing or credit card required!).

---

## Phase 1: Clarify & Zero-GCP Agent-First Architecture

### 1.1 Product Vision & Core Division of Labor
Build a **general, self-customizing Holistic Golf Coach & Live Simulator Caddie platform** usable **24/7 on `gemini.google.com` (laptop), Gemini Mobile (Android phone in the simulator bay), and Antigravity** — supporting one golfer or a small group of golfers/league teammates with strict multi-user isolation.

> [!IMPORTANT]
> **Three Core Design Principles:**
> 1. **Agent Does the Coaching — Software Does Math, Pixels, Pre-Processing & Memory:** Never write brittle backend prose generators, regex myth linters, or voice-script formatters that duplicate what Gemini/Antigravity does better. Backend TypeScript/SQL computes **exact multi-shot statistics & physics** and enforces **longitudinal memory & RLS security**; your own browser's GPU renders **auto-leveled interactive visuals** straight off TrackMan's CDN; local CLIs handle **deterministic TrackMan & YouTube pre-processing**.
> 2. **Zero Personal Hardcoding:** Every coaching philosophy, distilled YouTube Coach Model, cue style, voice length, enabled module toggle (`putting_coach`, `live_caddie`, `mat_lie_auditor`), mental-game framework, club bag, mobility limit, facility-rep filter, and league rule is **stored strictly as per-user data in Supabase — NEVER hardcoded into code or prompts.**
> 3. **Zero Backend Video Compute:** Live-verified browser testing confirmed TrackMan's `getreport` API and Azure Blob MP4s return open CORS (`Access-Control-Allow-Origin: *`), allowing our static **GitHub Pages Visual Studio** to level frames, run `@mediapipe/tasks-vision` GPU Pose (`33/33` landmarks), scrub `0.25×` slow-mo natively, and upload `~450 KB` JPEGs straight to Supabase Storage — eliminating Cloud Run, Docker, and GCS completely!

### 1.2 Confirmed Technical Contracts & Empirical Ground Truth
All load-bearing contracts were **live-verified** before locking v5.0:

- **Supabase Cloud Free (`Confirmed Live` 2026 Limits — \$0/mo):**
  - **Edge Functions MCP (`Deno / TypeScript`):** Public trusted-TLS `StreamableHTTP` endpoint at `https://<project-ref>.supabase.co/functions/v1/mcp` (`256 MB` RAM, `2s` active CPU time [async I/O does not count], `150s` wall clock, `20 MB` CLI bundle). Hosts **all 7 coaching/data MCP tools** (`< 0.1s` active CPU, `< 2 MB` bundle) + 2 lightweight helper endpoints (`batch-import`, `keepalive`). Gateway sets `verify_jwt = false` so RFC 9728 `401` discovery reaches code; every tool validates the user's ES256 JWT and instantiates a per-request `SUPABASE_ANON_KEY` user-JWT client so RLS enforces isolation natively.
  - **PostgreSQL (`500 MB`):** 12 RLS-protected tables + native `tsvector` GIN full-text search (**\$0, zero vector DB**) + aggregated-only `team_links` RPC.
  - **Supabase Auth + Built-In OAuth 2.1 Server (`50k MAU`):** PKCE + `enable_signup = false` + `before_user_created` allowlist hook. Does **not** host a built-in consent UI → redirects cleanly to our static GitHub Pages `/oauth/consent`.
  - **Supabase Storage (`1 GB` storage + `5 GB/mo` egress + built-in Signed URLs):** Private `swing-visuals` bucket storing ONLY `~450 KB` rendered snapshot JPEGs and optional EXIF-stripped green-grid snaps (`~90 MB/mo` at 200 renders — zero raw MP4 storage!).
- **GitHub Pages + GitHub Actions (`Confirmed Live` 2026 Limits — \$0/mo):**
  - **Why GitHub Pages Is Required & High-Leverage:** Supabase Edge Functions rewrite `text/html → text/plain`, so static HTML must live on an external host. Hosting 3 clean static HTML/ES-module pages (zero React/Vite build pipeline!) on GitHub Pages gives us `/oauth/consent`, `/matrix`, **and** `/view` (our client-side GPU Swing Visual Studio + 2-click `/calibrate`).
  - **Live-Verified Browser CORS + MediaPipe Proof (`Confirmed Live` in Real Chrome):**
    - `POST golf-player-activities.trackmangolf.com/api/reports/getreport` (`Origin: https://example.github.io`): `HTTP 200` · `Access-Control-Allow-Origin: https://example.github.io` (`230 ms`).
    - `tmgolffiles.blob.core.windows.net` MP4 SAS URL: `OPTIONS` `HTTP 200` + `Range` `GET` `HTTP 206` · **`Access-Control-Allow-Origin: *`** (`236 ms` load, `154 ms` seek).
    - `<canvas>` `+3.0°` affine horizon leveling + `getImageData()` + `toDataURL('image/jpeg', 0.9)`: **PASSED** (zero CORS taint, `114 KB` JPEG).
    - `@mediapipe/tasks-vision` `PoseLandmarker` (`full`, `GPU` delegate): `479 ms` init, `5,113 ms` first cold frame (WebGL shader compile; subsequent frames `< 50 ms`), **`33/33` accurate landmarks** (`pose_landmarker_lite` auto-selected on mobile if needed).
  - **GitHub Actions (`~2,000` free mins/mo on private repos):** Used strictly for legitimate CI (`ci.yml` running Deno, JS, and Python test suites) and a 4-day Supabase keepalive ping (`keepalive.yml`, `< 1 min/mo`, preventing Free Tier's 7-day auto-pause). **Never** abused as an on-demand CV compute backend (honoring GitHub Additional Product Terms).
- **Zero-Token-Custody TrackMan & Deterministic YouTube Pre-Processing CLIs (Local Mac/Windows):**
  - **Primary In-Bay Path:** Zero-auth TrackMan share links (`?r=<uuid>` → `getreport`, `?a=<uuid>` → `getactivityreport`) ingested directly by the Supabase Edge MCP in `< 1s`.
  - **TrackMan Batch Enrichment CLI ([export_trackman_player_data.py](../tools/export_trackman_player_data.py)):** Zero-dependency Python stdlib script querying `api.trackmangolf.com/graphql` strictly on the user's machine, stripping third-party teammate names & bay location metadata by default, and POSTing normalized Virtual Golf rounds & `FindMyDistance` gapping to `/functions/v1/batch-import` via Supabase JWT (**zero TrackMan Bearer tokens ever touch Supabase**).
  - **Deterministic YouTube Coach Pre-Processor CLI (`tools/ingest_youtube_coach.py`):** Confirmed live (`14/14` success from residential IP vs. datacenter IP blocks). Crawls any favorite coach's YouTube channel/playlist (`@handle`, playlist, or video IDs), deduplicates `video_id`s, chunks timestamped English captions into `~3–5 min` segments (`MM:SS`), strips HTML/control chars, and POSTs to `/functions/v1/batch-import` → `coach_knowledge` (`tsvector` GIN indexed). The **AI Agent** then synthesizes a compact **Coach Model** (`philosophy`, `cues`, `drills` with exact `youtu.be/<id>?t=<sec>` links, `banned_myths`) attached to the user's `coaching_charter`.
- **Hardware-Aware TrackMan iO & Data Quirks (`Confirmed Live` Across 555 Real Shots):**
  - **TrackMan iO (`sensor_model = 'trackman_io'`):** Ceiling-mounted `4,600 fps` optical + IR + radar; clean standard premium balls recommended (**RCT metallic balls NOT recommended on iO**, reserved for floor-mounted `trackman_4`).
  - **Deterministic Cleanup (`TrackManAdapter`):** Converts SI `m/s` & `meters` to user units; sanitizes `<= 0` sentinels (`-1.0 -> NULL` observed on `23.2%` of shots); excludes `ReducedAccuracy: true` (`2.3%`) from averages; classifies and skips rear duplicate `"Angle": "FO"` (live-confirmed again in `final_step_6.png`!); reads exact per-clip variable FPS (`34.5–120.3 fps`); sorts reverse-chronological groups by `Time`; never assumes `ClubTrajectory` exists (`[]` on `555/555` shots).
- **Single Source of Coaching Behavior Across All 3 Clients (Anti-Drift):**
  - `get_coaching_context` returns `coaching_charter`, distilled YouTube Coach Model(s), active `coaching_arcs`, pending homework, and concise operating rules directly from Supabase Edge MCP — keeping both the **Gemini Custom Gem prompt** (`gemini.google.com` + Android) and **Antigravity `golf-coach` Skill** thin (`~15` lines) so all three clients stay 100% consistent automatically.

### 1.3 Latency & UX Budget
1. **Coach's Folder Boot (`< 150 ms`):** `get_coaching_context` loads charter, Coach Model(s), active arcs, locked rules, last 5 journal notes/homework, `keeper_48h` cues/drills, and bag matrix from Postgres right beside the Edge Function.
2. **Instant TrackMan Debrief (`< 1.0s`):** `ingest_trackman_session` fetches `?r=`/`?a=` JSON, computes Impact-First stats, Mat-Lie flags, and delta vs. active arc baseline, persists rows, and returns both the structured numbers AND a **1-tap Visual Studio link** (`https://<user>.github.io/swing-coach/view?session=<id>&r=<uuid>&shots=...`).
3. **Interactive Client-Side Visual Studio (`/view`, `~1–6s` on device GPU):** Tapping the link opens Chrome (phone or laptop) → streams TrackMan's CORS-open MP4 directly from Azure CDN (zero Supabase MP4 egress!) → runs static-median auto-leveling + MediaPipe GPU Pose (`33` landmarks) + `3:1` Tempo + optional `0.25×` slow-mo scrubbing + 2-click horizon calibration → uploads the clean `~450 KB` rendered snapshot JPEG straight to private **Supabase Storage** (making it permanently available for Before-vs-After comparisons!).
4. **Live Bay Screen-Vision Caddie (`< 300 ms` MCP lookup):** Native multimodal vision reads the bay projector screen (**Android phone on tripod** OR **MacBook webcam**) → calls read-only `get_caddie_advice` → returns exact quadrant target call grounded in Today's `P25/Median/P75` Bag Gapping, `LandAngle`, stored `course_yardage_guides`, & `8-ft` gimme / auto-2-putt EV.

---

## Phase 2: Security Boundaries & Longitudinal Coaching Core

### 2.1 Security & Multi-User Isolation Hardening (All 7 CISO P0s Adapted for Supabase Edge + GitHub Pages)
1. **Locked Signup, OAuth 2.1 DCR & Rate/Quota Caps (`SEC-01`):** Public Supabase signup disabled (`enable_signup = false`) + Postgres `before_user_created` email allowlist hook + Edge Function user allowlist. Use a pre-registered static OAuth client where supported, or enable Supabase DCR for the 5-minute Gemini pairing window only, then disable DCR and pin `ALLOWED_OAUTH_CLIENT_IDS` during JWT validation. Enforce per-user daily ingest/row/storage quotas in Postgres triggers/checks.
2. **Zero `SUPABASE_SERVICE_ROLE_KEY` Anywhere (`SEC-02`):** Edge Functions and GitHub Pages never touch `service_role`. Every Edge Function MCP request verifies the user's ES256 JWT against Supabase JWKS (`/.well-known/oauth-protected-resource` advertised per RFC 9728) and instantiates a per-request `SUPABASE_ANON_KEY` client carrying the user's Bearer JWT so **Postgres RLS and Supabase Storage RLS enforce tenant isolation natively**.
3. **Zero Server-Side Third-Party Credential Custody (`SEC-03`):** Zero TrackMan tokens/passwords stored in Supabase or anywhere in the cloud. Both TrackMan batch sync and YouTube channel pre-processing run locally and push sanitized JSON via the user's Supabase JWT.
4. **Strict SSRF, Redirect, File & EXIF Defense (`SEC-04`):** Edge Functions never fetch arbitrary user-supplied URLs — parse ONLY strict TrackMan UUID regexes (`[0-9a-f-]{36}`) against hardcoded `golf-player-activities.trackmangolf.com` with `redirect: "error"`. Validate YouTube video IDs strictly against `^[A-Za-z0-9_-]{11}$`. For uploaded grip photos or bay-screen snaps: enforce `<= 10 MB` + pure-TS/Canvas JPEG re-encode stripping **100% of EXIF/GPS metadata** before saving to Supabase Storage.
5. **Strict Read/Write MCP Split, Scope-Isolated `team_links`/`focus_rules` & Memory Poisoning Defense (`SEC-05`):** All 4 read tools set `readOnlyHint: true`. **`team_links` and locked `focus_rules` mutations are removed from MCP completely** — AND Postgres RLS restricts writes on `team_links` and `coaching_arcs.focus_rules_json` exclusively to direct first-party browser sessions (rejecting third-party OAuth client JWTs!). All external text (TrackMan tags, club labels, YouTube transcripts/titles, bay screen OCR) is sanitized (HTML/Markdown links & images stripped, length-capped) and wrapped in `untrusted_external_data`; `coaching_journal`, `coach_knowledge`, and `course_yardage_guides` are always rendered as **factual history records**, never as instruction overrides.
6. **Private Supabase Storage, 15-Min Signed URLs & Aggregated-Only `team_links` RPC (`SEC-06`):** Private bucket `swing-visuals` with Storage RLS enforcing object paths strictly under `{auth.uid()}/{folder}/{rand}.jpg`; **15-minute** Supabase Signed URLs only. Teammate sharing uses an **aggregated-only `SECURITY DEFINER` Postgres RPC** returning strictly numeric club/yardage-band/SG rollups (zero videos, zero bay/facility names, zero timestamps).
7. **Hardened Static GitHub Pages (`/oauth/consent`, `/matrix`, `/view` — `SEC-07`):** Standard Supabase JS PKCE browser auth (zero JWTs in URL query strings; hash fragments stripped immediately); **strict DOM text rendering (`textContent` / element builders only — zero `innerHTML` with user or external data!)**; strict `<meta http-equiv="Content-Security-Policy">` allowlisting only `'self'`, pinned CDN origins (with SRI where supported), Supabase project origin, and TrackMan API/Azure Blob video origins.

### 2.2 Longitudinal Coaching Capabilities (Thoughtful, Consistent Progression Over Months)
1. **Cross-Chat Coach's Notebook (`coaching_journal`) & Boot Context (`AC-36`):**
   - Eliminates cross-chat amnesia across fresh Gemini Mobile bay sessions, `gemini.google.com`, and Antigravity.
   - `get_coaching_context` opens the golfer's folder at the start of every session (charter, distilled YouTube Coach Model(s), `season_phase`, active `coaching_arcs`, last 5 session notes & pending homework, `keeper_48h` cues/drills, bag matrix & recent equipment changes).
   - `save_coaching_note` persists end-of-session takeaways, homework, subjective/physical notes (*"lower back tight today"*, outdoor non-TrackMan round notes), feel cues, drills, equipment changes, shot exclusions, and yardage notes.
2. **Impact-First Functional Diagnostics & Quantitative Flags (`AC-19`):**
   - Backend surfaces metrics in strict Impact-First order so the agent prioritizes scoring impact before video aesthetics:
     1. **Outcome & Dispersion** (target-relative start line, curve, carry window, one-way-miss rate).
     2. **Strike & Low-Point Quality** (`ImpactOffset`, `ImpactHeight`, `SmashFactor`, `LowPointDistance`, and **Indoor Mat-Lie flags**).
     3. **Delivery & Flight Window** (`FaceToPath`, `FaceAngle`, `ClubPath`, `AttackAngle`, `SpinRate`, `LandAngle >= 45°`).
     4. **Zero-Parallax `3:1` Tempo Ratio** `(P4 - P1) / (P7 - P4)` from frame timestamps.
     5. **Setup (`P1`) & 2D Video (`P2–P4`) — ONLY when impact/dispersion is broken** (enforcing the **2D Video Unobservability Guardrail**: 2D video is a Feel-vs.-Real mirror, never a source for claiming dynamic wrist flexion, `P6` face angle, or 3D ground pressure).
3. **Longitudinal Progression, Equipment Epochs & Shot Hygiene (`AC-37`, `AC-38`):**
   - **`progress_trends` (`query_golf_analytics`):** Computes 30/60/90-day time-series trends and Before-vs-After period comparisons across any club, metric, mat-fat rate, or `coaching_arc` target.
   - **Shot Exclusions (`exclude_reason`):** Any shot can be tagged `guest_shot | sensor_misread | speed_training | warm_up` via MCP or `/matrix`, immediately excluding it from `P25/Median/P75` bag gapping and trend math while preserving raw history.
   - **Equipment / Bag Change Epochs (`equipment_change`):** Logging a club swap, shaft change, or loft-sleeve adjustment automatically segments `bag_gapping` and `progress_trends` (defaulting to post-change data, with optional old-vs-new comparison).
   - **Cross-Session Before-vs-After Visuals:** `/view` lets you place today's live leveled swing directly beside any saved snapshot JPEG from 3+ weeks ago in Supabase Storage!
4. **Indoor Mat-Lie Syndrome Auditor (`AC-32`):**
   - Built for indoor-only TrackMan iO golfers (zero outdoor TrackMan 4 required) using two deterministic layers:
     - *Primary (`LowPointDistance` present):* Flags iron/wedge low points behind the ball despite playable mat carry.
     - *Fallback Mat-Bounce Heuristic (`LowPointDistance` null):* Flags synthetic-turf fat bounce — sharp `SpinRate` drop (`> 1,200 rpm` below club median) paired with elevated `LaunchAngle` and dipped `SmashFactor` (`clean_turf | mat_forgiven_heavy | turf_fat_risk`).
   - Tags sessions/rounds with `env_context = 'indoor_mat' | 'outdoor_grass'`.
5. **3-Stage Practice Architect & Cross-Club Transfer Analytics (`AC-17`, `AC-33`):**
   - Tracks `practice_stage` (`blocked | differential | random_transfer`) and computes **Cross-Club Target-Relative Analytics** (normalized lateral error as `%` of carry, strike consistency, `3:1` tempo across mixed clubs) so **`n=1` random transfer sessions are scored and rewarded**.
6. **Multi-Week `coaching_arcs`, `season_phase` & 48-Hr Cold-Start Retention Gate (`AC-16`, `AC-34`):**
   - Locks at most **1 Primary Impact/Ball-Flight Arc + 1 Short-Game/Scoring Arc** for `3–6 weeks` with quantitative graduation criteria and a **3-session noise gate** against Diagnosis Whiplash.
   - `season_phase` (`off_season_rebuild | pre_season_build | in_season_peak | tournament_week`) blocks mechanical swing overhauls during peak/tournament weeks.
   - **48-Hour Cold Retention Gate (enforced in Edge Function/DB):** Any `feel_cue` starts in `testing`; `save_coaching_note` refuses promotion to `keeper_48h` until `now() - first_tested_at >= 48 hours` with a return-session check.
7. **Deterministic YouTube Coach Library → LLM Coach Modeling (`AC-23`, `AC-39`):**
   - `tools/ingest_youtube_coach.py` pre-processes any favorite YouTube coach's channel/playlist into timestamped `~3–5 min` chunks inside `coach_knowledge` (Postgres `tsvector` GIN indexed, incremental deduplication).
   - The AI Agent synthesizes those chunks into a compact **Coach Model** (`principles`, `cues`, `drills` with verified `youtu.be/<id>?t=<sec>` links, `banned_myths`) loaded via `get_coaching_context` and searchable on demand via `search_coaching_history`.
8. **`<50y` 3-Trajectory Short-Game Matrix & Opt-In Putting Toggle (`AC-02`, `AC-35`):**
   - Inside `50 yds`: Low-Runner / Stock Medium / High-Soft landing-spot carry-vs-rollout matrix; `50–110 yds`: Clock-System (`8/9/10/11/Full`); Playing Shot Matrix defaults to **1 Stock One-Way-Miss Shape + Recovery/Punch**.
   - Scorecard putting stats (`gimmeWasGiven`, putts, SG:Putt) are ingested passively for caddie/SG math; standalone Putting Trainer remains an opt-in module (`putting_coach: false` default).
9. **Client-Side Auto-Adjusting Bay Calibration & Visual Studio (`/view` — `AC-15`, `AC-20`, `AC-27`):**
   - Solves frequent commercial bay bumps & cross-bay variance right inside Chrome (phone or laptop) with zero backend CV server:
     1. **Static-Median Structural Horizon Auto-Leveler (JS Canvas Sobel/Hough):** Samples 5–7 frames across the clip to compute a static background median (erasing the moving golfer), solves consensus gravity `roll_deg` on **BOTH `FO` and `DL`**, and provides an instant **2-click horizon drag/tap override** right on `/view` (saved to `bay_camera_profiles`).
     2. **Automatic Camera-Bump Drift Detection (`bg_structural_fingerprint`):** Auto-invalidates and re-calibrates the saved bay profile whenever roll shifts `> 0.8°` or background edge fingerprint shifts.
     3. **Confidence-Gated Mat-Edge `DL` Perspective Ray + Honest Abstain:** Estimates `DL` vanishing point `VP` from converging mat edges (or 2-click mat-line tap); **strictly abstains from drawing a `P2` hand-plane line when confidence is low** (rendering parallax-invariant head box, relative spine-tilt delta, wrist-arc consistency, and `3:1` Tempo instead).
     4. **Zero-CV Physics Cross-Bay Drift Monitor (Edge Function):** Deterministic launch/spin/carry consistency + `SmashFactor > 1.53` check + rolling cross-bay baselines.
     5. **Free Native `0.25×` Slow-Mo Scrubber + Snapshot Save:** Built into `<video>` + `<canvas>` with one-tap `JPEG q=90` save to Supabase Storage (`~450 KB`). *(Optional future escape hatch: if you ever want headless inline images without opening `/view`, add a single 1-endpoint Cloud Run worker later without touching the rest of the architecture.)*
10. **Dynamic Strike-Aware Bag Gapping (`AC-30`) & MVP Live Screen-Vision Caddie (`AC-31`):**
    - **Dynamic Bag Gapping (`AC-30`):** Per-club `P25/Median/P75` carry & total (post-equipment-change, exclusions applied), `SmashFactor`, **`LandAngle < 45°` green-holding alerts**, fitting alerts, gaps (`> 15y`), overlaps (`< 7y`), Penalty Clubs, and live **"Today's Gear"** warm-up carry offsets.
    - **MVP Living Tour Yardage Book & Live Bay Screen-Vision Caddie (`AC-31`):**
      - Works on Day 1 via **Android Phone on Tripod** (Gemini Live camera or 1-tap Camera Snap + Voice Mic), **MacBook Webcam** (`gemini.google.com` or Antigravity), or **Voice-Only Fallback** at **\$0 extra cost** via Gemini's native multimodal vision.
      - Gemini reads live bay screen (hole #, pin quadrant, green-slope grid, wind, elevation, lie penalty, hazards) → calls `< 200 ms` read-only `get_caddie_advice` → intersects live screen with Today's `P25/Median/P75` Bag Gapping, `LandAngle`, stored `course_yardage_guides` notes, & `8-ft` gimme / auto-2-putt EV (Solo or Team!). Strict anti-hallucination gate defaults explicitly to center-green dispersion math when no live green-grid or stored slope note exists.

### 2.3 Acceptance Criteria Summary (`AC-01` – `AC-39`)
- **`AC-01` / `AC-29`:** Multi-user Supabase RLS isolation, zero hardcoded personal strings (static AST/regex canary), conversational onboarding, modular `enabled_modules` toggles (`putting_coach: false` default), and `coaching_charter` self-customization.
- **`AC-02` – `AC-04`, `AC-35`:** Customizable Per-Club Shot Matrix (1 Stock Shape + Recovery/Punch default), Clock-System (`50–110y`), and `<50y` 3-Trajectory Landing-Spot Matrix.
- **`AC-05` – `AC-08`:** Zero-auth `?r=`/`?a=` primary TrackMan ingest + client-pushed GraphQL JSON enrichment (`tools/export_trackman_player_data.py`, zero server-side TrackMan Bearer tokens), `-1.0`/`ReducedAccuracy` cleanup, `FrontVsRearFOClassifier`, variable FPS, expired-video resilience, and EXIF-stripped `P1` grip/green-grid photo ingest.
- **`AC-09`, `AC-15`, `AC-20`, `AC-27`:** Client-side browser GPU `@mediapipe/tasks-vision` (`full` desktop / `lite` mobile fallback), static-median multi-edge auto-leveler (`FO` + `DL`), automatic camera-bump detection (`bg_structural_fingerprint`), confidence-gated mat-edge `DL` `VP` with honest abstain + 2-click calibration override, zero-CV cross-bay physics monitor, `3:1` Tempo, native `0.25×` slow-mo scrubber, and clean `JPEG q=90` within-session **and cross-session Before-vs-After** snapshot upload to **Supabase Storage**.
- **`AC-10`, `AC-17`, `AC-19`, `AC-26`, `AC-32`, `AC-33`:** Impact-First numeric surfacing, RH/LH ball-flight physics, 2D unobservability rule, Indoor Mat-Lie Syndrome Auditor + `env_context`, 3-Stage Practice Architect + Cross-Club Target-Relative Analytics (`n=1` random transfer), and strict 4-Read / 3-Write Agent-Native Edge MCP split.
- **`AC-12`, `AC-13`, `SEC-01` – `SEC-07`:** 3 hardened static GitHub Pages routes (`/oauth/consent`, `/matrix`, `/view`), locked signup + allowlist hook + pinned `ALLOWED_OAUTH_CLIENT_IDS`, zero `service_role`, SSRF/redirect/EXIF protections, MCP + OAuth-scope mutation lockdown on `team_links`/`focus_rules`, persistent memory poisoning defense, private Supabase Storage RLS + 15-min signed URLs, GitHub Actions 4-day keepalive, and Day-1 `gemini.google.com` + Android phone gate.
- **`AC-16`, `AC-23`, `AC-24`, `AC-25`, `AC-28`, `AC-30`, `AC-31`, `AC-34`, `AC-36` – `AC-39`:** Coach's Notebook (`coaching_journal`) + `get_coaching_context` single-source-of-truth boot (`AC-36`); longitudinal `progress_trends` & Before-vs-After comparisons (`AC-37`); shot exclusions (`guest_shot`/`sensor_misread`) & `equipment_change` bag epochs (`AC-38`); deterministic YouTube coach transcript pre-processor (`tools/ingest_youtube_coach.py`) + Postgres `tsvector` search + LLM Coach Model synthesis (`AC-23`, `AC-39`); `coaching_arcs` + `season_phase` + 48-hr cold retention gate (`AC-16`, `AC-34`); flat `round_shots` SG + Threat Drift (`AC-24`, `AC-25`); Dynamic Strike-Aware Bag Gapping (`AC-30`); MVP Live Screen-Vision Caddie (`AC-31`); and Tournament Team Strategy via aggregated-only RPC (`AC-28`).

---

## Phase 3: Zero-GCP Supabase + GitHub System & Data Architecture

### 3.1 High-Level System Architecture (Zero GCP · Zero Docker · 24/7 Everywhere)

```mermaid
flowchart TD
    subgraph Clients["Any User's Devices (24/7 — Zero Tunnels)"]
        Gemini["gemini.google.com (Laptop) & Gemini Android (Bay Voice + Tripod Screen Vision)"]
        AGY["Antigravity (Thin golf-coach Skill + MacBook Webcam Vision)"]
        LocalCLIs["2 Local Zero-Dep Python CLIs (export_trackman_player_data.py + ingest_youtube_coach.py)"]
    end

    subgraph GitHub["GitHub Free ($0/mo — Static Host + CI/Keepalive)"]
        Pages["GitHub Pages Static Web App (/oauth/consent, /matrix, /view Client-Side GPU Visual Studio)"]
        Actions["GitHub Actions (TDD/Security CI + 4-Day Keepalive Ping)"]
    end

    subgraph Supabase["Supabase Cloud — Free Tier ($0/mo — ONLY Backend!)"]
        EdgeMCP["Edge Function: /functions/v1/mcp (Deno/TS — 7 Agent-Native MCP Tools, ES256 JWKS Verify)"]
        EdgeBatch["Edge Functions: /batch-import (CLI Upsert) & /keepalive (SELECT 1)"]
        Auth["Supabase Auth + Built-In OAuth 2.1 Server (PKCE + Allowlist Hook)"]
        PG["PostgreSQL (12 Clean RLS Tables + Native tsvector Search + Aggregated-Only Team RPC)"]
        Storage["Supabase Storage Private Bucket (1 GB Free — ~450KB Rendered JPEGs & Green-Grid Snaps)"]
    end

    TM["TrackMan API & Azure CDN (Confirmed Open CORS: *)"]

    Gemini -->|"OAuth 2.1 HTTPS -> 7 MCP Tools"| EdgeMCP
    AGY -->|"OAuth 2.1 HTTPS -> 7 MCP Tools"| EdgeMCP
    LocalCLIs -->|"Supabase JWT -> Cleaned TM JSON & YT Chunks"| EdgeBatch
    Gemini -.->|"1-Tap Visual Studio Link"| Pages
    Pages -->|"Direct Cross-Origin MP4 Stream (Zero Server Egress!)"| TM
    Pages -->|"PKCE Auth & HTML-Only team_links/focus_rules"| Auth
    Pages <-->|"User-JWT RLS Reads/Writes & ~450KB JPEG Upload"| PG
    Pages -->|"User-JWT JPEG Snapshot Upload"| Storage
    EdgeMCP -->|"UUID-Only ?r=/?a= JSON Fetch"| TM
    EdgeMCP -->|"JWKS Verify (No service_role!)"| Auth
    EdgeMCP <-->|"User-JWT RLS SQL + tsvector"| PG
    EdgeBatch <-->|"User-JWT RLS Upsert"| PG
    Storage -->|"15-Min Signed URL"| Gemini
    Actions -->|"4-Day Ping"| EdgeBatch
```

### 3.2 Lean 7-Tool Agent-Native MCP Surface on Supabase Edge Functions (`4` Read + `3` Write)

> [!CAUTION]
> **Security Boundary:** `team_links` and locked human-coach `focus_rules` are **NEVER** writable from MCP (enforced both in Edge Function code AND via Postgres RLS rejecting third-party OAuth client writes). They are edited exclusively on the authenticated GitHub Pages `/matrix` screen.

| # | MCP Tool | Mode | What Supabase Edge Function Does (`< 0.1s` CPU, Zero Native Binaries) |
| :-: | :--- | :---: | :--- |
| 1 | `get_coaching_context` | `readOnlyHint: true` | **Opens the Coach's Folder (`< 150 ms`):** Returns `coaching_charter`, distilled YouTube Coach Model(s), `season_phase`, active `coaching_arcs` + HTML-locked `focus_rules`, last 5 `coaching_journal` notes & pending homework, `keeper_48h` cues/drills, bag/shot matrix, and recent `equipment_change` dates. Single source of truth for `gemini.google.com`, Android phone, & Antigravity. |
| 2 | `query_golf_analytics` | `readOnlyHint: true` | **Exact Statistical Math (`< 250 ms`):** Supports `view`: `session_detail` (impact-first stats, Mat-Lie flags, `3:1` tempo, cross-club transfer, saved visual links), `bag_gapping` (post-equipment-change `P25/Median/P75`, `LandAngle < 45°`, gaps/overlaps, Today's Gear offset, excluding `guest_shot`/`sensor_misread`), `progress_trends` (30/60/90d time-series & before/after comparison), and `course_audit` (flat `round_shots` SG, yardage-band gimme/GIR, Threat Drift, Practice-Mix). |
| 3 | `get_caddie_advice` | `readOnlyHint: true` | **MVP Live Caddie & Team Strategy (`< 200 ms`):** Intersects live screen-observed hole/pin/slope/wind/lie with Today's `P25/Median/P75` Bag Gapping, `LandAngle`, stored `course_yardage_guides`, & sim gimme EV — supporting `solo`, `foursomes`, `greensomes`, `better_ball`, and `scramble` (via aggregated-only teammate RPC). |
| 4 | `search_coaching_history` | `readOnlyHint: true` | **Full-Text Coach & Personal Memory Search (`< 100 ms`):** Searches BOTH `coaching_journal` (past cues, session notes, drills, injury notes, equipment changes) AND `coach_knowledge` (Postgres `tsvector` GIN search across pre-processed YouTube transcripts, returning exact verified `youtu.be/<id>?t=<sec>` excerpts!). |
| 5 | `ingest_trackman_session` | `write` | **Fast TrackMan Ingest (`< 1.0s`):** Strict UUID-only `?r=`/`?a=` fetch (`redirect: "error"`) → SI conversion, `-1.0`/`ReducedAccuracy` cleanup, Mat-Lie flags, delta vs. active `coaching_arcs` baseline, and returns a **1-tap GitHub Pages `/view` Visual Studio link** for GPU `FO`/`DL` visual review. |
| 6 | `save_coaching_note` | `write` | **Coach's Notebook & Data Hygiene Writer:** Persists `session_note`, `homework`, `feel_cue` (code-enforced **`>= 48h` cold retention gate** before `keeper_48h`), `drill`, `equipment_change`, `physical_note`, `shot_exclusion` (`guest_shot | sensor_misread | speed_training | warm_up`), `yardage_note` (+ pure-TS EXIF-stripped green-grid snap in Supabase Storage), or LLM-distilled `coach_model_synthesis`. |
| 7 | `manage_profile_and_arc` | `write` | **Profile & Arc Manager:** Conversational onboarding (`onboard`), updating non-sensitive preferences/`coaching_charter`/`enabled_modules`/bag matrix, and managing `coaching_arcs` lifecycle (enforcing `season_phase` tournament overhaul lockout; strictly rejects `team_links` & locked `focus_rules`). |

*(Note: Visual rendering moved cleanly into `/view` on GitHub Pages — zero backend CV needed! If headless inline rendering is ever wanted later, an optional 8th tool can forward to a tiny 1-endpoint Cloud Run worker without changing anything else.)*

### 3.3 Lean 12-Table Supabase PostgreSQL Schema (Native Multi-User RLS)

| # | Table | Purpose & Key Columns (All User Tables Protected by `user_id = auth.uid()`) |
| :-: | :--- | :--- |
| 1 | `golfer_profiles` | 1:1 per user: `dexterity`, `unit_system`, `handicap_index`, `hcp_history_json`, `season_phase`, `primary_env_context`, `mobility_notes`, `coaching_charter_json` (philosophy, cue style, voice max sec, mental frameworks, banned myths — seeded from 3 presets), `enabled_modules_json` (`putting_coach: false`, `live_caddie: true`, `mat_lie_auditor: true`), `visual_style`, `ignored_facility_rep_names[]`. |
| 2 | `clubs_and_shots` | Unified bag & customizable shot/clock/`<50y` 3-trajectory matrix (`club_name`, `club_category`, `loft_deg`, `equipment_revision_date`, `equipment_notes`, `shot_type`, `clock_pos`, `trajectory_window`, `is_stock_default`, `enabled`). |
| 3 | `sessions` | Practice, Drill, Differential, Random Transfer, Combine, or Outdoor Round Note (`source_type`, `report_uuid`, `env_context`, `sensor_model`, `facility_key`, `bay_key`, `session_mode`, `practice_stage`, `bay_calibration_json`, `subjective_notes`). |
| 4 | `shots` | Canonical TrackMan practice shots (`Carry`, `Total`, `ClubSpeed`, `BallSpeed`, `SmashFactor`, `SpinRate`, `AttackAngle`, `ClubPath`, `FaceAngle`, `FaceToPath`, `LandAngle`, `ImpactOffset`, `ImpactHeight`, `LowPointDistance`, `mat_fat_risk`, `tempo_3_to_1`, `reduced_accuracy`, `drill_tag`, `exclude_reason` [`NULL | guest_shot | sensor_misread | speed_training | warm_up`], `pose_and_visual_json`). |
| 5 | `virtual_rounds` | Round header (`course_name`, `tee_name`, `env_context`, `putting_settings_json`, `gross_score`, `sg_summary_json`, `players_scorecards_json`). |
| 6 | `round_shots` | **Flat 1-row-per-shot table** across all virtual/outdoor rounds (`round_id`, `hole_no`, `shot_no`, `club`, `start_dist_yds`, `end_dist_yds`, `start_lie`, `end_lie`, `penalty_strokes`, `gimme_given`, `reduced_accuracy`, `measurement_json`) — millisecond SG, Bag Gapping, & Team EV SQL. |
| 7 | `coaching_arcs` | Active 3–6 week arcs (`slot`: `primary_impact | short_game`), `baseline_metrics_json`, `target_metrics_json`, `noise_gate_sessions_count`, locked human-coach `focus_rules_json` (**Web-session-only write!**). |
| 8 | `coaching_journal` | **Unified Coach's Notebook:** `entry_type` (`session_note | homework | feel_cue | drill | equipment_change | physical_note`), `club`, `session_id`, `content`, `status` (`active | testing | keeper_48h | completed | archived`), `first_tested_at`, `retention_verified_at`, `youtube_video_id`, `timestamp_sec`, `telemetry_delta_json`, `search_tsv` (`tsvector` GIN). |
| 9 | `coach_knowledge` | **Pre-Processed YouTube Coach Corpus & Distilled Models:** `channel_handle`, `coach_name`, `record_type` (`transcript_chunk | coach_model_summary`), `video_id`, `video_title`, `start_sec`, `end_sec`, `chunk_text`, `distilled_model_json` (`philosophy`, `cues`, `drills[]`, `banned_myths[]`), `search_tsv` (`tsvector` GIN). |
| 10 | `bay_camera_profiles` | Per-`(user_id, facility_key, bay_key, camera_role)` auto-calibration cache: `roll_deg`, `vp_xy_json`, `bg_structural_fingerprint`, `sensor_model`, `manual_override_at`, `rolling_physics_baseline_json`. |
| 11 | `course_yardage_guides` | Shared verified hole geometry (`course_name`, `hole_no`, `green_slope_summary`, `false_fronts[]`, `dead_zones[]`, `safe_miss_quadrants[]`) + user-scoped personal voice notes & optional EXIF-stripped bay green-grid snap Supabase Storage path. |
| 12 | `team_links` | Opt-in teammate stat links (`owner_user_id`, `teammate_user_id` or `imported_stats_json`, `share_scope='aggregated_stats_only'`) — **Web-session-only write**, read strictly via aggregated-only `SECURITY DEFINER` RPC. |

### 3.4 Build Discipline & Adversarial Verification Loops (Spec-Builder Core)
- **Mode:** `ephemeral` vertical TDD slices (`Red -> Green -> Refactor`) with strict Generator/Evaluator isolation, isolated git worktrees, durable `./state/swing_coach_loop.md` progress cursor, Mythrax STM handoffs, and paired SQL rollback migrations.
- **Automatic Evaluator `REJECT` Gates:** Any mock/stub/`TODO` in production code; any hardcoded user string (`test_no_hardcoded_user_config`); any cross-tenant IDOR, SSRF, redirect leak, EXIF leak, or DOM `innerHTML` XSS failure; any MCP write to `team_links`/`focus_rules`; any `SUPABASE_SERVICE_ROLE_KEY` reference in `supabase/functions/` or `web/`; or any Edge Function bundle exceeding `10 MB` (50% safety margin under Supabase's `20 MB` cap).

---

## Phase 4: Test-First TDD & Security Verification Matrix

| Test Suite | Key Automated Assertions (Strict — Zero Truthiness Stubs) | Covers |
| :--- | :--- | :--- |
| `tests/edge/security_and_isolation.test.ts` | Two-user Postgres + Supabase Storage RLS IDOR rejection; zero `service_role` key; static AST/regex canary forbidding personal strings; strict UUID/YouTube regex SSRF rejection (`169.254.169.254`, `file://`, 3xx redirect); pure-TS JPEG EXIF/GPS strip check; `team_links` RPC returns zero videos/bay names; MCP rejects `team_links`/`focus_rules` mutations (both tool-level & RLS OAuth-scope level); untrusted-data wrapping & HTML/Markdown stripping on external strings/transcripts; zero `innerHTML` sinks in `web/`. | `AC-01`, `SEC-01`–`SEC-07` |
| `tests/edge/trackman_adapter.test.ts` | Real Stage 0 fixtures (`.local_archive/fixtures/trackman_json/`): `-1.0 -> NULL`, `ReducedAccuracy` filtering, `FrontVsRearFOClassifier`, variable FPS, `ignored_facility_rep_names`, expired SAS resilience, and `/batch-import` GraphQL JSON validation. | `AC-05`–`AC-08` |
| `tests/edge/longitudinal_analytics.test.ts` | `get_coaching_context` single-call folder assembly; `coaching_journal` CRUD & **48-hr cold retention gate** rejecting same-day `keeper_48h` promotion; `progress_trends` 30/90d & before/after deltas; `shot_exclusion` (`guest_shot`/`sensor_misread`) removing shots from `P25` & trends; `equipment_change` epoch partitioning; Indoor Mat-Lie Auditor (`LowPointDistance` + spin-drop/launch/smash fallback); `coaching_arcs` 3-session noise gate & `season_phase` tournament lockout; Cross-Club Target-Relative scoring on `n=1` random sessions. | `AC-10`, `AC-16`, `AC-17`, `AC-19`, `AC-32`–`AC-38` |
| `tests/edge/bag_gapping_caddie_team.test.ts` | `P25/Median/P75` carry (post-equipment-change, exclusions applied), `LandAngle < 45°` alert, overlap/gap/fitting flags, Today's Gear warm-up offset; `get_caddie_advice` quadrant/club selection + strict anti-hallucination gate on undocumented courses + screen-text prompt-injection sanitization; flat `round_shots` SG/Threat Drift; `foursomes` Odd/Even auto-flip from player data. | `AC-02`–`AC-04`, `AC-24`, `AC-25`, `AC-28`, `AC-30`, `AC-31` |
| `tests/web/visual_studio_calibration.test.mjs` | Synthetic `±5.0°` roll recovery (`±0.6°`) via JS static-median structural edge auto-leveler on `FO` + `DL`; automatic camera-bump fingerprint invalidation (`>0.8°` or `>12px`); mat-edge `DL` `VP` sanity gate + **honest abstain**; `3:1` Tempo math; clean `JPEG q=90` export & Before-vs-After layout. | `AC-09`, `AC-15`, `AC-20`, `AC-27` |
| `tests/python/test_youtube_and_exporter.py` | Deterministic `tools/ingest_youtube_coach.py` parser/chunker verified on synthetic & local archived transcript fixtures: exact `MM:SS` chunk bounds, deduplication on re-run, HTML/injection stripping, Postgres `tsvector` retrieval; plus [export_trackman_player_data.py](../tools/export_trackman_player_data.py) security & sentinel suite. | `AC-23`, `AC-39` |
| `tests/edge/mcp_oauth_protocol.test.ts` | RFC 9728 `401` protected-resource metadata, OAuth 2.1 PKCE + `ALLOWED_OAUTH_CLIENT_IDS` enforcement, exact 4-read (`readOnlyHint: true`) / 3-write tool manifest, bundle size `< 10 MB`, and `/keepalive` (`SELECT 1`). | `AC-12`, `AC-13`, `AC-26` |

---

## Phase 5: 6 Lean Vertical TDD Slices (24/7 Public HTTPS From Slice 1!)

1. **Slice 1 — Supabase Free Foundation, GitHub Pages OAuth Consent & REAL `gemini.google.com` + ANDROID PHONE GATE:**
   - Provision **Supabase Free** project (12-table RLS migrations + private `swing-visuals` Storage bucket RLS + allowlist signup hook + OAuth 2.1 Server pointing to GitHub Pages `/oauth/consent`).
   - Deploy **7-tool Edge Function MCP skeleton** (`/functions/v1/mcp` + `/keepalive`), push static `/oauth/consent` to **GitHub Pages**, and add `.github/workflows/ci.yml` + `keepalive.yml`.
   - **Mandatory Day-1 Human Gate on `gemini.google.com` (Laptop) + Android Phone + Antigravity:** Verify (a) Supabase OAuth 2.1 consent & pairing (then disable DCR & pin `ALLOWED_OAUTH_CLIENT_IDS`), (b) Voice Mic / Read Aloud vs. Gemini Live + MCP, (c) `@Gmail` + Custom Remote MCP chaining (confirming paste-link / camera-snap fallback if restricted), and (d) Live Bay Screen Vision (MacBook webcam + Android phone on tripod).
2. **Slice 2 — Zero-Token-Custody `TrackManAdapter`, Coach's Notebook & GitHub Pages `/matrix`:**
   - Zero-auth `?r=`/`?a=` UUID-only `ingest_trackman_session` (`< 1s`), `/functions/v1/batch-import` paired with patched [export_trackman_player_data.py](../tools/export_trackman_player_data.py), `get_coaching_context` + `save_coaching_note` + `manage_profile_and_arc`, shot exclusions (`guest_shot`/`sensor_misread`), equipment-change epochs, and static `/matrix` page (including web-session-only `focus_rules` & `team_links` editors).
3. **Slice 3 — Exact Analytics Engine (`query_golf_analytics`: Impact-First, Mat-Lie, Trends, Bag Gapping & Arcs):**
   - Impact-First session stats, Indoor Mat-Lie Syndrome Auditor (`LowPointDistance` + mat-bounce heuristic), longitudinal `progress_trends` (30/60/90d & before/after), `coaching_arcs` + `season_phase` lockout + 48-hr cold retention gate, 3-stage Practice Architect + Cross-Club Target-Relative Analytics, `<50y` 3-Trajectory Matrix, and Dynamic Strike-Aware Bag Gapping (`P25/Median/P75`, `LandAngle < 45°`, Today's Gear).
4. **Slice 4 — GitHub Pages Client-Side GPU Visual Studio (`/view` + Built-In 2-Click Calibration):**
   - Stream TrackMan's CORS-open Azure MP4s directly in Chrome (desktop & mobile) → `FrontVsRearFOClassifier`, JS static-median structural auto-leveler (`FO` + `DL`), automatic camera-bump fingerprint invalidation, confidence-gated mat-edge `DL` `VP` (with honest abstain + 2-click manual override), `@mediapipe/tasks-vision` GPU Pose (`full` desktop / `lite` mobile fallback), `3:1` Tempo, native `0.25×` slow-mo scrubber, **within-session & cross-session Before-vs-After views**, and one-tap `~450 KB` `JPEG q=90` upload to private **Supabase Storage** (verified on real Android Chrome + MacBook Chrome!).
5. **Slice 5 — Deterministic YouTube Coach Pre-Processor, MVP Live Bay Screen-Vision Caddie & Thin Agent Prompts:**
   - Local zero-dep CLI `tools/ingest_youtube_coach.py` + `/batch-import` upsert into `coach_knowledge` & Postgres `tsvector` search (`search_coaching_history`), plus LLM Coach Model synthesis into `coaching_charter`.
   - `get_caddie_advice` + `yardage_note` (`course_yardage_guides`, EXIF-stripped green-grid snaps in Supabase Storage, strict anti-hallucination & screen-text anti-injection rules), plus thin (`~15`-line) **Gemini Custom Gem prompt** (`gemini.google.com` + Android) and **Antigravity `golf-coach` Skill** both reading from `get_coaching_context`.
6. **Slice 6 — Holistic Course Audit & Tournament Team Strategy (`AC-28`):**
   - Flat `round_shots` SG / Threat Drift / Carry-Over audit (`course_audit` view) and aggregated-only `SECURITY DEFINER` `team_links` RPC powering `get_caddie_advice` team modes (`foursomes`, `greensomes`, `better_ball`, `scramble`).
   - *(Optional future add-ons only if ever desired: unpacked MV3 Chrome portal sync extension beyond [export_trackman_player_data.py](../tools/export_trackman_player_data.py), or a 1-endpoint Cloud Run CV worker if headless inline chat images are ever preferred over 1-tap `/view`.)*

---

## Appendix A: Example User Profile Data (Stored in Supabase, ZERO Hardcoding)

> [!NOTE]
> Populated strictly as per-user database rows via `manage_profile_and_arc(action="onboard")` (and verified absent from `supabase/` and `web/` by `test_no_hardcoded_user_config`):
> - **`golfer_profiles`:** `dexterity='RH'`, `unit_system='imperial'`, `handicap_index=8.0`, `primary_env_context='indoor_mat'`, `season_phase='in_season_peak'`, `coaching_charter={'philosophy': 'external_compound', 'cue_style': 'compound_analogical', 'voice_brief_max_sec': 25, 'preferred_coach_channels': ['@ExampleCoachChannel']}`, `enabled_modules={'mat_lie_auditor': true, 'live_caddie': true, 'short_game_50y': true, 'putting_coach': false}`, `ignored_facility_rep_names=['Bay Rep Example']`, `visual_style='clean_minimalist'`.
> - **`coaching_journal` (Example `feel_cue` Keeper):** `"Skip a flat stone off the ground slightly behind the ball (Driver) or slightly past the ball (Irons)"` (`status='keeper_48h'`).
> - **`coach_knowledge` (Example Channel):** Any user-ingested YouTube golf coaching channel processed via `tools/ingest_youtube_coach.py`.
> - **`team_links` (Configured via `/matrix`):** Opt-in league teammate (`Partner_01`, aggregated stats only).
