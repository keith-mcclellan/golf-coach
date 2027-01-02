#!/usr/bin/env python3
"""Zero-dependency Golf Course Geometry, 1m USGS 3DEP LiDAR, Aerial Tile & Golfer Dispersion CLI.

Deterministic preprocessing engine for building tour-grade mobile golf yardage books on any U.S. course.
Uses pure Python stdlib (no third-party packages required).

Subcommands:
  golfer-stats   Compute true 30-60 day on-course carries, shot shape, 50% IQR dispersion & lie ratios
                 from an export_trackman_player_data.py JSON export.
  fetch-tiles    Download Esri World Imagery z=18 (OB corridors) & z=19 (6-inch greens) tiles for a course.
  fetch-lidar    Download 1-meter USGS 3DEP Airborne LiDAR Float32 DEM grids for all 18 greens.
  analyze-lidar  Compute real slope heatmaps (<=3% flat vs >6% cliff), downhill fall-line arrows,
                 surround drop-offs, optimal non-extreme green targets & visual LiDAR audit HTML.
  build-audits   Generate wide-corridor OB satellite audit HTML and 400%-zoom diagram green-alignment HTML.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import statistics
import struct
import sys
import time
from typing import Any
import urllib.parse
import urllib.request
import zlib

M2Y = 1.0936133
Y2M = 1.0 / M2Y
M2FT = 3.2808399

USGS_3DEP_URL = (
    "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
)
ESRI_TILE_URL = (
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
)
USER_AGENT = "HolisticGolfCoach/5.0 (course-geo-lidar-cli)"


# =============================================================================
# 1. Pure Coordinate, Tile & Image Geometry Helpers
# =============================================================================

def png_dims(path: Path) -> tuple[int, int]:
    """Read (width, height) from a PNG header without external libraries."""
    header = path.read_bytes()[:24]
    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Not a valid PNG file: {path}")
    w, h = struct.unpack(">II", header[16:24])
    return int(w), int(h)


def latlon_to_3857(lat: float, lon: float) -> tuple[float, float]:
    """Convert WGS84 (lat, lon) degrees to Web Mercator EPSG:3857 meters."""
    x = lon * 20037508.34 / 180.0
    y = math.log(math.tan((90.0 + lat) * math.pi / 360.0)) / (math.pi / 180.0)
    y = y * 20037508.34 / 180.0
    return x, y


def latlon_to_merc_px(lat: float, lon: float, z: int) -> tuple[float, float]:
    """Convert WGS84 (lat, lon) degrees to Web Mercator pixel coordinates at zoom z."""
    n = 256.0 * (2 ** z)
    mx = (lon + 180.0) / 360.0 * n
    lat_r = math.radians(lat)
    my = (1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n
    return mx, my


def yds_per_merc_px(lat: float, z: int) -> float:
    """Ground yards represented by 1 Web Mercator pixel at latitude lat and zoom z."""
    m_per_px = 156543.03392 * math.cos(math.radians(lat)) / (2 ** z)
    return m_per_px * M2Y


def tile_coords_for_rotated_box(
    cx_m: float,
    cy_m: float,
    half_w_m: float,
    half_h_m: float,
    bearing_deg: float,
) -> list[tuple[int, int]]:
    """Return all (tx, ty) XYZ tile indices intersecting a rotated Mercator pixel box."""
    rad = math.radians(bearing_deg)
    cos_b, sin_b = math.cos(rad), math.sin(rad)
    corners = []
    for sx in (-half_w_m, half_w_m):
        for sy in (-half_h_m, half_h_m):
            mx = cx_m + sx * cos_b - sy * sin_b
            my = cy_m + sx * sin_b + sy * cos_b
            corners.append((mx, my))
    min_tx = int(math.floor(min(c[0] for c in corners) / 256.0))
    max_tx = int(math.floor(max(c[0] for c in corners) / 256.0))
    min_ty = int(math.floor(min(c[1] for c in corners) / 256.0))
    max_ty = int(math.floor(max(c[1] for c in corners) / 256.0))
    return [(tx, ty) for tx in range(min_tx, max_tx + 1) for ty in range(min_ty, max_ty + 1)]


def tiles_for_rotated_box(
    cx_m: float,
    cy_m: float,
    half_w_m: float,
    half_h_m: float,
    bearing_deg: float,
    z: int,
    tiles_dir: Path,
) -> list[tuple[int, int, Path]]:
    """Return cached local tile files (tx, ty, path) covering a rotated Mercator box."""
    out = []
    for tx, ty in tile_coords_for_rotated_box(cx_m, cy_m, half_w_m, half_h_m, bearing_deg):
        p = tiles_dir / str(z) / f"{tx}_{ty}.jpg"
        if p.exists():
            out.append((tx, ty, p))
    return out


# =============================================================================
# 2. Pure-Python Float32 TIFF Parser (Striped & Tiled, Raw & Deflate)
# =============================================================================

def parse_float32_tiff(data: bytes) -> tuple[int, int, list[list[float]]]:
    """Parse a single-band 32-bit float classic TIFF (striped or tiled, uncompressed or Deflate)."""
    if len(data) < 8 or data[:2] not in (b"II", b"MM"):
        raise ValueError("Not a valid TIFF byte stream")
    endian = "<" if data[:2] == b"II" else ">"
    magic, ifd_off = struct.unpack(endian + "HI", data[2:8])
    if magic != 42:
        raise ValueError(f"Unsupported TIFF magic (expected classic 42): {magic}")

    n_entries = struct.unpack(endian + "H", data[ifd_off:ifd_off + 2])[0]
    tags: dict[int, list[Any]] = {}
    pos = ifd_off + 2
    type_sizes = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8}
    type_fmts = {1: "B", 3: "H", 4: "I", 12: "d"}

    for _ in range(n_entries):
        tag, typ, cnt, val_off = struct.unpack(endian + "HHII", data[pos:pos + 12])
        pos += 12
        sz = type_sizes.get(typ, 1) * cnt
        if sz <= 4:
            raw = data[pos - 4:pos]
            if typ in type_fmts:
                vals = list(struct.unpack(endian + type_fmts[typ] * cnt, raw[:sz]))
            else:
                vals = [val_off]
        else:
            raw = data[val_off:val_off + sz]
            if typ in type_fmts:
                vals = list(struct.unpack(endian + type_fmts[typ] * cnt, raw))
            else:
                vals = [val_off]
        tags[tag] = vals

    w = int(tags[256][0])
    h = int(tags[257][0])
    comp = int(tags.get(259, [1])[0])
    bps = int(tags[258][0])
    if bps != 32:
        raise ValueError(f"Expected 32-bit float TIFF, got {bps}-bit")

    def decode_chunk(raw_chunk: bytes) -> bytes:
        if comp == 1:
            return raw_chunk
        if comp in (8, 32946):
            return zlib.decompress(raw_chunk)
        raise ValueError(f"Unsupported TIFF compression code: {comp}")

    if 273 in tags:
        offsets, byte_counts = tags[273], tags[279]
        buf = bytearray()
        for off, bc in zip(offsets, byte_counts):
            buf.extend(decode_chunk(data[off:off + bc]))
        floats = struct.unpack(endian + f"{w * h}f", buf[:w * h * 4])
        return w, h, [list(floats[r * w:(r + 1) * w]) for r in range(h)]

    if 324 in tags:
        tw, th = int(tags[322][0]), int(tags[323][0])
        offsets, byte_counts = tags[324], tags[325]
        nx = (w + tw - 1) // tw
        grid = [[0.0] * w for _ in range(h)]
        for idx, (off, bc) in enumerate(zip(offsets, byte_counts)):
            chunk = decode_chunk(data[off:off + bc])
            vals = struct.unpack(endian + f"{tw * th}f", chunk[:tw * th * 4])
            tx, ty = idx % nx, idx // nx
            for r in range(th):
                gy = ty * th + r
                if gy >= h:
                    break
                for c in range(tw):
                    gx = tx * tw + c
                    if gx >= w:
                        break
                    grid[gy][gx] = float(vals[r * tw + c])
        return w, h, grid

    raise ValueError(f"Neither strip (273) nor tile (324) tags present in TIFF: {sorted(tags.keys())}")


# =============================================================================
# 3. 2D Polygon & LiDAR Slope Analysis Engine
# =============================================================================

def point_in_poly(x: float, y: float, poly: list[list[float]] | list[tuple[float, float]]) -> bool:
    """Ray-casting point-in-polygon check."""
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def dist_to_poly_edge(x: float, y: float, poly: list[list[float]] | list[tuple[float, float]]) -> float:
    """Minimum Euclidean distance from (x, y) to any segment of closed polygon poly."""
    best = 1e9
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i][0], poly[i][1]
        x2, y2 = poly[(i + 1) % n][0], poly[(i + 1) % n][1]
        dx, dy = x2 - x1, y2 - y1
        l2 = dx * dx + dy * dy
        if l2 < 1e-9:
            d = math.hypot(x - x1, y - y1)
        else:
            t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / l2))
            d = math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
        if d < best:
            best = d
    return best


def smooth_grid(grid: list[list[float]]) -> list[list[float]]:
    """Gentle 3x3 Gaussian smoothing to suppress single-pixel LiDAR jitter while preserving real contours."""
    n_rows = len(grid)
    n_cols = len(grid[0])
    out = [[0.0] * n_cols for _ in range(n_rows)]
    ker = ((1, 2, 1), (2, 4, 2), (1, 2, 1))
    for r in range(n_rows):
        for c in range(n_cols):
            acc = 0.0
            w = 0.0
            for dr in (-1, 0, 1):
                rr = max(0, min(n_rows - 1, r + dr))
                for dc in (-1, 0, 1):
                    cc = max(0, min(n_cols - 1, c + dc))
                    kw = ker[dr + 1][dc + 1]
                    acc += grid[rr][cc] * kw
                    w += kw
            out[r][c] = acc / w
    return out


def sample_bilinear(grid: list[list[float]], half_m: float, east_m: float, north_m: float) -> float:
    """Bilinearly sample an N x N north-up elevation grid covering [-half_m, +half_m] around center."""
    n = len(grid)
    cell = (2.0 * half_m) / n
    cf = (east_m + half_m) / cell - 0.5
    rf = (half_m - north_m) / cell - 0.5
    c0 = max(0, min(n - 2, int(math.floor(cf))))
    r0 = max(0, min(n - 2, int(math.floor(rf))))
    fc = max(0.0, min(1.0, cf - c0))
    fr = max(0.0, min(1.0, rf - r0))
    v00 = grid[r0][c0]
    v10 = grid[r0][c0 + 1]
    v01 = grid[r0 + 1][c0]
    v11 = grid[r0 + 1][c0 + 1]
    return v00 * (1 - fc) * (1 - fr) + v10 * fc * (1 - fr) + v01 * (1 - fc) * fr + v11 * fc * fr


def analyze_green_lidar(
    poly_rf: list[list[float]],
    bearing_deg: float,
    grid_m: list[list[float]],
    half_m_ground: float,
    app_sigma_y: tuple[float, float] = (7.5, 8.0),
    step_y: float = 1.5,
    apply_smoothing: bool = True,
) -> dict[str, Any]:
    """Compute real non-round slope map, surround drops & non-extreme safe target for one green.

    Coordinates `poly_rf` are (right_yds, forward_yds) in the hole's approach bearing frame.
    """
    rad = math.radians(bearing_deg)
    sin_b, cos_b = math.sin(rad), math.cos(rad)
    grid = smooth_grid(grid_m) if apply_smoothing else grid_m

    def rf_to_en_m(ry: float, fy: float) -> tuple[float, float]:
        return (ry * cos_b + fy * sin_b) * Y2M, (-ry * sin_b + fy * cos_b) * Y2M

    def elev_rf(ry: float, fy: float) -> float:
        em, nm = rf_to_en_m(ry, fy)
        return sample_bilinear(grid, half_m_ground, em, nm)

    xs = [p[0] for p in poly_rf]
    ys = [p[1] for p in poly_rf]
    min_r, max_r = min(xs), max(xs)
    min_f, max_f = min(ys), max(ys)
    gw = max_r - min_r
    gd = max_f - min_f

    h_step_m = 1.5  # 3m (~10 ft) central-difference span matching green-reading slope scale
    cells: list[dict[str, float]] = []
    in_elevs: list[float] = []
    in_slopes: list[float] = []

    n_r = int((max_r - min_r + 2.0) / step_y) + 1
    n_f = int((max_f - min_f + 2.0) / step_y) + 1
    r_vals = [min_r - 0.5 + i * step_y for i in range(n_r)]
    f_vals = [min_f - 0.5 + i * step_y for i in range(n_f)]

    for ry in r_vals:
        for fy in f_vals:
            if not point_in_poly(ry, fy, poly_rf):
                continue
            z = elev_rf(ry, fy)
            z_rp = elev_rf(ry + h_step_m * M2Y, fy)
            z_rm = elev_rf(ry - h_step_m * M2Y, fy)
            z_fp = elev_rf(ry, fy + h_step_m * M2Y)
            z_fm = elev_rf(ry, fy - h_step_m * M2Y)
            dz_dr = (z_rp - z_rm) / (2.0 * h_step_m)
            dz_df = (z_fp - z_fm) / (2.0 * h_step_m)
            slope_pct = math.hypot(dz_dr, dz_df) * 100.0
            edge_d = dist_to_poly_edge(ry, fy, poly_rf)
            in_elevs.append(z)
            in_slopes.append(slope_pct)
            cells.append({
                "r": round(ry, 2),
                "f": round(fy, 2),
                "z": round(z, 3),
                "s": round(slope_pct, 2),
                "fr": round(-dz_dr, 4),
                "ff": round(-dz_df, 4),
                "ed": round(edge_d, 2),
            })

    if not cells:
        raise ValueError("Green polygon produced zero interior LiDAR sample cells")

    z_ctr = elev_rf(0.0, 0.0)
    drops_ft = {
        "short": round((elev_rf(0.0, min_f - 6.0) - z_ctr) * M2FT, 1),
        "long": round((elev_rf(0.0, max_f + 6.0) - z_ctr) * M2FT, 1),
        "left": round((elev_rf(min_r - 6.0, 0.0) - z_ctr) * M2FT, 1),
        "right": round((elev_rf(max_r + 6.0, 0.0) - z_ctr) * M2FT, 1),
    }

    # Expected holdable green score under Gaussian approach dispersion + off-green cliff penalty
    sig_r, sig_f = app_sigma_y
    eval_pts: list[tuple[float, float, float]] = []
    for c in cells:
        s = c["s"]
        if s <= 3.0:
            q = 1.0
        elif s <= 4.5:
            q = 0.75
        elif s <= 6.0:
            q = 0.35
        else:
            q = 0.05
        q *= min(1.0, 0.55 + 0.15 * c["ed"])
        eval_pts.append((c["r"], c["f"], q))

    n_ro = int((max_r - min_r + 24.0) / 3.0) + 1
    n_fo = int((max_f - min_f + 24.0) / 3.0) + 1
    for i in range(n_ro):
        r_out = min_r - 12.0 + i * 3.0
        for j in range(n_fo):
            f_out = min_f - 12.0 + j * 3.0
            if point_in_poly(r_out, f_out, poly_rf):
                continue
            drop_ft = (z_ctr - elev_rf(r_out, f_out)) * M2FT
            pen = -0.25 - 0.18 * max(0.0, drop_ft - 1.5)
            eval_pts.append((r_out, f_out, pen))

    # Enforce non-extreme inner-core constraint (>= 24% inset from edges, at least 5y on normal greens)
    min_edge_req = min(5.5, min(gw, gd) * 0.24)
    cands = [c for c in cells if c["ed"] >= min_edge_req and c["s"] <= 6.5]
    if not cands:
        cands = [c for c in cells if c["ed"] >= min_edge_req] or cells

    best_score = -1e18
    best_r, best_f = 0.0, 0.0
    for cand in cands:
        cr, cf = cand["r"], cand["f"]
        sc = 0.0
        for er, ef, eq in eval_pts:
            w = math.exp(-0.5 * (((er - cr) / sig_r) ** 2 + ((ef - cf) / sig_f) ** 2))
            sc += w * eq
        sc += 0.5 * max(0.0, 5.0 - cand["s"])
        if sc > best_score:
            best_score = sc
            best_r, best_f = cr, cf

    flat_pct = sum(1 for s in in_slopes if s <= 3.5) / len(in_slopes) * 100.0
    med_s = sorted(in_slopes)[len(in_slopes) // 2]
    e_rng_ft = (max(in_elevs) - min(in_elevs)) * M2FT

    return {
        "green_width_y": round(gw, 1),
        "green_depth_y": round(gd, 1),
        "elev_range_in_green_ft": round(e_rng_ft, 1),
        "flat_pct_le_3_5": round(flat_pct, 1),
        "median_slope_pct": round(med_s, 2),
        "drops_ft": drops_ft,
        "opt_rf_yds": [round(best_r, 1), round(best_f, 1)],
        "step_y": step_y,
        "cells": cells,
    }


# =============================================================================
# 4. Golfer Real On-Course Carries, Shot Shape, 50% Dispersion & Lie Engine
# =============================================================================

def _iqr_half(sorted_vals: list[float]) -> float:
    n = len(sorted_vals)
    if n < 2:
        return 0.0
    q25 = sorted_vals[int(0.25 * (n - 1))]
    q75 = sorted_vals[int(0.75 * (n - 1))]
    return (q75 - q25) / 2.0


def compute_golfer_dispersion(
    export_data: dict[str, Any],
    *,
    min_shots: int = 5,
    exclude_team: bool = True,
    course_filter: str | None = None,
) -> dict[str, Any]:
    """Compute real on-course club carries, net shot shape, 50% IQR dispersion & lie ratios."""
    rounds = export_data.get("virtual_rounds", [])
    clean_rounds = []
    for r in rounds:
        if r.get("is_completed") is False:
            continue
        if exclude_team and r.get("is_team_scorecard"):
            continue
        if course_filter and course_filter.lower() not in (r.get("course") or "").lower():
            continue
        clean_rounds.append(r)

    by_club: dict[str, list[tuple[float, float, float, float, float, float]]] = defaultdict(list)
    lie_ratios: dict[str, list[tuple[float, float]]] = defaultdict(list)

    for r in clean_rounds:
        for h in r.get("holes", []):
            for s in h.get("shots", []):
                lie = s.get("launch_lie") or ""
                cl = s.get("club") or ""
                m = s.get("metrics") or {}
                c = m.get("carry_yds")
                tot = m.get("total_yds")
                ca = m.get("carry_actual_yds")
                ta = m.get("total_actual_yds")
                cs = m.get("carry_side_ft")
                ts = m.get("total_side_ft")
                crv = m.get("curve_ft")
                ld = m.get("launch_direction_deg")
                if not c or c < 40:
                    continue
                if lie in ("Tee", "Fairway") and cs is not None:
                    by_club[cl].append((
                        float(c),
                        float(tot if tot is not None else c),
                        float(cs) / 3.0,
                        float(ts if ts is not None else cs) / 3.0,
                        float(crv or 0.0) / 3.0,
                        float(ld or 0.0),
                    ))
                elif lie in ("Rough", "Scrub", "Pinestraw", "Sand") and ca and c > 50:
                    ratio = float(ca) / float(c)
                    if ratio >= 0.50:  # exclude tree ricochets
                        roll = float(ta - ca) if (ta is not None and ca is not None) else 0.0
                        lie_ratios[lie].append((ratio, roll))

    clubs_out: dict[str, dict[str, Any]] = {}
    for cl, rows in sorted(by_club.items()):
        if len(rows) < min_shots:
            continue
        med_c_raw = statistics.median(x[0] for x in rows)
        # Filter extreme tops/duffs (<65% of club median carry)
        clean = [x for x in rows if x[0] >= med_c_raw * 0.65]
        if len(clean) < min_shots:
            continue
        cs = sorted(x[0] for x in clean)
        ts = sorted(x[1] for x in clean)
        is_wood = any(k in cl.lower() for k in ("driver", "wood", "hybrid"))
        sides = sorted(x[3] if is_wood else x[2] for x in clean)
        crvs = [x[4] for x in clean]
        lds = [x[5] for x in clean]
        clubs_out[cl] = {
            "n": len(clean),
            "carry_med_y": round(statistics.median(cs), 1),
            "carry_p25_y": round(cs[int(0.25 * (len(cs) - 1))], 1),
            "total_med_y": round(statistics.median(ts), 1),
            "total_p25_y": round(ts[int(0.25 * (len(ts) - 1))], 1),
            "net_side_med_y": round(statistics.median(sides), 1),
            "curve_med_y": round(statistics.median(crvs), 1),
            "start_dir_med_deg": round(statistics.median(lds), 1),
            "lat_iqr_half_y": round(_iqr_half(sides), 1),
            "dep_iqr_half_y": round(_iqr_half(ts if is_wood else cs), 1),
            "lat_1sd_y": round(statistics.stdev(sides), 1) if len(sides) > 1 else 0.0,
        }

    lies_out: dict[str, dict[str, Any]] = {}
    for lie, vals in sorted(lie_ratios.items()):
        if not vals:
            continue
        lies_out[lie] = {
            "n": len(vals),
            "carry_retention_pct": round(statistics.median(v[0] for v in vals) * 100.0, 1),
            "median_roll_y": round(statistics.median(v[1] for v in vals), 1),
        }

    return {
        "rounds_analyzed": len(clean_rounds),
        "course_filter": course_filter,
        "clubs": clubs_out,
        "lie_penalties": lies_out,
    }


# =============================================================================
# 5. Network Fetchers & Visual Audit Builders
# =============================================================================

def fetch_course_tiles(geo: dict[str, Any], tiles_dir: Path) -> int:
    """Download Esri World Imagery z=18 (OB corridors) & z=19 (green zooms) tiles."""
    needed: set[tuple[int, int, int]] = set()
    for hn_s, h in geo["holes"].items():
        tlat, tlon = h["tee_latlon"]
        glat, glon = h["gc_latlon"]
        bearing = h["bearing_deg"]

        # z=18 wide OB corridor covering tee-to-green + 120y left/right
        clat, clon = 0.5 * (tlat + glat), 0.5 * (tlon + glon)
        y18 = yds_per_merc_px(clat, 18)
        cx18, cy18 = latlon_to_merc_px(clat, clon, 18)
        tx18, ty18 = latlon_to_merc_px(tlat, tlon, 18)
        gx18, gy18 = latlon_to_merc_px(glat, glon, 18)
        hole_m = math.hypot(gx18 - tx18, gy18 - ty18)
        for tx, ty in tile_coords_for_rotated_box(cx18, cy18, 190.0 / y18, hole_m * 0.5 + 85.0 / y18, bearing):
            needed.add((18, tx, ty))

        # z=19 6-inch aerial green inset (+/- 45y around green center)
        y19 = yds_per_merc_px(glat, 19)
        cx19, cy19 = latlon_to_merc_px(glat, glon, 19)
        for tx, ty in tile_coords_for_rotated_box(cx19, cy19, 45.0 / y19, 48.0 / y19, bearing):
            needed.add((19, tx, ty))

    downloaded = 0
    for z, tx, ty in sorted(needed):
        out_p = tiles_dir / str(z) / f"{tx}_{ty}.jpg"
        if out_p.exists():
            continue
        out_p.parent.mkdir(parents=True, exist_ok=True)
        url = ESRI_TILE_URL.format(z=z, y=ty, x=tx)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=15) as resp:
            out_p.write_bytes(resp.read())
        downloaded += 1
    return downloaded


def fetch_course_lidar(geo: dict[str, Any], out_path: Path, half_m_ground: float = 38.0, size: int = 76) -> dict[str, Any]:
    """Fetch 1-meter USGS 3DEP Airborne LiDAR Float32 DEM grids for all 18 greens (with retry & resume)."""
    if out_path.exists():
        try:
            out: dict[str, Any] = json.loads(out_path.read_text())
        except Exception:
            out = {"source": "USGS 3DEP 1m Airborne LiDAR (EPSG:3857)", "holes": {}}
    else:
        out = {"source": "USGS 3DEP 1m Airborne LiDAR (EPSG:3857)", "holes": {}}
    out.setdefault("holes", {})
    for hn in sorted(int(k) for k in geo["holes"].keys()):
        if str(hn) in out["holes"] and out["holes"][str(hn)].get("grid_m"):
            continue
        h = geo["holes"][str(hn)]
        glat, glon = h["gc_latlon"]
        cos_lat = math.cos(math.radians(glat))
        half_merc = half_m_ground / cos_lat
        cx, cy = latlon_to_3857(glat, glon)
        bbox = f"{cx - half_merc:.3f},{cy - half_merc:.3f},{cx + half_merc:.3f},{cy + half_merc:.3f}"
        params = urllib.parse.urlencode({
            "bbox": bbox,
            "bboxSR": "3857",
            "imageSR": "3857",
            "size": f"{size},{size}",
            "format": "tiff",
            "pixelType": "F32",
            "interpolation": "RSP_BilinearInterpolation",
            "f": "image",
        })
        req = urllib.request.Request(f"{USGS_3DEP_URL}?{params}", headers={"User-Agent": USER_AGENT})
        tiff_bytes: bytes | None = None
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=45) as resp:
                    tiff_bytes = resp.read()
                break
            except Exception as exc:
                last_err = exc
                time.sleep(1.5 * (attempt + 1))
        if tiff_bytes is None:
            raise RuntimeError(f"USGS 3DEP LiDAR fetch failed on hole #{hn}: {last_err}") from last_err
        _, _, grid = parse_float32_tiff(tiff_bytes)
        vals = [v for row in grid for v in row if math.isfinite(v) and v > -100.0]
        vmin, vmax = min(vals), max(vals)
        out["holes"][str(hn)] = {
            "gc_latlon": [glat, glon],
            "half_m_ground": half_m_ground,
            "size": size,
            "cell_m": round((2.0 * half_m_ground) / size, 4),
            "elev_min_m": round(vmin, 3),
            "elev_max_m": round(vmax, 3),
            "elev_range_ft": round((vmax - vmin) * M2FT, 2),
            "grid_m": [[round(v, 3) for v in row] for row in grid],
        }
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(out))
    return out


def build_ob_audit_html(geo: dict[str, Any], tiles_dir: Path, out_html: Path) -> None:
    """Render a 2-page wide-corridor z=18 satellite OB audit sheet (±120y left/right of all 18 holes)."""
    cards = []
    for hn in sorted(int(k) for k in geo["holes"].keys()):
        h = geo["holes"][str(hn)]
        tlat, tlon = h["tee_latlon"]
        glat, glon = h["gc_latlon"]
        clat, clon = 0.5 * (tlat + glat), 0.5 * (tlon + glon)
        bearing = h["bearing_deg"]
        y_per_px = yds_per_merc_px(clat, 18)
        cx, cy = latlon_to_merc_px(clat, clon, 18)
        tx, ty = latlon_to_merc_px(tlat, tlon, 18)
        gx, gy = latlon_to_merc_px(glat, glon, 18)
        hole_yds = math.hypot(gx - tx, gy - ty) * y_per_px
        W, H = 200.0, 320.0
        view_h_y = max(240.0, hole_yds + 80.0)
        scale_y = H / view_h_y
        svg_from_merc = scale_y * y_per_px
        tiles = tiles_for_rotated_box(
            cx, cy, (W * 0.5) / svg_from_merc + 20.0, (H * 0.5) / svg_from_merc + 20.0, bearing, 18, tiles_dir
        )
        imgs = "\n".join(
            f'<image href="file://{p}" x="{ix * 256 - cx:.1f}" y="{iy * 256 - cy:.1f}" width="256.6" height="256.6" />'
            for ix, iy, p in tiles
        )
        rad = math.radians(-bearing)

        def m2s(mx: float, my: float) -> tuple[float, float]:
            dx, dy = (mx - cx) * svg_from_merc, (my - cy) * svg_from_merc
            return W * 0.5 + dx * math.cos(rad) - dy * math.sin(rad), H * 0.5 + dx * math.sin(rad) + dy * math.cos(rad)

        stx, sty = m2s(tx, ty)
        sgx, sgy = m2s(gx, gy)
        cards.append(
            f'<div class="c"><div class="t">#{hn} P{h["par"]} (OB Audit: L | R)</div>'
            f'<svg viewBox="0 0 {W:.0f} {H:.0f}" width="100%">'
            f'<defs><clipPath id="cp{hn}"><rect width="{W:.0f}" height="{H:.0f}"/></clipPath></defs>'
            f'<g clip-path="url(#cp{hn})"><rect width="{W:.0f}" height="{H:.0f}" fill="#1E2D24"/>'
            f'<g transform="translate({W * 0.5:.1f},{H * 0.5:.1f}) scale({svg_from_merc:.5f}) rotate({-bearing:.2f})">{imgs}</g>'
            f'<line x1="{stx:.1f}" y1="{sty:.1f}" x2="{sgx:.1f}" y2="{sgy:.1f}" stroke="#FACC15" stroke-width="1.5" stroke-dasharray="4,3"/>'
            f'<circle cx="{stx:.1f}" cy="{sty:.1f}" r="4" fill="#FFF" stroke="#000" stroke-width="1.2"/>'
            f'<circle cx="{sgx:.1f}" cy="{sgy:.1f}" r="4" fill="#22C55E" stroke="#FFF" stroke-width="1.2"/>'
            f"</g></svg></div>"
        )
    html = (
        "<!doctype html><html><head><style>@page{size:letter landscape;margin:0.2in;}body{margin:0;font-family:sans-serif;}"
        ".g{display:grid;grid-template-columns:repeat(6,1fr);gap:4px;page-break-after:always;}"
        ".c{border:1px solid #333;}.t{background:#111;color:#FACC15;font-size:8px;font-weight:700;padding:2px 4px;text-align:center;}"
        f'</style></head><body><div class="g">{"".join(cards[:9])}</div><div class="g">{"".join(cards[9:])}</div></body></html>'
    )
    out_html.parent.mkdir(parents=True, exist_ok=True)
    out_html.write_text(html)


def build_diagram_green_audit_html(
    diagrams_dir: Path,
    out_html: Path,
    candidate_dots: dict[int, tuple[float, float]] | None = None,
) -> None:
    """Render a 400%-zoom 5%-grid green alignment sheet over official hole_01_aerial.png..hole_18_aerial.png."""
    cards = []
    for hn in range(1, 19):
        img_p = diagrams_dir / f"hole_{hn:02d}_aerial.png"
        if not img_p.exists():
            continue
        iw, ih = png_dims(img_p)
        vx, vy, vw, vh = iw * 0.15, ih * 0.04, iw * 0.70, ih * 0.26
        grid = []
        for p in range(20, 85, 5):
            x = iw * p / 100.0
            col = "#EF4444" if p % 10 == 0 else "rgba(239,68,68,0.45)"
            grid.append(f'<line x1="{x:.1f}" y1="{vy:.1f}" x2="{x:.1f}" y2="{vy + vh:.1f}" stroke="{col}" stroke-width="0.5"/>')
            if p % 10 == 0:
                grid.append(f'<text x="{x:.1f}" y="{vy + 8:.1f}" font-size="6" fill="#B91C1C" font-weight="bold" text-anchor="middle">{p}</text>')
        for p in range(5, 31, 5):
            y = ih * p / 100.0
            col = "#2563EB" if p % 10 == 0 else "rgba(37,99,235,0.45)"
            grid.append(f'<line x1="{vx:.1f}" y1="{y:.1f}" x2="{vx + vw:.1f}" y2="{y:.1f}" stroke="{col}" stroke-width="0.5"/>')
            grid.append(f'<text x="{vx + 2:.1f}" y="{y - 1.5:.1f}" font-size="6" fill="#1D4ED8" font-weight="bold">{p}</text>')
        dot_svg = ""
        dot_lbl = ""
        if candidate_dots and hn in candidate_dots:
            gx, gy = candidate_dots[hn]
            dx_px, dy_px = iw * gx / 100.0, ih * gy / 100.0
            dot_lbl = f" dot=({gx},{gy})"
            dot_svg = (
                f'<circle cx="{dx_px:.1f}" cy="{dy_px:.1f}" r="3.5" fill="rgba(147,51,234,0.45)" stroke="#FFF" stroke-width="1.2"/>'
                f'<circle cx="{dx_px:.1f}" cy="{dy_px:.1f}" r="1.2" fill="#9333EA"/>'
            )
        cards.append(
            f'<div class="c"><div class="t">#{hn}{dot_lbl}</div>'
            f'<svg viewBox="{vx:.1f} {vy:.1f} {vw:.1f} {vh:.1f}" width="100%">'
            f'<image href="file://{img_p}" x="0" y="0" width="{iw}" height="{ih}"/>{"".join(grid)}{dot_svg}</svg></div>'
        )
    pages = []
    for i in range(0, len(cards), 6):
        pages.append(f'<div class="g">{"".join(cards[i:i + 6])}</div>')
    html = (
        "<!doctype html><html><head><style>@page{size:letter landscape;margin:0.2in;}body{margin:0;font-family:sans-serif;}"
        ".g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;page-break-after:always;}"
        ".c{border:1px solid #333;}.t{background:#111;color:#FACC15;font-size:9px;font-weight:700;padding:2px 5px;}"
        f'</style></head><body>{"".join(pages)}</body></html>'
    )
    out_html.parent.mkdir(parents=True, exist_ok=True)
    out_html.write_text(html)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Golf course geo, 1m LiDAR, aerial tiles & dispersion CLI.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gs = sub.add_parser("golfer-stats", help="Compute real carries, shot shape, 50%% dispersion & lie ratios.")
    p_gs.add_argument("--export", required=True, type=Path)
    p_gs.add_argument("--out", required=True, type=Path)
    p_gs.add_argument("--course-filter", default=None)
    p_gs.add_argument("--include-team", action="store_true")
    p_gs.add_argument("--min-shots", type=int, default=5)

    p_ft = sub.add_parser("fetch-tiles", help="Download Esri z=18 & z=19 aerial tiles for a course.")
    p_ft.add_argument("--course-geo", required=True, type=Path)
    p_ft.add_argument("--tiles-dir", required=True, type=Path)

    p_fl = sub.add_parser("fetch-lidar", help="Download 1m USGS 3DEP Airborne LiDAR DEMs for all 18 greens.")
    p_fl.add_argument("--course-geo", required=True, type=Path)
    p_fl.add_argument("--out", required=True, type=Path)
    p_fl.add_argument("--half-m", type=float, default=38.0)
    p_fl.add_argument("--size", type=int, default=76)

    p_al = sub.add_parser("analyze-lidar", help="Compute real non-round LiDAR green slope analysis JSON.")
    p_al.add_argument("--course-geo", required=True, type=Path)
    p_al.add_argument("--lidar", required=True, type=Path)
    p_al.add_argument("--out", required=True, type=Path)

    p_ba = sub.add_parser("build-audits", help="Generate OB satellite & 400%%-zoom green alignment audit HTMLs.")
    p_ba.add_argument("--course-geo", required=True, type=Path)
    p_ba.add_argument("--tiles-dir", required=True, type=Path)
    p_ba.add_argument("--out-dir", required=True, type=Path)
    p_ba.add_argument("--diagrams-dir", type=Path, default=None)
    p_ba.add_argument("--strategy", type=Path, default=None, help="Optional strategy JSON to plot candidate green_xy dots.")

    args = parser.parse_args(argv)
    if args.cmd == "golfer-stats":
        export = json.loads(args.export.read_text())
        stats = compute_golfer_dispersion(
            export,
            min_shots=args.min_shots,
            exclude_team=not args.include_team,
            course_filter=args.course_filter,
        )
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(stats, indent=2))
        print(f"Analyzed {stats['rounds_analyzed']} rounds -> {len(stats['clubs'])} clubs saved to {args.out}")
        return 0

    if args.cmd == "fetch-tiles":
        geo = json.loads(args.course_geo.read_text())
        n = fetch_course_tiles(geo, args.tiles_dir)
        print(f"Fetched {n} new aerial tiles into {args.tiles_dir}")
        return 0

    if args.cmd == "fetch-lidar":
        geo = json.loads(args.course_geo.read_text())
        res = fetch_course_lidar(geo, args.out, half_m_ground=args.half_m, size=args.size)
        print(f"Fetched 1m USGS LiDAR for {len(res['holes'])} greens -> {args.out}")
        return 0

    if args.cmd == "analyze-lidar":
        geo = json.loads(args.course_geo.read_text())
        lidar = json.loads(args.lidar.read_text())
        out = {"source": lidar.get("source", "USGS 3DEP 1m LiDAR"), "holes": {}}
        for hn in sorted(int(k) for k in geo["holes"].keys()):
            h = geo["holes"][str(hn)]
            ld = lidar["holes"][str(hn)]
            out["holes"][str(hn)] = analyze_green_lidar(
                h["osm_green_local"],
                h["bearing_deg"],
                ld["grid_m"],
                ld["half_m_ground"],
            )
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(out))
        print(f"Analyzed real LiDAR green slopes for {len(out['holes'])} holes -> {args.out}")
        return 0

    if args.cmd == "build-audits":
        geo = json.loads(args.course_geo.read_text())
        ob_html = args.out_dir / "ob_satellite_audit.html"
        build_ob_audit_html(geo, args.tiles_dir, ob_html)
        print(f"Wrote OB satellite audit -> {ob_html}")
        if args.diagrams_dir and args.diagrams_dir.exists():
            cand_dots = None
            if args.strategy and args.strategy.exists():
                strat = json.loads(args.strategy.read_text())
                cand_dots = {
                    int(k): (float(v["green_xy"][0]), float(v["green_xy"][1]))
                    for k, v in strat.get("holes", {}).items()
                    if isinstance(v.get("green_xy"), (list, tuple)) and len(v["green_xy"]) == 2
                }
            gr_html = args.out_dir / "green_zoom_diagram_audit.html"
            build_diagram_green_audit_html(args.diagrams_dir, gr_html, candidate_dots=cand_dots)
            print(f"Wrote 400%-zoom diagram green audit -> {gr_html}")
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
