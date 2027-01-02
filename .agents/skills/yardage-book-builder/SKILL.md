---
name: yardage-book-builder
description: >-
  Build tour-grade 19-page mobile phone golf yardage books (4.25 in x 8.80 in PDF) for any course using empirical 30-60 day TrackMan golfer telemetry, 1-meter USGS 3DEP Airborne LiDAR green slope heatmaps, wide-corridor satellite OB audits, 400%-zoom diagram alignment verification, plain-English miss zones, and a mandatory performance-coach Maker-Checker review. Use when the user asks to create, update, or rebuild a course yardage book, hole-by-hole gameplan PDF, or pocket strategy guide.
---

# Mobile Yardage Book Builder Runbook

Build deterministic, empirically calibrated 19-page mobile phone yardage books (1 Cover/Key/Index page + 18 self-contained hole screens) for any golfer and any course using the two zero-dependency Python CLIs in `tools/`:

- `tools/fetch_course_geo_lidar.py` — empirical golfer dispersion, Esri `z=18`/`z=19` aerial tiles, 1-meter USGS 3DEP Airborne LiDAR Float32 green slope analysis, and visual audit generators.
- `tools/render_yardage_book.py` — parametric `4.25 in x 8.80 in` phone HTML/PDF renderer with strict plain-English and schema validation.

See [references/strategy_schema.md](./references/strategy_schema.md) for the exact JSON schemas of `course_geo.json`, `green_analysis.json`, and `strategy.json`.

> **Public-Repo Hygiene Rule:** Keep all personal TrackMan exports, course scratch directories, strategies, and rendered PDFs strictly **outside** the git repository (e.g., in the conversation artifact/scratch directory). Never commit personal golfer data into `tools/` or `.agents/`.

## 6-Step Build Procedure

### Step 1: Compute Empirical 30-60 Day Golfer Telemetry (Never Guess Carries)

1. Load active profile/bag context via `get_coaching_context` and pull fresh on-course shot-by-shot data (`tools/export_trackman_player_data.py --browser-auth --rounds 25 --days 60 --out <workdir>/trackman_export.json`). Ignore driving-range practice sessions when calibrating on-course dispersion unless no round data exists.
2. Compute real club carries, shot shape, 50% IQR dispersion, and lie penalties:

```bash
python3 tools/fetch_course_geo_lidar.py golfer-stats \
  --export <workdir>/trackman_export.json \
  --out <workdir>/golfer_stats.json
```

*(Optionally run a second pass with `--course-filter "<Course Name>"` to measure course-specific lie penalties like scrub, rough, or pine straw.)*

3. Always use the golfer's empirical **net finish** (`start_dir_med_deg` + `curve_med_y` -> `net_side_med_y`), NOT raw curve alone, when selecting fairway aim lines. Use `lat_iqr_half_y` / `dep_iqr_half_y` for the real 50% dispersion ovals and check `lat_1sd_y` against OB lines.

### Step 2: Assemble Course Geo, Aerial Tiles & 1-Meter USGS 3DEP LiDAR

1. Build `<workdir>/course_geo.json` (format in [references/strategy_schema.md](./references/strategy_schema.md)) from OpenStreetMap Overpass geometry (`golf=hole`, `golf=green`, `golf=tee`) reconciled with the actual scorecard/TrackMan tee locations and hole elevation changes.
2. Download `z=18` wide OB corridor tiles and `z=19` 6-inch aerial green tiles:

```bash
python3 tools/fetch_course_geo_lidar.py fetch-tiles \
  --course-geo <workdir>/course_geo.json \
  --tiles-dir <workdir>/tiles
```

3. For U.S. courses, download real 1-meter USGS 3DEP Airborne LiDAR Float32 DEM grids and compute non-round slope heatmaps, downhill fall-line arrows, surround drops, and inner-shelf optimal targets:

```bash
python3 tools/fetch_course_geo_lidar.py fetch-lidar \
  --course-geo <workdir>/course_geo.json \
  --out <workdir>/green_lidar.json

python3 tools/fetch_course_geo_lidar.py analyze-lidar \
  --course-geo <workdir>/course_geo.json \
  --lidar <workdir>/green_lidar.json \
  --out <workdir>/green_analysis.json
```

*(For non-U.S. courses without USGS 3DEP coverage, provide measured/open national LiDAR DEM grids in the same `green_lidar.json` schema, or explicitly default to center-green dispersion math with `green_slope_known = false` — never fabricate slopes.)*

### Step 3: Mandatory Visual OB Audit (`±120y`) & 400%-Zoom Diagram Alignment

Never trust generic web copy claiming "no OB" or eyeball 100%-zoom course diagrams. Generate the visual verification sheets:

```bash
python3 tools/fetch_course_geo_lidar.py build-audits \
  --course-geo <workdir>/course_geo.json \
  --tiles-dir <workdir>/tiles \
  --out-dir <workdir>/audits \
  --diagrams-dir <workdir>/diagrams \
  --strategy <workdir>/strategy.json
```

Render both HTML files to PDF/images and visually inspect every hole before trusting your coordinates:

1. **OB Satellite, Parcel & Utility-Clearing Audit (`ob_satellite_audit.html`):** Scan `±120y` left and right of all 18 holes for roads, houses, fences, ranges, or water boundaries — cross-checked against:
   - OpenStreetMap `golf=hole` centerlines + `highway`/`building`/`power` features (**NEVER** place an OB line where an adjacent golf hole sits),
   - Public state/county **Tax Parcel Boundary** GIS layers (e.g., `VA_Parcels`) for property-line perimeter fences & residential backyards even under tree cover, and
   - **LiDAR outer tree-clearing edge + county 3-inch leaf-off orthos** wherever a `power=line` utility corridor runs inside the golf club's parcel (the fence sits right at the cleared edge behind the trees, NOT under the overhead wires!).
   - Anchor every verified OB line using exact GPS polyline coordinates (`["L"|"R", [[x1, y1], ...], label]`) when roads or fences angle across the map, and configure trouble-side tee setup.
2. **400%-Zoom Green Alignment Audit (`green_zoom_diagram_audit.html`):** Bright mowed aprons surrounding darker putting greens routinely fool 100%-zoom eyeballing. Verify every `green_xy` target dot sits strictly inside the true dark putting surface on the 5% coordinate grid, and confirm every `tee_xy` sits on the actual tee pad played.

### Step 4: Author Strategy Config Under Hard On-Course & UX Guardrails

Create `<workdir>/strategy.json` (schema in [references/strategy_schema.md](./references/strategy_schema.md)). Every hole MUST pass all seven guardrails:

1. **Fairway-First Aim Lines:** Never give away the fairway unless an acute dogleg or hazard forces a layup/angle. Aim lines must stay inside the playable fairway corridor and reflect true empirical net finish (`start_dir + curve`).
2. **Zero Out-of-Play Aim Targets:** Never aim a tee shot OR approach shot off the green, over the back, or into trouble.
3. **Trouble-Side Tee Box Setup (`LEFT | CENTER | RIGHT`):** Always tee up on the **OB / trouble side** (`LEFT` when OB/water is left; `RIGHT` when OB/water is right) to angle away from penalty strokes. Confirm the golfer's `1σ` miss clears OB.
4. **Non-Round LiDAR Front/Middle/Back (`F / M / B`) Green Targets & Clean Pin-Agnostic Main Maps:** Keep shot target lines/ovals strictly to **Par 4 / Par 5 tee shots**—do **NOT** draw static approach dashed lines, green target dots, or Par 3 tee-to-green shot targets on the main map (since pin placement varies by day). Instead, plot three color-coded safe shelf targets (**`F`** blue Front, **`M`** purple Middle, **`B`** amber Back) strictly inside the LiDAR green zoom's flat/mild inner shelf (`<=3%` green or `3-4.5%` lime), never on `>6%` red cliff edges or water/bunker edges, and cap any red-cliff third back onto the safe middle shelf (`Mid-Ctr!`). Render 2-foot surround elevation contours (and 5-foot aerial hole contours) with **downhill slope arrows** so built-up plateaus and cliffs read immediately. When a severe back drop-off exists, cap deep-rough/scrub recovery clubs at the front edge or safe apron so a flyer cannot go long-dead.
5. **Never Mark Safe Shaved Aprons as Red `DEAD`:** A closely mowed fairway apron short of a green is a high-percentage recovery, NOT a dead miss. Reserve red `DEAD` markers strictly for steep cliff runoffs, deep bunkers, OB, or water.
6. **100% Plain English, Frosted Translucency & Edge-Anchored Overlays:** Cryptic shorthand (`Open PS`, `R/Sc`, `Sc/Sand`, `GS Sand`) is strictly prohibited and automatically rejected by `render_yardage_book.py`. Use high-contrast purple target lines with white halos (`#9333EA`), real scaled 50% dispersion ovals, color-coded translucent miss zones, **frosted translucent on-map text boxes (`fill-opacity ~0.72–0.78`) pushed to screen margins** so no label ever obscures a lake, outcrop, bunker, or fairway, exact multi-sightline `carry_callouts` on water/hazard holes, subtle LiDAR topographic contour lines (`2 ft` green surrounds + `5 ft` hole corridors), a Tour Carry/Run-Out cover bar, a Front/Mid/Back green depth strip, and a per-hole `IF YOU MISS` strip.
7. **Balanced Scoring Modes (`ATTACK | SELECTIVE | MANAGE`):** Avoid overly timid par-protection when the data supports scoring. Mark `ATTACK` when the golfer's tee shot reliably leaves a tight scoring wedge (`<= ±5y` lateral dispersion) into a receptive LiDAR green, or on reachable par 5s with safe aprons. Mark `MANAGE` on true stroke-index, OB-guarded, or severe-cliff holes.
8. **Contoured Hazard Shapes, Crisp Putting-Green Outlines & Tree-Canopy Clearance (All Courses — Aerial AND Diagram Books):**
   - **Never draw coarse 4-corner rectangles for hazards or tree lines.** On BOTH aerial courses and official-diagram courses, trace organic contoured polygons directly from exact OSM GPS vertices (`golf=bunker`, `natural=water`, `osm_green_local`) and real LiDAR canopy height (`HeightAboveGround >= 4.0m` un-dilated inner edge) or official cutout canopy masks, extending across the **FULL play area past every green (including Par 3s!)** and separating **dense punch-out `WOODS`/`PUNCH` (`red` hatch)** from **sparse bump-out trees (`yellow` dashed)**—strictly enforcing `>= 22y` clearance from every neighboring hole's OSM centerline. Do NOT use static red `X` markers on the main map; full-hole hazard edge polygons carry the dead-zone story cleanly.
   - **Always outline the putting-green boundary on the main hole map** (matching the crisp white Green Zoom outline): `render_yardage_book.py` automatically projects `osm_green_local` onto real aerial maps (essential on dormant winter turf), and diagram-based books should populate `green_outline_poly` via exact 2D similarity projection so the true putting surface stands out clearly from shaved collars/aprons.
   - On aerial-only courses, project **all** tees, aim/landing points, bunkers, water, and tree lines in **one unified primary-tee GPS frame** (never offset from an alternate tee pad), fetch compact single-plate county/state 3-inch ortho JPEGs via `tools/fetch_course_geo_lidar.py fetch-highres` (`--highres-dir`) with automatic graceful fallback to Esri `z=18`/`z=19` tiles, and assert zero canopy collisions along the target line, landing zone, and pill labels before handoff.

### Step 5: Mandatory Performance-Coach Maker-Checker Gate

Before delivering the final PDF, render a draft and invoke an independent coaching review subagent (`invoke_subagent`) to audit all 18 holes strictly for:

- OB `1σ` dispersion exposure on tee shots
- Back-cliff over-clubbing traps from off-fairway lies
- Missed scoring opportunities (`ATTACK` vs. `SELECTIVE` vs. `MANAGE` calibration)
- Exact consistency between the main hole diagram dot, the LiDAR green target, and the written `TEE SHOT / APPROACH / DEAD MISS / IF YOU MISS` text

Apply every valid correction and re-run the 400%-zoom diagram alignment check for any hole whose `green_xy` moved.

### Step 6: Render Final 19-Page Phone PDF, Visually Verify All 19 Pages & Sync

```bash
python3 tools/render_yardage_book.py \
  --course-geo <workdir>/course_geo.json \
  --lidar-analysis <workdir>/green_analysis.json \
  --strategy <workdir>/strategy.json \
  --tiles-dir <workdir>/tiles \
  --diagrams-dir <workdir>/diagrams \
  --out-html <workdir>/yardage_book.html \
  --out-pdf <output_dir>/<course_slug>_phone_yardage_book.pdf
```

*(Omit `--diagrams-dir` if no official hole diagrams are available; the renderer automatically falls back to `z=18` Esri aerial hole corridors.)*

**Final Verification Gate (Required Before Handoff):**
1. Inspect **all 19 rendered PDF pages** visually via `read_file` (`DocumentOptions` `ContentLayers=["page_image"]`, pages `1-10` and `11-19`) to confirm zero clipped pills, zero blank/black satellite insets, clean OB lines, and properly centered putting-surface target dots.
2. Confirm zero personal files were written inside the git repository (`git status`).
3. Persist the finalized course gameplan summary to Supabase via `save_coaching_note(entry_type="yardage_note", ...)`.
