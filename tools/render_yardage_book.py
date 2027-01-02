#!/usr/bin/env python3
"""Zero-dependency Parametric 19-Page Mobile Phone Golf Yardage Book Renderer (4.25 in x 8.80 in).

Renders a course- and player-agnostic 19-page mobile pocket yardage book (1 Cover/Key page +
18 self-contained hole screens) combining:
  - Official course hole diagrams (or z=18 aerial corridor fallback if no diagrams provided)
  - 6-inch z=19 real aerial Green Zoom insets overlaid with real 1-meter USGS LiDAR non-round
    green slope heatmaps (<=3% flat, 3-4.5% mild, 4.5-6% slope, >6% cliff) & downhill arrows
  - Real 35-day empirical 50% dispersion ovals scaled mathematically in yards
  - High-contrast purple target lines with white halos + OB-safe Tee Box Setup (LEFT/CENTER/RIGHT)
  - Black-and-white OB boundary lines, translucent color-coded miss zones & per-hole IF YOU MISS box

Zero external Python dependencies. Optionally invokes headless Chrome/Chromium via `--out-pdf`.
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from fetch_course_geo_lidar import (
    latlon_to_merc_px,
    png_dims,
    tiles_for_rotated_box,
    yds_per_merc_px,
)

VALID_MODES = {"ATTACK", "SELECTIVE", "MANAGE"}
VALID_SETUPS = {"LEFT", "CENTER", "RIGHT"}
VALID_HAZARD_KINDS = {"carry", "runout", "cover", "width"}

HAZARD_KIND_META = {
    "carry":  ("CARRY",  "tc-carry"),
    "runout": ("RUNOUT", "tc-runout"),
    "cover":  ("COVER",  "tc-cover"),
    "width":  ("WIDTH",  "tc-width"),
}

# Cryptic abbreviations explicitly forbidden in plain-English mobile yardage books
BANNED_SHORTHAND_PATTERNS = [
    (re.compile(r"\bOpen\s+PS\b", re.IGNORECASE), "Open PS (use 'Open Pine Straw')"),
    (re.compile(r"\bR/Sc\b", re.IGNORECASE), "R/Sc (use 'Rough/Scrub')"),
    (re.compile(r"\bSc/Sand\b", re.IGNORECASE), "Sc/Sand (use 'Scrub/Sand')"),
    (re.compile(r"\bGS\s+Sand\b", re.IGNORECASE), "GS Sand (use 'Greenside Sand')"),
]

ZONE_STYLE = {
    "yellow": ("rgba(250,204,21,0.30)", "#B45309", "3,2", "#FEF08A", "#854D0E", "#CA8A04"),
    "orange": ("rgba(249,115,22,0.30)", "#C2410C", "3,2", "#FFEDD5", "#9A3412", "#EA580C"),
    "cap8":   ("rgba(234,88,12,0.35)",  "#9A3412", "2.5,1.5", "#EA580C", "#FFFFFF", "#7C2D12"),
    "hotps":  ("rgba(16,185,129,0.28)", "#047857", "2.5,1.5", "#047857", "#ECFDF5", "#34D399"),
    "water":  ("rgba(37,99,235,0.28)",  "#1D4ED8", "2.5,1.5", "#DBEAFE", "#1E3A8A", "#2563EB"),
    "red":    ("url(#redHatch_{hn})",   "#DC2626", "none", "#FEE2E2", "#991B1B", "#DC2626"),
}


def validate_strategy_config(strategy: dict[str, Any], *, strict_plain_english: bool = True) -> list[str]:
    """Validate a strategy JSON config and return a list of actionable errors (empty = valid)."""
    errors: list[str] = []
    for req in ("course_name", "player_label", "tee_label", "club_dispersion_50", "club_carries", "holes"):
        if req not in strategy:
            errors.append(f"Missing top-level field: '{req}'")
    if errors:
        return errors

    disp = strategy["club_dispersion_50"]
    holes = strategy["holes"]
    for hn in range(1, 19):
        k = str(hn)
        if k not in holes:
            errors.append(f"Missing hole '{k}' in strategy['holes']")
            continue
        sp = holes[k]
        if sp.get("mode") not in VALID_MODES:
            errors.append(f"Hole #{hn}: invalid mode {sp.get('mode')!r} (expected {sorted(VALID_MODES)})")
        if sp.get("tee_setup") not in VALID_SETUPS:
            errors.append(f"Hole #{hn}: invalid tee_setup {sp.get('tee_setup')!r} (expected {sorted(VALID_SETUPS)})")
        for ck in ("tee_disp_club", "app_disp_club"):
            cl = sp.get(ck)
            if cl not in disp:
                errors.append(f"Hole #{hn}: {ck}={cl!r} missing from club_dispersion_50")
        for xy in ("tee_xy", "aim_xy", "land_xy", "green_xy", "dead_xy", "green_target_rf"):
            val = sp.get(xy)
            if not isinstance(val, (list, tuple)) or len(val) != 2:
                errors.append(f"Hole #{hn}: field '{xy}' must be a 2-element [x, y] pair")
        if strict_plain_english:
            text_fields = [
                (nf, str(sp.get(nf, "")))
                for nf in ("tee_note", "app_note", "miss_note", "dead_note", "tee_badge", "app_label", "green_target_label")
            ]
            for idx, zone in enumerate(sp.get("zones", [])):
                if isinstance(zone, (list, tuple)) and len(zone) >= 3 and zone[2]:
                    text_fields.append((f"zones[{idx}].tag", str(zone[2])))
            if sp.get("ob") and isinstance(sp["ob"], (list, tuple)) and len(sp["ob"]) >= 5:
                text_fields.append(("ob.label", str(sp["ob"][4])))
            for hidx, hitem in enumerate(sp.get("hazard_numbers", [])):
                if isinstance(hitem, (list, tuple)) and len(hitem) == 3:
                    text_fields.append((f"hazard_numbers[{hidx}].label", str(hitem[1])))
                    text_fields.append((f"hazard_numbers[{hidx}].value", str(hitem[2])))
            for nf, txt in text_fields:
                for rx, msg in BANNED_SHORTHAND_PATTERNS:
                    if rx.search(txt):
                        errors.append(f"Hole #{hn}.{nf}: banned shorthand found -> {msg}")
        if "hazard_numbers" in sp:
            hnums = sp["hazard_numbers"]
            if not isinstance(hnums, (list, tuple)):
                errors.append(f"Hole #{hn}: 'hazard_numbers' must be a list of [kind, label, value] triples")
            else:
                for hidx, hitem in enumerate(hnums):
                    if not isinstance(hitem, (list, tuple)) or len(hitem) != 3:
                        errors.append(f"Hole #{hn}.hazard_numbers[{hidx}]: must be a 3-element [kind, label, value] triple")
                        continue
                    hkind, hlbl, hval = hitem
                    if hkind not in VALID_HAZARD_KINDS:
                        errors.append(
                            f"Hole #{hn}.hazard_numbers[{hidx}]: invalid kind {hkind!r} (expected {sorted(VALID_HAZARD_KINDS)})"
                        )
                    if not str(hlbl).strip() or not str(hval).strip():
                        errors.append(f"Hole #{hn}.hazard_numbers[{hidx}]: label and value must be non-empty")
    return errors


def compute_green_fmb(hgeo: dict[str, Any], spec: dict[str, Any]) -> dict[str, Any]:
    """Compute Tour-style Front / Mid / Back green depth readouts & target 'ON' yardage."""
    poly = hgeo.get("osm_green_local") or []
    gd_fallback = float(hgeo.get("green_depth_y") or 30.0)
    if poly:
        front_rel = round(min(float(p[1]) for p in poly))
        back_rel = round(max(float(p[1]) for p in poly))
    else:
        front_rel = -round(gd_fallback * 0.5)
        back_rel = round(gd_fallback * 0.5)
    depth_y = max(1, back_rel - front_rel)
    target_f = float(spec["green_target_rf"][1])
    target_on_y = max(1, min(depth_y - 1, round(target_f - front_rel)))

    par = int(hgeo.get("par", 4))
    card_yds = float(spec.get("card_yds") or hgeo.get("card_yds") or 0.0)
    if par == 3 and card_yds > 0:
        front_txt = f"{round(card_yds + front_rel)}y"
        mid_txt = f"{round(card_yds)}y"
        back_txt = f"{round(card_yds + back_rel)}y"
    else:
        front_txt = f"{front_rel:+d}y"
        mid_txt = "0"
        back_txt = f"{back_rel:+d}y"

    res: dict[str, Any] = {
        "front": front_txt,
        "mid": mid_txt,
        "back": back_txt,
        "depth_y": depth_y,
        "front_rel_y": front_rel,
        "back_rel_y": back_rel,
        "target_on_y": target_on_y,
        "note": f"{depth_y}y DEEP · SAFE +{target_on_y}y ON",
    }
    override = spec.get("green_fmb")
    if isinstance(override, dict):
        for k in ("front", "mid", "back", "note"):
            if override.get(k):
                res[k] = str(override[k])
    return res


def _build_aerial_hole_bg(
    hn: int,
    hgeo: dict[str, Any],
    tiles_dir: Path,
    W: float,
    H: float,
    pad_top: float,
    pad_bot: float,
) -> tuple[str, float, float, float, float]:
    """Fallback z=18 satellite hole background when official course hole diagrams are unavailable."""
    tlat, tlon = hgeo["tee_latlon"]
    glat, glon = hgeo["gc_latlon"]
    clat, clon = 0.5 * (tlat + glat), 0.5 * (tlon + glon)
    bearing = hgeo["bearing_deg"]
    z = 18
    y_per_px = yds_per_merc_px(clat, z)
    cx, cy = latlon_to_merc_px(clat, clon, z)
    tx, ty = latlon_to_merc_px(tlat, tlon, z)
    gx, gy = latlon_to_merc_px(glat, glon, z)
    hole_yds = max(140.0, math.hypot(gx - tx, gy - ty) * y_per_px)
    avail_h = H - pad_top - pad_bot
    draw_w = W - 18.0
    draw_h = avail_h
    img_x = (W - draw_w) * 0.5
    img_y = pad_top
    view_h_y = hole_yds + 70.0
    scale_y = draw_h / view_h_y
    svg_from_merc = scale_y * y_per_px
    tiles = tiles_for_rotated_box(
        cx, cy, (draw_w * 0.5) / svg_from_merc + 16.0, (draw_h * 0.5) / svg_from_merc + 16.0, bearing, z, tiles_dir
    )
    tile_imgs = "\n".join(
        f'      <image href="file://{p}" x="{ix * 256 - cx:.2f}" y="{iy * 256 - cy:.2f}" width="256.6" height="256.6" preserveAspectRatio="none" />'
        for ix, iy, p in tiles
    )
    bg_svg = (
        f'    <g transform="translate({W * 0.5:.2f},{img_y + draw_h * 0.5:.2f}) scale({svg_from_merc:.6f}) rotate({-bearing:.2f})">\n'
        f"{tile_imgs}\n    </g>"
    )
    return bg_svg, img_x, img_y, draw_w, draw_h


def build_hole_svgs(
    hn: int,
    hgeo: dict[str, Any],
    glidar: dict[str, Any],
    spec: dict[str, Any],
    club_disp: dict[str, list[float]],
    *,
    tiles_dir: Path | None = None,
    diagrams_dir: Path | None = None,
    tee_short_label: str = "TEE",
    map_legend_html: str | None = None,
) -> tuple[str, str]:
    """Build (main_hole_svg, lidar_green_zoom_svg) for hole `hn`."""
    par = int(hgeo["par"])
    W, H = 264.0, 386.0
    pad_top, pad_bot = 17.0, 19.0
    avail_h = H - pad_top - pad_bot
    avail_w = W - 18.0

    img_p = (diagrams_dir / f"hole_{hn:02d}_aerial.png") if diagrams_dir else None
    if img_p and img_p.exists():
        iw, ih = png_dims(img_p)
        scale = min(avail_w / iw, avail_h / ih)
        draw_w, draw_h = iw * scale, ih * scale
        img_x = (W - draw_w) * 0.5
        img_y = pad_top + (avail_h - draw_h) * 0.5
        bg_svg = f'    <image href="file://{img_p}" x="{img_x:.2f}" y="{img_y:.2f}" width="{draw_w:.2f}" height="{draw_h:.2f}" preserveAspectRatio="xMidYMid meet" />'
    elif tiles_dir and tiles_dir.exists():
        bg_svg, img_x, img_y, draw_w, draw_h = _build_aerial_hole_bg(hn, hgeo, tiles_dir, W, H, pad_top, pad_bot)
    else:
        img_x, img_y, draw_w, draw_h = 9.0, pad_top, avail_w, avail_h
        bg_svg = f'    <rect x="{img_x:.1f}" y="{img_y:.1f}" width="{draw_w:.1f}" height="{draw_h:.1f}" fill="#EDF3EE" />'

    def pct_to_svg(px: float, py: float) -> tuple[float, float]:
        return img_x + (px / 100.0) * draw_w, img_y + (py / 100.0) * draw_h

    tx, ty = pct_to_svg(*spec["tee_xy"])
    ax, ay = pct_to_svg(*spec["aim_xy"])
    lx, ly = pct_to_svg(*spec["land_xy"])
    gx, gy = pct_to_svg(*spec["green_xy"])
    dx, dy = pct_to_svg(*spec["dead_xy"])

    # Real 50% empirical dispersion scaled mathematically to this hole's px/yd ratio
    hole_dist_px = max(10.0, math.hypot(gx - tx, gy - ty))
    straight_yds = float(spec.get("straight_yds") or spec.get("card_yds") or hgeo.get("straight_yds") or 360.0)
    px_per_yd = hole_dist_px / straight_yds
    disp_lat_y, disp_dep_y = club_disp[spec["tee_disp_club"]]
    tee_rx_px = disp_lat_y * px_per_yd
    tee_ry_px = disp_dep_y * px_per_yd
    shot_ang_deg = math.degrees(math.atan2(lx - tx, ty - ly)) if par >= 4 else 0.0

    # 1. Translucent color-coded miss-zone polygons + margin pills
    zone_polys: list[str] = []
    zone_tags: list[str] = []
    is_dogleg_no_ticks = bool(spec.get("suppress_yard_ticks", False))
    for zone in spec.get("zones", []):
        style, pts, tag, tag_xy, side = zone
        fill, stroke, dash, pill_bg, pill_fg, pill_bd = ZONE_STYLE[style]
        fill = fill.format(hn=hn)
        svg_pts = " ".join(f"{pct_to_svg(px, py)[0]:.1f},{pct_to_svg(px, py)[1]:.1f}" for px, py in pts)
        dash_attr = f' stroke-dasharray="{dash}"' if dash != "none" else ""
        zone_polys.append(
            f'    <polygon points="{svg_pts}" fill="{fill}" stroke="{stroke}" stroke-width="1.05"{dash_attr} />'
        )
        if tag and tag_xy:
            zx, zy = pct_to_svg(*tag_xy)
            pw = max(24.0, len(tag) * 3.7 + 8.0)
            if side == "L":
                min_left_x = (28.0 + pw * 0.5) if (par >= 4 and not is_dogleg_no_ticks) else (pw * 0.5 + 3.0)
                px_c = max(min_left_x, min(zx - pw * 0.5 - 3.0, img_x - 3.0))
                if px_c + pw * 0.5 > zx - 1.5:
                    px_c = max(min_left_x, zx - pw * 0.5 - 4.0)
                zone_tags.append(
                    f'    <line x1="{px_c + pw * 0.5:.1f}" y1="{zy:.1f}" x2="{zx:.1f}" y2="{zy:.1f}" stroke="{pill_bd}" stroke-width="0.75" opacity="0.85" />'
                )
            elif side == "R":
                px_c = min(W - pw * 0.5 - 3.0, max(zx + pw * 0.5 + 3.0, img_x + draw_w + 3.0))
                if px_c - pw * 0.5 < zx + 1.5:
                    px_c = min(W - pw * 0.5 - 3.0, zx + pw * 0.5 + 4.0)
                zone_tags.append(
                    f'    <line x1="{px_c - pw * 0.5:.1f}" y1="{zy:.1f}" x2="{zx:.1f}" y2="{zy:.1f}" stroke="{pill_bd}" stroke-width="0.75" opacity="0.85" />'
                )
            else:
                px_c = max(pw * 0.5 + 4.0, min(W - pw * 0.5 - 4.0, zx))
            py_c = max(24.0, min(H - 25.0, zy))
            zone_tags.append(
                f'    <rect x="{px_c - pw * 0.5:.1f}" y="{py_c - 5.2:.1f}" width="{pw:.1f}" height="10.4" rx="2.4" fill="{pill_bg}" stroke="{pill_bd}" stroke-width="0.8" />'
                f'    <text x="{px_c:.1f}" y="{py_c + 2.0:.1f}" text-anchor="middle" font-size="5.6" font-weight="800" fill="{pill_fg}">{html_lib.escape(tag)}</text>'
            )

    # 1B. Black-and-white OB stake boundary line + top badge
    ob_svg: list[str] = []
    if spec.get("ob"):
        ob_side, ob_xp, ob_y1p, ob_y2p, ob_lbl = spec["ob"]
        ox, oy1 = pct_to_svg(ob_xp, ob_y1p)
        _, oy2 = pct_to_svg(ob_xp, ob_y2p)
        ob_svg.append(
            f'    <line x1="{ox:.1f}" y1="{oy1:.1f}" x2="{ox:.1f}" y2="{oy2:.1f}" stroke="#111827" stroke-width="2.6" />'
            f'    <line x1="{ox:.1f}" y1="{oy1:.1f}" x2="{ox:.1f}" y2="{oy2:.1f}" stroke="#FFFFFF" stroke-width="1.6" stroke-dasharray="4,4" />'
        )
        obw = max(56.0, len(ob_lbl) * 3.7 + 10.0)
        obx = (obw * 0.5 + 4.0) if ob_side == "L" else (W - obw * 0.5 - 4.0)
        oby = float(spec.get("ob_badge_y", 26.5))
        ob_svg.append(
            f'    <rect x="{obx - obw * 0.5:.1f}" y="{oby - 5.6:.1f}" width="{obw:.1f}" height="11.2" rx="2.4" fill="#111827" stroke="#EF4444" stroke-width="1.1" />'
            f'    <text x="{obx:.1f}" y="{oby + 2.1:.1f}" text-anchor="middle" font-size="5.7" font-weight="900" fill="#FFFFFF">{html_lib.escape(ob_lbl)}</text>'
        )

    # 2. 135y Yellow/Orange transition line + distance ticks
    ticks_svg: list[str] = []
    if spec.get("cut135_y") is not None and par >= 4:
        _, cy135 = pct_to_svg(50.0, float(spec["cut135_y"]))
        ticks_svg.append(
            f'    <line x1="{img_x + 4:.1f}" y1="{cy135:.1f}" x2="{img_x + draw_w - 4:.1f}" y2="{cy135:.1f}" stroke="rgba(180,83,9,0.50)" stroke-width="0.85" stroke-dasharray="2.5,2" />'
        )
    card_yds = float(spec.get("card_yds") or hgeo.get("card_yds") or 360.0)
    if par >= 4 and not is_dogleg_no_ticks:
        for rem in (100, 150, 200, 250):
            if rem < card_yds - 40:
                ry = gy + (rem / card_yds) * (ty - gy)
                if 36 < ry < H - 30:
                    ticks_svg.append(
                        f'    <line x1="28" y1="{ry:.1f}" x2="{W - 8:.1f}" y2="{ry:.1f}" stroke="rgba(22,58,43,0.11)" stroke-width="0.7" stroke-dasharray="3,3" />'
                        f'    <rect x="3" y="{ry - 5.0:.1f}" width="22" height="10" rx="2.2" fill="rgba(22,58,43,0.82)" />'
                        f'    <text x="14" y="{ry + 2.2:.1f}" text-anchor="middle" font-size="6.1" font-weight="700" fill="#F2D98B">{rem}y</text>'
                    )

    # 3. High-contrast PURPLE target line (with white halo), Real 50% Dispersion Oval & Flight Path
    overlays: list[str] = []
    if par >= 4:
        ctrl_x = tx + 0.54 * (ax - tx) - 4.0
        ctrl_y = ty + 0.54 * (ay - ty)
        overlays.append(
            f'    <g transform="translate({lx:.1f},{ly:.1f}) rotate({shot_ang_deg:.1f})">'
            f'      <ellipse cx="0" cy="0" rx="{tee_rx_px:.1f}" ry="{tee_ry_px:.1f}" fill="rgba(22,163,74,0.18)" stroke="#15803D" stroke-width="1.6" stroke-dasharray="3,1.8" />'
            f"    </g>"
        )
        overlays.append(
            f'    <line x1="{tx:.1f}" y1="{ty:.1f}" x2="{ax:.1f}" y2="{ay:.1f}" stroke="#FFFFFF" stroke-width="3.6" opacity="0.88" />'
            f'    <line x1="{tx:.1f}" y1="{ty:.1f}" x2="{ax:.1f}" y2="{ay:.1f}" stroke="#9333EA" stroke-width="2.1" stroke-dasharray="5,3" />'
            f'    <circle cx="{ax:.1f}" cy="{ay:.1f}" r="4.6" fill="rgba(255,255,255,0.75)" stroke="#9333EA" stroke-width="1.7" />'
            f'    <line x1="{ax - 6.8:.1f}" y1="{ay:.1f}" x2="{ax + 6.8:.1f}" y2="{ay:.1f}" stroke="#9333EA" stroke-width="1.3" />'
            f'    <line x1="{ax:.1f}" y1="{ay - 6.8:.1f}" x2="{ax:.1f}" y2="{ay + 6.8:.1f}" stroke="#9333EA" stroke-width="1.3" />'
        )
        overlays.append(
            f'    <path d="M {tx:.1f} {ty:.1f} Q {ctrl_x:.1f} {ctrl_y:.1f} {lx:.1f} {ly:.1f}" fill="none" stroke="#FFFFFF" stroke-width="3.4" opacity="0.72" />'
            f'    <path d="M {tx:.1f} {ty:.1f} Q {ctrl_x:.1f} {ctrl_y:.1f} {lx:.1f} {ly:.1f}" fill="none" stroke="#0284C7" stroke-width="2.1" />'
            f'    <circle cx="{lx:.1f}" cy="{ly:.1f}" r="2.6" fill="#FFFFFF" stroke="#14532D" stroke-width="1.4" />'
        )
        tb = spec["tee_badge"]
        badge_w = max(78.0, len(tb) * 4.2 + 12.0)
        badge_y = max(ty - 48.0, min(H - 36.0, 0.56 * ty + 0.44 * ly + 10.0))
        badge_x = min(W - badge_w * 0.5 - 4.0, max(lx + 10.0, img_x + draw_w - 8.0))
        overlays.append(
            f'    <rect x="{badge_x - badge_w * 0.5:.1f}" y="{badge_y - 6.6:.1f}" width="{badge_w:.1f}" height="13.2" rx="3.0" fill="#0C4A6E" stroke="#38BDF8" stroke-width="0.9" />'
            f'    <text x="{badge_x:.1f}" y="{badge_y + 2.4:.1f}" text-anchor="middle" font-size="6.5" font-weight="800" fill="#FFFFFF">{html_lib.escape(tb)}</text>'
        )

        # Optional off-fairway bailout arrow (strictly from orange miss zone, never clean fairway!)
        if spec.get("bail_xy") and spec.get("bail_from_xy"):
            bfx, bfy = pct_to_svg(*spec["bail_from_xy"])
            bx, by = pct_to_svg(*spec["bail_xy"])
            blbl = spec.get("bail_label", "MISS → APRON")
            overlays.append(
                f'    <line x1="{bfx:.1f}" y1="{bfy:.1f}" x2="{bx:.1f}" y2="{by:.1f}" stroke="#EA580C" stroke-width="1.6" stroke-dasharray="3,2.5" marker-end="url(#arrOrg_{hn})" />'
                f'    <ellipse cx="{bx:.1f}" cy="{by:.1f}" rx="7.5" ry="5.5" fill="rgba(249,115,22,0.28)" stroke="#EA580C" stroke-width="1.4" />'
            )
            blw = max(56.0, len(blbl) * 4.0 + 10.0)
            blx = min(W - blw * 0.5 - 4.0, bx + blw * 0.5 + 10.0)
            overlays.append(
                f'    <line x1="{blx - blw * 0.5:.1f}" y1="{by:.1f}" x2="{bx + 6.5:.1f}" y2="{by:.1f}" stroke="#EA580C" stroke-width="0.9" />'
                f'    <rect x="{blx - blw * 0.5:.1f}" y="{by - 5.6:.1f}" width="{blw:.1f}" height="11.2" rx="2.6" fill="#FFEDD5" stroke="#EA580C" stroke-width="0.9" />'
                f'    <text x="{blx:.1f}" y="{by + 2.0:.1f}" text-anchor="middle" font-size="5.8" font-weight="800" fill="#9A3412">{html_lib.escape(blbl)}</text>'
            )

        overlays.append(
            f'    <line x1="{lx:.1f}" y1="{ly:.1f}" x2="{gx:.1f}" y2="{gy:.1f}" stroke="#FFFFFF" stroke-width="3.2" opacity="0.72" />'
            f'    <line x1="{lx:.1f}" y1="{ly:.1f}" x2="{gx:.1f}" y2="{gy:.1f}" stroke="#15803D" stroke-width="1.9" stroke-dasharray="4,3" marker-end="url(#arrGreen_{hn})" />'
        )
        mx_a = 0.45 * lx + 0.55 * gx
        my_a = max(38.0, 0.45 * ly + 0.55 * gy - float(spec.get("app_pill_dy", 4.0)))
        albl = spec["app_label"]
        app_w = max(72.0, len(albl) * 3.9 + 12.0)
        if spec.get("app_pill_side") == "L":
            app_bx = max(app_w * 0.5 + 4.0, mx_a - (app_w * 0.5 + 12.0))
        else:
            app_bx = min(W - app_w * 0.5 - 4.0, max(mx_a + app_w * 0.5 + 10.0, img_x + draw_w - 6.0))
        a_lead_x = app_bx - app_w * 0.5 if app_bx > mx_a else app_bx + app_w * 0.5
        overlays.append(
            f'    <line x1="{a_lead_x:.1f}" y1="{my_a:.1f}" x2="{mx_a:.1f}" y2="{my_a:.1f}" stroke="rgba(21,128,61,0.55)" stroke-width="0.8" />'
            f'    <rect x="{app_bx - app_w * 0.5:.1f}" y="{my_a - 6.2:.1f}" width="{app_w:.1f}" height="12.4" rx="2.8" fill="#14532D" stroke="#4ADE80" stroke-width="0.9" />'
            f'    <text x="{app_bx:.1f}" y="{my_a + 2.2:.1f}" text-anchor="middle" font-size="6.1" font-weight="800" fill="#DCFCE7">{html_lib.escape(albl)}</text>'
        )
    else:
        overlays.append(
            f'    <ellipse cx="{gx:.1f}" cy="{gy:.1f}" rx="{tee_rx_px:.1f}" ry="{tee_ry_px:.1f}" fill="rgba(22,163,74,0.22)" stroke="#15803D" stroke-width="1.6" stroke-dasharray="3,1.8" />'
            f'    <line x1="{tx:.1f}" y1="{ty:.1f}" x2="{gx:.1f}" y2="{gy:.1f}" stroke="#FFFFFF" stroke-width="3.6" opacity="0.88" />'
            f'    <line x1="{tx:.1f}" y1="{ty:.1f}" x2="{gx:.1f}" y2="{gy:.1f}" stroke="#9333EA" stroke-width="2.1" stroke-dasharray="5,3" marker-end="url(#arrPurp_{hn})" />'
        )
        tb = spec["tee_badge"]
        mid_y = 0.52 * (ty + gy)
        bw = max(96.0, len(tb) * 4.2 + 14.0)
        bx = max(bw * 0.5 + 5.0, min(W - bw * 0.5 - 5.0, 0.5 * (tx + gx)))
        overlays.append(
            f'    <rect x="{bx - bw * 0.5:.1f}" y="{mid_y - 6.8:.1f}" width="{bw:.1f}" height="13.6" rx="3.0" fill="#14532D" stroke="#4ADE80" stroke-width="0.9" />'
            f'    <text x="{bx:.1f}" y="{mid_y + 2.5:.1f}" text-anchor="middle" font-size="6.7" font-weight="800" fill="#FFFFFF">{html_lib.escape(tb)}</text>'
        )

    setup_side = spec["tee_setup"]
    setup_txt = f"SETUP: {setup_side}"
    sw = max(48.0, len(setup_txt) * 3.8 + 10.0)
    sx_c = tx - (sw * 0.5 + 11.0) if setup_side == "LEFT" else (tx + (sw * 0.5 + 11.0) if setup_side == "RIGHT" else tx)
    sy_c = ty if setup_side != "CENTER" else min(H - 24.5, ty + 14.5)
    sx_c = max(sw * 0.5 + 4.0, min(W - sw * 0.5 - 4.0, sx_c))
    t_mark = html_lib.escape(str(spec.get("tee_marker", "T")))
    t_bg = spec.get("tee_marker_bg", "#FFFFFF")
    t_fg = spec.get("tee_marker_fg", "#163A2B")
    t_bd = spec.get("tee_marker_bd", "#163A2B")
    alt_tee_svg = ""
    if spec.get("alt_tee_xy"):
        atx, aty = pct_to_svg(*spec["alt_tee_xy"])
        if math.hypot(atx - tx, aty - ty) >= 6.0:
            amark = html_lib.escape(str(spec.get("alt_tee_marker", "W")))
            abg = spec.get("alt_tee_bg", "#FFFFFF")
            afg = spec.get("alt_tee_fg", "#163A2B")
            abd = spec.get("alt_tee_bd", "#163A2B")
            alt_tee_svg = (
                f'    <circle cx="{atx:.1f}" cy="{aty:.1f}" r="6.2" fill="{abg}" stroke="{abd}" stroke-width="1.8" />'
                f'    <text x="{atx:.1f}" y="{aty + 2.2:.1f}" text-anchor="middle" font-size="6.8" font-weight="900" fill="{afg}">{amark}</text>'
            )
    overlays.append(
        f'    <circle cx="{gx:.1f}" cy="{gy:.1f}" r="4.8" fill="rgba(147,51,234,0.34)" stroke="#FFFFFF" stroke-width="1.8" />'
        f'    <circle cx="{gx:.1f}" cy="{gy:.1f}" r="2.0" fill="#9333EA" stroke="#FFFFFF" stroke-width="0.8" />'
        f'    <circle cx="{dx:.1f}" cy="{dy:.1f}" r="5.2" fill="#DC2626" stroke="#FFFFFF" stroke-width="1.2" />'
        f'    <text x="{dx:.1f}" y="{dy + 2.4:.1f}" text-anchor="middle" font-size="7.4" font-weight="900" fill="#FFFFFF">&times;</text>'
        f'{alt_tee_svg}'
        f'    <circle cx="{tx:.1f}" cy="{ty:.1f}" r="7.2" fill="{t_bg}" stroke="{t_bd}" stroke-width="2.1" />'
        f'    <text x="{tx:.1f}" y="{ty + 2.6:.1f}" text-anchor="middle" font-size="7.8" font-weight="900" fill="{t_fg}">{t_mark}</text>'
        f'    <rect x="{sx_c - sw * 0.5:.1f}" y="{sy_c - 5.6:.1f}" width="{sw:.1f}" height="11.2" rx="2.6" fill="#581C87" stroke="#E9D5FF" stroke-width="0.8" />'
        f'    <text x="{sx_c:.1f}" y="{sy_c + 2.0:.1f}" text-anchor="middle" font-size="5.7" font-weight="800" fill="#FFFFFF">{setup_txt}</text>'
    )
    legend_svg = map_legend_html or (
        '<tspan fill="#E9D5FF">&#9476; Aim</tspan> &middot; <tspan fill="#7DD3FC">&#9644; Flight</tspan> '
        '&middot; <tspan fill="#86EFAC">&#9711; 50% Real</tspan> &middot; <tspan fill="#FFFFFF">&#9479; OB</tspan> '
        '&middot; <tspan fill="#FDE047">&#9632; +1</tspan> &middot; <tspan fill="#FDBA74">&#9632; +1.5–2</tspan> '
        '&middot; <tspan fill="#FCA5A5">&#9632; Punch</tspan>'
    )

    main_svg = f"""<svg viewBox="0 0 {W:.0f} {H:.0f}" class="hole-map-svg" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <clipPath id="clipHole_{hn}"><rect x="0" y="0" width="{W:.0f}" height="{H:.0f}" rx="4" /></clipPath>
    <pattern id="redHatch_{hn}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="5" height="5" fill="rgba(220,38,38,0.18)" />
      <line x1="0" y1="0" x2="0" y2="5" stroke="rgba(220,38,38,0.52)" stroke-width="1.3" />
    </pattern>
    <marker id="arrGreen_{hn}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#15803D" />
    </marker>
    <marker id="arrPurp_{hn}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#9333EA" />
    </marker>
    <marker id="arrOrg_{hn}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5.2" markerHeight="5.2" orient="auto-start-reverse">
      <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#EA580C" />
    </marker>
  </defs>
  <g clip-path="url(#clipHole_{hn})">
    <rect x="0" y="0" width="{W:.0f}" height="{H:.0f}" fill="#FAF9F5" />
{bg_svg}
{chr(10).join(zone_polys)}
{chr(10).join(ob_svg)}
    <rect x="0" y="0" width="{W:.0f}" height="17" fill="rgba(22,58,43,0.93)" />
    <rect x="0" y="{H - 17:.0f}" width="{W:.0f}" height="17" fill="rgba(22,58,43,0.93)" />
{chr(10).join(ticks_svg)}
{chr(10).join(zone_tags)}
{chr(10).join(overlays)}
    <text x="6" y="11.5" font-size="6.7" font-weight="800" fill="#F2D98B">{html_lib.escape(tee_short_label)} ({html_lib.escape(spec['tm_range'])})</text>
    <text x="{W - 6:.1f}" y="11.5" text-anchor="end" font-size="6.3" font-weight="700" fill="#E5EFE9">{html_lib.escape(spec['elev_pill'])}</text>
    <text x="{W * 0.5:.1f}" y="{H - 5.5:.1f}" text-anchor="middle" font-size="5.8" font-weight="800" fill="#E5EFE9">
      {legend_svg}
    </text>
  </g>
  <rect x="0.5" y="0.5" width="{W - 1:.0f}" height="{H - 1:.0f}" rx="4" fill="none" stroke="#163A2B" stroke-width="1.2" />
</svg>"""

    # ==================== REAL 1-METER LIDAR GREEN ZOOM (RELATIVE TILE OFFSETS!) ====================
    bearing = float(hgeo["bearing_deg"])
    gw = float(hgeo.get("green_width_y") or glidar.get("green_width_y", 28.0))
    gd = float(hgeo.get("green_depth_y") or glidar.get("green_depth_y", 30.0))
    g_lat, g_lon = hgeo["gc_latlon"]

    zg = 19
    gy_per_px = yds_per_merc_px(g_lat, zg)
    g_mx19, g_my19 = latlon_to_merc_px(g_lat, g_lon, zg)

    GW, GH = 128.0, 132.0
    view_w_y = max(54.0, gw + 22.0)
    g_scale_y = GW / view_w_y
    g_svg_from_merc = g_scale_y * gy_per_px

    gtile_imgs = ""
    if tiles_dir and tiles_dir.exists():
        gtiles = tiles_for_rotated_box(
            g_mx19, g_my19, (GW * 0.5) / g_svg_from_merc + 12.0, (GH * 0.5) / g_svg_from_merc + 12.0, bearing, zg, tiles_dir
        )
        gtile_imgs = "\n".join(
            f'      <image href="file://{p}" x="{ix * 256 - g_mx19:.2f}" y="{iy * 256 - g_my19:.2f}" width="256.6" height="256.6" preserveAspectRatio="none" />'
            for ix, iy, p in gtiles
        )

    g_poly_pts = " ".join(f"{GW * 0.5 + pr * g_scale_y:.1f},{GH * 0.5 - pf * g_scale_y:.1f}" for pr, pf in hgeo["osm_green_local"])

    # Subtle Front / Mid / Back 1/3 depth lines clipped strictly inside the green surface
    poly_fs = [float(pf) for _, pf in hgeo["osm_green_local"]] if hgeo.get("osm_green_local") else [-gd * 0.5, gd * 0.5]
    f_min_g, f_max_g = min(poly_fs), max(poly_fs)
    f_t1 = f_min_g + (f_max_g - f_min_g) / 3.0
    f_t2 = f_min_g + 2.0 * (f_max_g - f_min_g) / 3.0
    y_t1 = GH * 0.5 - f_t1 * g_scale_y
    y_t2 = GH * 0.5 - f_t2 * g_scale_y
    green_thirds_svg = (
        f'      <line class="green-third-line" x1="0" y1="{y_t1:.1f}" x2="{GW:.1f}" y2="{y_t1:.1f}" stroke="rgba(255,255,255,0.52)" stroke-width="0.75" stroke-dasharray="2.5,2" />\n'
        f'      <line class="green-third-line" x1="0" y1="{y_t2:.1f}" x2="{GW:.1f}" y2="{y_t2:.1f}" stroke="rgba(255,255,255,0.52)" stroke-width="0.75" stroke-dasharray="2.5,2" />'
    )

    step = float(glidar.get("step_y", 1.5))
    csz = step * g_scale_y + 0.45
    cells = glidar.get("cells", [])
    lidar_rects: list[str] = []
    lidar_arrows: list[str] = []
    if cells:
        min_r = min(c["r"] for c in cells)
        min_f = min(c["f"] for c in cells)
        for c in cells:
            cx_s = GW * 0.5 + c["r"] * g_scale_y
            cy_s = GH * 0.5 - c["f"] * g_scale_y
            s = c["s"]
            if s <= 3.0:
                col = "rgba(34,197,94,0.56)"
            elif s <= 4.5:
                col = "rgba(132,204,22,0.48)"
            elif s <= 6.0:
                col = "rgba(250,204,21,0.52)"
            else:
                col = "rgba(239,68,68,0.62)"
            lidar_rects.append(
                f'      <rect x="{cx_s - csz * 0.5:.1f}" y="{cy_s - csz * 0.5:.1f}" width="{csz:.1f}" height="{csz:.1f}" fill="{col}" />'
            )
            if (int(round((c["r"] - min_r) / step)) % 3 == 0) and (int(round((c["f"] - min_f) / step)) % 3 == 0) and s >= 3.5:
                mag = math.hypot(c["fr"], c["ff"]) + 1e-9
                alen = min(5.8, 2.8 + s * 0.4)
                dx_a = (c["fr"] / mag) * alen
                dy_a = -(c["ff"] / mag) * alen
                acol = "#FFFFFF" if s < 6.0 else "#FEF08A"
                lidar_arrows.append(
                    f'      <line x1="{cx_s - dx_a * 0.35:.1f}" y1="{cy_s - dy_a * 0.35:.1f}" x2="{cx_s + dx_a * 0.65:.1f}" y2="{cy_s + dy_a * 0.65:.1f}" stroke="{acol}" stroke-width="0.95" marker-end="url(#arrSlp_{hn})" />'
                )

    app_cl = spec["app_disp_club"]
    a_lat_y, a_dep_y = club_disp[app_cl]
    tr_y, tf_y = spec["green_target_rf"]
    st_x = GW * 0.5 + tr_y * g_scale_y
    st_y = GH * 0.5 - tf_y * g_scale_y
    st_rx = a_lat_y * g_scale_y
    st_ry = a_dep_y * g_scale_y

    extra_green: list[str] = []
    if spec.get("green_extra_tag"):
        gx_t, gy_t, gt_txt = spec["green_extra_tag"]
        extra_green.append(
            f'    <rect x="{gx_t}" y="{gy_t}" width="49" height="10" rx="2.2" fill="rgba(234,88,12,0.92)" stroke="#FED7AA" stroke-width="0.6" />'
            f'    <text x="{gx_t + 24.5:.1f}" y="{gy_t + 7.2:.1f}" text-anchor="middle" font-size="5.3" font-weight="800" fill="#FFFFFF">{html_lib.escape(gt_txt)}</text>'
        )

    dead_svgs: list[str] = []
    label_count = 0
    for side, lbl in spec.get("dead_arrows", []):
        if side == "short":
            x1, y1 = GW * 0.5, GH * 0.5 + gd * 0.38 * g_scale_y
            x2, y2 = GW * 0.5, min(GH - 28.0, GH * 0.5 + (gd * 0.5 + 8.0) * g_scale_y)
            ltx, lty = GW * 0.5, min(GH - 20.5, y2 + 7.2)
        elif side == "long":
            x1, y1 = GW * 0.5, GH * 0.5 - gd * 0.38 * g_scale_y
            x2, y2 = GW * 0.5, max(30.0, GH * 0.5 - (gd * 0.5 + 8.0) * g_scale_y)
            ltx, lty = GW * 0.5, max(22.5, y2 - 6.2)
        elif side == "left":
            x1, y1 = GW * 0.5 - gw * 0.38 * g_scale_y, GH * 0.5
            x2, y2 = max(14.0, GW * 0.5 - (gw * 0.5 + 8.5) * g_scale_y), GH * 0.5
            ltx, lty = x2, y2 - 9.0
        elif side == "right":
            x1, y1 = GW * 0.5 + gw * 0.38 * g_scale_y, GH * 0.5
            x2, y2 = min(GW - 14.0, GW * 0.5 + (gw * 0.5 + 8.5) * g_scale_y), GH * 0.5
            ltx, lty = x2, y2 - 9.0
        elif side == "short-left":
            x1, y1 = GW * 0.5 - gw * 0.28 * g_scale_y, GH * 0.5 + gd * 0.28 * g_scale_y
            x2, y2 = max(16.0, GW * 0.5 - (gw * 0.48 + 7) * g_scale_y), min(GH - 28.0, GH * 0.5 + (gd * 0.48 + 7) * g_scale_y)
            ltx, lty = x2 + 12.0, min(GH - 20.5, y2 + 7.2)
        elif side == "back-left":
            x1, y1 = GW * 0.5 - gw * 0.28 * g_scale_y, GH * 0.5 - gd * 0.28 * g_scale_y
            x2, y2 = max(16.0, GW * 0.5 - (gw * 0.48 + 7) * g_scale_y), max(30.0, GH * 0.5 - (gd * 0.48 + 7) * g_scale_y)
            ltx, lty = x2 + 14.0, max(22.5, y2 - 6.2)
        else:
            continue
        dead_svgs.append(
            f'    <line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="#EF4444" stroke-width="2.0" marker-end="url(#arrRed_{hn})" />'
        )
        if label_count < 2:
            lw = max(36.0, len(lbl) * 3.7 + 9.0)
            tx_c = max(lw * 0.5 + 4.0, min(GW - lw * 0.5 - 4.0, ltx))
            ty_c = max(21.5, min(GH - 20.0, lty))
            dead_svgs.append(
                f'    <rect x="{tx_c - lw * 0.5:.1f}" y="{ty_c - 5.0:.1f}" width="{lw:.1f}" height="9.5" rx="2.2" fill="rgba(153,27,27,0.92)" stroke="#FCA5A5" stroke-width="0.5" />'
                f'    <text x="{tx_c:.1f}" y="{ty_c + 1.6:.1f}" text-anchor="middle" font-size="5.4" font-weight="800" fill="#FFFFFF">{html_lib.escape(lbl)}</text>'
            )
            label_count += 1

    gt_lbl = spec["green_target_label"]
    st_lbl_w = max(38.0, len(gt_lbl) * 3.7 + 8.0)
    st_lbl_x = max(st_lbl_w * 0.5 + 4.0, min(GW - st_lbl_w * 0.5 - 4.0, st_x))
    st_lbl_y = st_y + 11.5 if st_y < GH * 0.62 else st_y - 11.5

    green_svg = f"""<svg viewBox="0 0 {GW:.0f} {GH:.0f}" class="green-inset-svg" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <clipPath id="clipGreen_{hn}"><rect x="0" y="0" width="{GW:.0f}" height="{GH:.0f}" rx="4" /></clipPath>
    <clipPath id="clipPoly_{hn}"><polygon points="{g_poly_pts}" /></clipPath>
    <marker id="arrRed_{hn}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
      <path d="M 0 1 L 9 5 L 0 9 z" fill="#EF4444" />
    </marker>
    <marker id="arrSlp_{hn}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="3.6" markerHeight="3.6" orient="auto">
      <path d="M 0 1 L 7 4 L 0 7 z" fill="#FFFFFF" />
    </marker>
  </defs>
  <g clip-path="url(#clipGreen_{hn})">
    <rect x="0" y="0" width="{GW:.0f}" height="{GH:.0f}" fill="#1E2D24" />
    <g transform="translate({GW * 0.5:.2f},{GH * 0.5:.2f}) scale({g_svg_from_merc:.6f}) rotate({-bearing:.2f})">
{gtile_imgs}
    </g>
    <g clip-path="url(#clipPoly_{hn})">
{chr(10).join(lidar_rects)}
{green_thirds_svg}
{chr(10).join(lidar_arrows)}
    </g>
    <polygon points="{g_poly_pts}" fill="none" stroke="#FFFFFF" stroke-width="1.25" />
    <ellipse cx="{st_x:.1f}" cy="{st_y:.1f}" rx="{st_rx:.1f}" ry="{st_ry:.1f}" fill="none" stroke="#FFFFFF" stroke-width="1.25" stroke-dasharray="2.5,2" opacity="0.88" />
    <circle cx="{st_x:.1f}" cy="{st_y:.1f}" r="5.0" fill="rgba(147,51,234,0.38)" stroke="#FFFFFF" stroke-width="1.6" />
    <circle cx="{st_x:.1f}" cy="{st_y:.1f}" r="2.0" fill="#9333EA" stroke="#FFFFFF" stroke-width="0.7" />
    <rect x="{st_lbl_x - st_lbl_w * 0.5:.1f}" y="{st_lbl_y - 4.6:.1f}" width="{st_lbl_w:.1f}" height="9.2" rx="2.2" fill="rgba(88,28,135,0.92)" stroke="#E9D5FF" stroke-width="0.6" />
    <text x="{st_lbl_x:.1f}" y="{st_lbl_y + 1.8:.1f}" text-anchor="middle" font-size="5.3" font-weight="800" fill="#FFFFFF">{html_lib.escape(gt_lbl)}</text>
{chr(10).join(extra_green)}
{chr(10).join(dead_svgs)}
    <rect x="0" y="0" width="{GW:.0f}" height="14.5" fill="rgba(12,28,20,0.88)" />
    <rect x="0" y="{GH - 14:.0f}" width="{GW:.0f}" height="14" fill="rgba(12,28,20,0.88)" />
    <text x="5" y="10.2" font-size="6.0" font-weight="800" fill="#F2D98B">{html_lib.escape(spec['green_elev'])} &middot; LiDAR</text>
    <text x="{GW - 5:.1f}" y="10.2" text-anchor="end" font-size="5.9" font-weight="700" fill="#E5EFE9">{gw:.0f}w&times;{gd:.0f}d</text>
    <text x="{GW * 0.5:.1f}" y="{GH - 4.5:.1f}" text-anchor="middle" font-size="5.4" font-weight="700" fill="#E5EFE9"><tspan fill="#4ADE80">&#9632;Flat</tspan> <tspan fill="#FACC15">&#9632;Slope</tspan> <tspan fill="#F87171">&#9632;Cliff</tspan> &middot; {html_lib.escape(app_cl)} &plusmn;{a_lat_y:.0f}y</text>
  </g>
  <rect x="0.5" y="0.5" width="{GW - 1:.0f}" height="{GH - 1:.0f}" rx="4" fill="none" stroke="#163A2B" stroke-width="1.2" />
</svg>"""
    return main_svg, green_svg


def render_yardage_book_html(
    geo: dict[str, Any],
    lidar_analysis: dict[str, Any],
    strategy: dict[str, Any],
    *,
    tiles_dir: Path | None = None,
    diagrams_dir: Path | None = None,
    strict_plain_english: bool = True,
) -> str:
    """Render the complete 19-page 4.25in x 8.80in phone pocket yardage book HTML."""
    errs = validate_strategy_config(strategy, strict_plain_english=strict_plain_english)
    if errs:
        raise ValueError("Invalid yardage book strategy config:\n  - " + "\n  - ".join(errs))

    total_pages = 19
    course_name = strategy["course_name"]
    player_label = strategy["player_label"]
    tee_label = strategy["tee_label"]
    tee_short_label = strategy.get("tee_short_label", "TEE")
    badge_tag = strategy.get("edition_tag", "FINAL · LiDAR")
    target_label = strategy.get("target_label", "Low Round Target")
    holes = strategy["holes"]
    club_disp = strategy["club_dispersion_50"]

    atk_list = [f"#{hn}" for hn in range(1, 19) if holes[str(hn)]["mode"] == "ATTACK"]
    sel_count = sum(1 for hn in range(1, 19) if holes[str(hn)]["mode"] == "SELECTIVE")
    mng_count = sum(1 for hn in range(1, 19) if holes[str(hn)]["mode"] == "MANAGE")

    # Club carry grid cells
    carry_cells = []
    for item in strategy["club_carries"]:
        styles = []
        if item.get("wide"):
            styles.append("grid-column: span 2")
        if item.get("group") == "partner":
            styles.append("background:#FFFBEB; border-color:#F59E0B")
        elif item.get("wide"):
            styles.append("background:#EEF6FB; border-color:#93C5FD")
        style_attr = f' style="{"; ".join(styles)};"' if styles else ""
        carry_cells.append(
            f'<div class="cg-cell"{style_attr}><span class="cg-c">{html_lib.escape(item["club"])}</span>'
            f'<span class="cg-y">{html_lib.escape(item["carry"])}</span>'
            f'<span class="cg-t">{html_lib.escape(item["spread"])}</span></div>'
        )

    def idx_rows(h_range: range) -> str:
        out = []
        for hn in h_range:
            s = holes[str(hn)]
            dot_cls = {"ATTACK": "d-atk", "SELECTIVE": "d-sel", "MANAGE": "d-mng"}[s["mode"]]
            tshort = s.get("tee_index_short") or (
                "Dr" if s["tee_club"] == "Driver" else s["tee_club"].replace(" LOCK", "")
            )
            setup_short = {"LEFT": "Left", "CENTER": "Ctr", "RIGHT": "Right"}[s["tee_setup"]]
            idx_key = s.get("index_key") or s.get("elev_pill", "Flat")[:11]
            star = "<span class='star-h'>&#9733;</span>" if s.get("stroke_hole") else ""
            out.append(
                f"<tr><td class='c'><span class='dot {dot_cls}'></span><strong>#{hn}</strong>{star}</td>"
                f"<td class='c'><code>{html_lib.escape(tshort)}</code></td><td class='c st-c'>{setup_short}</td>"
                f"<td class='c el-c'>{html_lib.escape(idx_key)}</td><td class='c pg-c'>p{hn + 1}</td></tr>"
            )
        return "\n".join(out)

    map_legend_html = strategy.get("map_legend_html")
    hole_pages = []
    for hn in range(1, 19):
        hgeo = geo["holes"][str(hn)]
        glidar = lidar_analysis["holes"][str(hn)]
        spec = holes[str(hn)]
        main_svg, green_svg = build_hole_svgs(
            hn, hgeo, glidar, spec, club_disp,
            tiles_dir=tiles_dir, diagrams_dir=diagrams_dir,
            tee_short_label=tee_short_label, map_legend_html=map_legend_html,
        )
        badge_cls = {"ATTACK": "b-attack", "SELECTIVE": "b-selective", "MANAGE": "b-manage"}[spec["mode"]]
        tbc = spec.get("tee_badge_class")
        if tbc in ("dr", "iron", "p1", "p2"):
            club_cls = f"yb-{tbc}"
        else:
            club_cls = "yb-dr" if spec["tee_club"] == "Driver" else "yb-iron"
        nine_lbl = "Front 9" if hn <= 9 else "Back 9"
        star_hdr = " <span class='yb-star'>&#9733;</span>" if spec.get("stroke_hole") else ""
        tee_lbl = html_lib.escape(spec.get("tee_lbl", "TEE SHOT"))
        app_lbl = html_lib.escape(spec.get("app_lbl", "APPROACH"))

        # Tour Carry / Run-Out / Width Cover Bar (optional per-hole)
        cover_bar_html = ""
        hnums = spec.get("hazard_numbers") or []
        if hnums:
            items_html = []
            for hkind, hlbl, hval in hnums:
                k_txt, k_cls = HAZARD_KIND_META[hkind]
                items_html.append(
                    f'<span class="tc-item"><span class="tc-k {k_cls}">{k_txt}</span>'
                    f'<span class="tc-l">{html_lib.escape(str(hlbl))}</span>'
                    f'<span class="tc-v">{html_lib.escape(str(hval))}</span></span>'
                )
            cover_bar_html = f'    <div class="tour-cover-bar">{"".join(items_html)}</div>\n'

        # Tour Front / Mid / Back Green Depth Strip (auto-computed on every hole!)
        fmb = compute_green_fmb(hgeo, spec)
        fmb_cls = "fmb-v fmb-v-sm" if max(len(fmb["front"]), len(fmb["mid"]), len(fmb["back"])) > 6 else "fmb-v"
        fmb_html = (
            f'        <div class="green-fmb-bar">\n'
            f'          <div class="fmb-grid">\n'
            f'            <div class="fmb-cell"><span class="fmb-k">FRONT</span><span class="{fmb_cls}">{html_lib.escape(fmb["front"])}</span></div>\n'
            f'            <div class="fmb-cell fmb-mid"><span class="fmb-k">MID</span><span class="{fmb_cls}">{html_lib.escape(fmb["mid"])}</span></div>\n'
            f'            <div class="fmb-cell"><span class="fmb-k">BACK</span><span class="{fmb_cls}">{html_lib.escape(fmb["back"])}</span></div>\n'
            f'          </div>\n'
            f'          <div class="fmb-note">{html_lib.escape(fmb["note"])}</div>\n'
            f'        </div>'
        )

        hole_pages.append(f"""
<div class="phone-page">
  <div class="yb-hole">
    <div class="yb-hdr">
      <div class="yb-hdr-left">
        <span class="yb-num">#{hn}{star_hdr}</span>
        <span class="yb-par">P{hgeo['par']} &middot; {html_lib.escape(spec['tm_range'])} &middot; SI {spec['si']}</span>
      </div>
      <div class="yb-hdr-right">
        <span class="yb-who {club_cls}">{html_lib.escape(spec['tee_club'].upper())}</span>
        <span class="badge {badge_cls}">{spec['mode']}</span>
      </div>
    </div>
    <div class="yb-map-wrap">
{main_svg}
    </div>
{cover_bar_html}    <div class="yb-bottom">
      <div class="yb-green-col">
{green_svg}
{fmb_html}
      </div>
      <div class="yb-notes-col">
        <div class="yb-note">
          <div class="note-hdr-row">
            <span class="yb-lbl lbl-tee">{tee_lbl}</span>
            <span class="setup-pill">TEE BOX: {spec['tee_setup']}</span>
          </div>
          <p>{spec['tee_note']}</p>
        </div>
        <div class="yb-note">
          <span class="yb-lbl lbl-app">{app_lbl}</span>
          <p>{spec['app_note']}</p>
        </div>
        <div class="yb-note yb-note-dead">
          <span class="yb-lbl lbl-dead">DEAD MISS</span>
          <p>{spec['dead_note']}</p>
        </div>
      </div>
    </div>
    <div class="miss-strip">
      <span class="miss-strip-hdr">IF YOU MISS</span>
      <span class="miss-strip-body">{spec['miss_note']}</span>
    </div>
  </div>
  <div class="page-footer">
    <span>{html_lib.escape(course_name)} Pocket Book &mdash; {html_lib.escape(player_label)}</span>
    <span>{nine_lbl} &middot; Hole #{hn} &middot; {hn + 1}/{total_pages}</span>
  </div>
</div>""")

    carries_title = html_lib.escape(strategy.get("carries_title", "True On-Course Carries & Real 50% Dispersion"))
    carries_sub = html_lib.escape(strategy.get("carries_subtitle", "Med Carry (±Width)"))
    idx_col2_hdr = html_lib.escape(strategy.get("index_col2_hdr", "Tee"))
    lidar_source_short = html_lib.escape(strategy.get("lidar_source_short", "1m USGS LiDAR"))
    rule0_text = strategy.get(
        "rule0_text",
        "RULE 0: Apply the hole's &uarr;/&darr; elevation FIRST, then follow the map color!",
    )
    default_key_rows = [
        ("kr-g", "kp-g", "🟢 FAIRWAY", "<strong>STOCK CLUB</strong> &mdash; play exact on-course carry below. (Purple dashed line = fairway target angled AWAY from OB!)"),
        ("kr-h", "kp-h", "⚡ PINE STRAW", "<strong>Open Pine Straw (No Branches) = HOT!</strong> Wedges/<code>9i</code> = <strong>STOCK</strong> &middot; Mid-irons+ = <strong>-1 CLUB</strong> (+12y roll)."),
        ("kr-y", "kp-y", "🟡 +1 CLUB", "<strong>Rough (&le;155y) &amp; Short Scrub (&le;135y plays)</strong> &middot; Par-3 Safe Fairway Apron."),
        ("kr-o", "kp-o", "🟠 +1.5–2", "<strong>Deep Scrub (&gt;135y) &amp; Fairway Sand &rarr; FRONT EDGE</strong> (Back cliffs: <strong>CAP / APRON!</strong>). Greenside Sand = <strong>1.6&times;</strong>."),
        ("kr-r", "kp-r", "🔴 PUNCH / OB", "<strong>Trees = 1-shot punch</strong> &middot; <strong>Black/White Line = OUT OF BOUNDS</strong> (tee setup angles AWAY!)."),
    ]
    key_rows_html = "\n    ".join(
        f'<div class="key-row {rc}"><span class="k-pill {pc}">{pt}</span><div>{bh}</div></div>'
        for rc, pc, pt, bh in strategy.get("miss_key_rows", default_key_rows)
    )

    pre_club_rule = strategy.get(
        "pre_club_rule",
        "<strong>3-SECOND PRE-CLUB RULE:</strong> <strong>(1)</strong> Apply hole &uarr;/&darr; elevation &rarr; "
        "<strong>(2)</strong> Read lie color &rarr; <strong>(3)</strong> Club to the <strong>purple LiDAR flat-shelf dot</strong> "
        "(NOT a red-edge flag!). Shaved front/right aprons beat Rough every time!",
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>{html_lib.escape(course_name)} — Phone Pocket Yardage Book</title>
<style>
  @page {{ size: 4.25in 8.80in; margin: 0.16in 0.16in 0.15in 0.16in; }}
  * {{ box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }}
  body {{ font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif; color: #1A2421; font-size: 8.3px; line-height: 1.25; margin: 0; padding: 0; background: #FFFFFF; }}
  .phone-page {{ page-break-before: always; break-before: page; }}
  .phone-page.first {{ page-break-before: auto; break-before: auto; }}
  .hero {{ background: linear-gradient(135deg, #163A2B 0%, #1F513B 100%); color: #FFFFFF; border-radius: 6px; padding: 7.5px 10px 6.5px 10px; margin-bottom: 5.5px; border-bottom: 2.5px solid #C8A24A; }}
  .hero-row {{ display: flex; justify-content: space-between; align-items: baseline; }}
  .hero h1 {{ font-size: 13.0px; font-weight: 800; margin: 0; letter-spacing: -0.25px; }}
  .hero-tag {{ font-size: 6.9px; font-weight: 800; background: #C8A24A; color: #122B20; padding: 1px 5px; border-radius: 3px; }}
  .hero-sub {{ font-size: 7.6px; color: #D7E7DE; margin-top: 1.5px; font-weight: 500; }}
  .hero-stats {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; margin-top: 5.5px; padding-top: 4.5px; border-top: 1px solid rgba(255,255,255,0.20); }}
  .hs-l {{ font-size: 6.1px; text-transform: uppercase; letter-spacing: 0.45px; color: #E5C878; font-weight: 700; display: block; }}
  .hs-v {{ font-size: 7.8px; font-weight: 800; color: #FFFFFF; display: block; }}
  h2 {{ font-size: 9.0px; font-weight: 800; color: #163A2B; margin: 5.5px 0 3px 0; padding-bottom: 1.8px; border-bottom: 1.4px solid #163A2B; display: flex; justify-content: space-between; align-items: baseline; }}
  h2 span.sub {{ font-size: 6.8px; font-weight: 600; color: #53635C; }}
  .rule0 {{ background: #163A2B; color: #FEF08A; font-size: 7.4px; font-weight: 700; padding: 3.5px 7px; border-radius: 4px; margin-bottom: 3.5px; }}
  .key-stack {{ display: flex; flex-direction: column; gap: 3px; margin-bottom: 5.5px; }}
  .key-row {{ display: grid; grid-template-columns: 78px 1fr; gap: 6px; align-items: center; padding: 3.4px 5.5px; border-radius: 4px; font-size: 7.4px; line-height: 1.21; border: 1px solid; }}
  .kr-g {{ background: #ECFDF5; border-color: #6EE7B7; }}
  .kr-h {{ background: #D1FAE5; border-color: #059669; }}
  .kr-y {{ background: #FEFCE8; border-color: #EAB308; }}
  .kr-o {{ background: #FFF7ED; border-color: #F97316; }}
  .kr-b {{ background: #EFF6FF; border-color: #3B82F6; }}
  .kr-r {{ background: #FEF2F2; border-color: #EF4444; }}
  .k-pill {{ display: inline-block; text-align: center; font-size: 6.5px; font-weight: 900; padding: 2px 3.5px; border-radius: 3px; }}
  .kp-g {{ background: #15803D; color: #FFFFFF; }}
  .kp-h {{ background: #047857; color: #FEF08A; }}
  .kp-y {{ background: #EAB308; color: #1C1917; }}
  .kp-o {{ background: #EA580C; color: #FFFFFF; }}
  .kp-b {{ background: #1D4ED8; color: #FFFFFF; }}
  .kp-r {{ background: #DC2626; color: #FFFFFF; }}
  .club-grid {{ display: grid; grid-template-columns: repeat(6, 1fr); gap: 2.8px; margin-bottom: 5.5px; }}
  .cg-cell {{ border: 1px solid #CFDAD4; border-radius: 3.5px; background: #F6FAF8; text-align: center; padding: 2.6px 2px; }}
  .cg-c {{ font-size: 7.2px; font-weight: 900; color: #163A2B; display: block; }}
  .cg-y {{ font-size: 7.9px; font-weight: 800; color: #0C4A6E; display: block; line-height: 1.1; }}
  .cg-t {{ font-size: 6.0px; color: #54635C; display: block; }}
  .idx-2col {{ display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-bottom: 4.5px; }}
  table.idx-tbl {{ width: 100%; border-collapse: collapse; font-size: 6.9px; }}
  .idx-tbl th {{ background: #163A2B; color: #FFFFFF; padding: 2.3px 1.5px; font-size: 6.3px; text-align: center; border: 1px solid #163A2B; }}
  .idx-tbl td {{ padding: 2.1px 1.5px; border: 1px solid #D9E2DD; line-height: 1.14; }}
  .idx-tbl tbody tr:nth-child(even) {{ background: #F7FAF8; }}
  .c {{ text-align: center; }}
  .st-c {{ font-size: 6.3px; font-weight: 800; color: #6B21A8; }}
  .el-c {{ font-size: 6.0px; font-weight: 700; color: #3B4D45; white-space: nowrap; }}
  .pg-c {{ font-size: 6.3px; font-weight: 700; color: #6B7A73; }}
  .dot {{ display: inline-block; width: 4.8px; height: 4.8px; border-radius: 50%; margin-right: 1.8px; vertical-align: middle; }}
  .d-atk {{ background: #1E7E4A; }}
  .d-sel {{ background: #D49B1A; }}
  .d-mng {{ background: #B83227; }}
  .sim-bar {{ background: #F5F3FF; border: 1px solid #DDD6FE; border-left: 3px solid #7C3AED; border-radius: 4px; padding: 4px 6px; font-size: 6.95px; line-height: 1.25; color: #1F2937; margin-bottom: 3.5px; }}
  code {{ font-family: "SF Mono", Menlo, Monaco, Consolas, monospace; font-size: 7.0px; background: #E8F0EC; color: #123124; padding: 0.3px 2px; border-radius: 2.2px; font-weight: 700; }}
  .badge {{ display: inline-block; padding: 1.6px 4.2px; border-radius: 3px; font-size: 6.6px; font-weight: 800; letter-spacing: 0.25px; text-transform: uppercase; white-space: nowrap; }}
  .b-attack {{ background: #1E7E4A; color: #FFFFFF; }}
  .b-selective {{ background: #D49B1A; color: #FFFFFF; }}
  .b-manage {{ background: #B83227; color: #FFFFFF; }}
  .yb-hole {{ border: 1px solid #C6D3CC; border-radius: 6px; padding: 3.5px 4.5px; background: #FCFDFC; display: flex; flex-direction: column; gap: 3.0px; }}
  .yb-hdr {{ background: #163A2B; color: #FFFFFF; border-radius: 4.5px; padding: 3.8px 6.5px; display: flex; justify-content: space-between; align-items: center; gap: 4px; border-bottom: 2px solid #C8A24A; }}
  .yb-hdr-left {{ display: flex; align-items: baseline; gap: 4.5px; }}
  .yb-hdr-right {{ display: flex; align-items: center; gap: 3.5px; }}
  .yb-num {{ font-size: 13px; font-weight: 900; color: #F6C945; letter-spacing: -0.3px; }}
  .yb-par {{ font-size: 8.0px; font-weight: 600; color: #E3EEE8; white-space: nowrap; }}
  .yb-who {{ font-size: 6.6px; font-weight: 800; padding: 1.5px 4.2px; border-radius: 3px; white-space: nowrap; }}
  .yb-dr {{ background: #1D4E89; color: #FFFFFF; border: 1px solid #90CAF9; }}
  .yb-iron {{ background: #5C472B; color: #FFFFFF; border: 1px solid #E5C878; }}
  .yb-p1 {{ background: #1D4E89; color: #FFFFFF; border: 1px solid #90CAF9; }}
  .yb-p2 {{ background: #78350F; color: #FEF3C7; border: 1px solid #FBBF24; }}
  .yb-star {{ color: #FDE047; font-size: 10.5px; vertical-align: top; }}
  .star-h {{ color: #B45309; font-size: 6.5px; margin-left: 1px; font-weight: 900; }}
  .yb-map-wrap {{ width: 100%; line-height: 0; }}
  .hole-map-svg {{ width: 100%; height: auto; display: block; border-radius: 4px; }}
  .tour-cover-bar {{ background: #122B20; border: 1px solid #C8A24A; border-radius: 3.5px; padding: 2.3px 4.5px; display: flex; justify-content: space-between; align-items: center; gap: 3px; flex-wrap: nowrap; }}
  .tc-item {{ display: inline-flex; align-items: center; gap: 2.2px; font-size: 6.25px; line-height: 1.1; white-space: nowrap; }}
  .tc-k {{ font-size: 5.3px; font-weight: 900; padding: 0.7px 2.8px; border-radius: 2px; letter-spacing: 0.25px; color: #FFFFFF; }}
  .tc-carry {{ background: #1D4ED8; }}
  .tc-runout {{ background: #B91C1C; }}
  .tc-cover {{ background: #047857; }}
  .tc-width {{ background: #92400E; }}
  .tc-l {{ color: #D7E7DE; font-weight: 600; }}
  .tc-v {{ color: #FEF08A; font-weight: 900; }}
  .yb-bottom {{ display: grid; grid-template-columns: 126px 1fr; gap: 5px; align-items: stretch; }}
  .yb-green-col {{ display: flex; flex-direction: column; gap: 2.2px; line-height: 0; }}
  .green-inset-svg {{ width: 100%; height: auto; display: block; border-radius: 4px; }}
  .green-fmb-bar {{ border: 1px solid #163A2B; border-radius: 3.5px; overflow: hidden; background: #F4F8F6; line-height: 1.1; }}
  .fmb-grid {{ display: grid; grid-template-columns: repeat(3, 1fr); border-bottom: 1px solid #CFDAD4; }}
  .fmb-cell {{ text-align: center; padding: 1.6px 0.5px; border-right: 1px solid #CFDAD4; }}
  .fmb-cell:last-child {{ border-right: none; }}
  .fmb-mid {{ background: #E6F2EC; }}
  .fmb-k {{ display: block; font-size: 5.0px; font-weight: 800; color: #53635C; letter-spacing: 0.25px; }}
  .fmb-v {{ display: block; font-size: 6.4px; font-weight: 900; color: #122B20; white-space: nowrap; }}
  .fmb-v-sm {{ font-size: 5.4px; letter-spacing: -0.2px; }}
  .fmb-note {{ background: #163A2B; color: #F2D98B; text-align: center; font-size: 5.3px; font-weight: 800; padding: 1.4px 2px; letter-spacing: 0.15px; white-space: nowrap; }}
  .yb-notes-col {{ display: flex; flex-direction: column; justify-content: space-between; gap: 2.5px; }}
  .yb-note {{ background: #F4F8F6; border: 1px solid #D9E4DE; border-radius: 3.5px; padding: 2.6px 4.5px; font-size: 7.05px; line-height: 1.19; }}
  .yb-note p {{ margin: 1.0px 0 0 0; }}
  .yb-note-dead {{ background: #FEF3F2; border-color: #F5C6C2; color: #6B1F19; }}
  .note-hdr-row {{ display: flex; justify-content: space-between; align-items: center; gap: 4px; }}
  .setup-pill {{ display: inline-block; background: #581C87; color: #FFFFFF; font-size: 5.9px; font-weight: 900; padding: 0.6px 4px; border-radius: 2.2px; }}
  .yb-lbl {{ display: inline-block; font-size: 6.0px; font-weight: 800; letter-spacing: 0.4px; padding: 0.5px 3.5px; border-radius: 2px; text-transform: uppercase; }}
  .lbl-tee {{ background: #163A2B; color: #F6C945; }}
  .lbl-app {{ background: #1E7E4A; color: #FFFFFF; }}
  .lbl-dead {{ background: #B83227; color: #FFFFFF; }}
  .miss-strip {{ background: #FFFDF5; border: 1.2px solid #E5B84B; border-left: 3.5px solid #EA580C; border-radius: 4px; padding: 3.0px 5.0px; font-size: 7.0px; line-height: 1.21; }}
  .miss-strip-hdr {{ display: inline-block; background: #EA580C; color: #FFFFFF; font-size: 6.0px; font-weight: 900; padding: 0.8px 4px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }}
  .miss-strip-body {{ color: #1F2937; }}
  .mc-y {{ color: #854D0E; font-weight: 800; }}
  .mc-o {{ color: #C2410C; font-weight: 800; }}
  .mc-h {{ color: #047857; font-weight: 800; }}
  .mc-b {{ color: #1D4ED8; font-weight: 800; }}
  .mc-r {{ color: #B91C1C; font-weight: 800; }}
  .page-footer {{ margin-top: 2.4px; padding-top: 2.0px; border-top: 1px solid #E0E6E3; font-size: 6.5px; color: #6B7A73; display: flex; justify-content: space-between; }}
</style>
</head>
<body>
<div class="phone-page first">
  <div class="hero">
    <div class="hero-row">
      <h1>{html_lib.escape(course_name)} &middot; Pocket Book</h1>
      <span class="hero-tag">{html_lib.escape(badge_tag)}</span>
    </div>
    <div class="hero-sub">{html_lib.escape(player_label)} &middot; {html_lib.escape(tee_label)} &middot; {len(atk_list)} Atk &middot; {sel_count} Sel &middot; {mng_count} Mng</div>
    <div class="hero-stats">
      <div><span class="hs-l">Target</span><span class="hs-v">{html_lib.escape(target_label)}</span></div>
      <div><span class="hs-l">Green Maps</span><span class="hs-v">{lidar_source_short}</span></div>
      <div><span class="hs-l">Attack Holes ({len(atk_list)})</span><span class="hs-v">{html_lib.escape(' '.join(atk_list) or 'None')}</span></div>
    </div>
  </div>
  <h2>On-Map Color-Coded Miss Key <span class="sub">Plain English &middot; OB-Audited</span></h2>
  <div class="rule0">{rule0_text}</div>
  <div class="key-stack">
    {key_rows_html}
  </div>
  <h2>{carries_title} <span class="sub">{carries_sub}</span></h2>
  <div class="club-grid">{"".join(carry_cells)}</div>
  <h2>18-Hole Swipe Index <span class="sub"><span class="dot d-atk"></span>Atk &nbsp;<span class="dot d-sel"></span>Sel &nbsp;<span class="dot d-mng"></span>Mng &middot; OB-Safe Tee Setup</span></h2>
  <div class="idx-2col">
    <table class="idx-tbl"><thead><tr><th>#</th><th>{idx_col2_hdr}</th><th>Setup</th><th>OB / Elev</th><th>Pg</th></tr></thead><tbody>{idx_rows(range(1, 10))}</tbody></table>
    <table class="idx-tbl"><thead><tr><th>#</th><th>{idx_col2_hdr}</th><th>Setup</th><th>OB / Elev</th><th>Pg</th></tr></thead><tbody>{idx_rows(range(10, 19))}</tbody></table>
  </div>
  <div class="sim-bar">{pre_club_rule}</div>
  <div class="page-footer">
    <span>{html_lib.escape(course_name)} Pocket Book &mdash; {html_lib.escape(player_label)}</span>
    <span>LiDAR Key &amp; Setup &middot; Swipe for #1&ndash;#18 &middot; 1/{total_pages}</span>
  </div>
</div>
{"".join(hole_pages)}
</body>
</html>"""


def find_chrome_binary() -> str | None:
    """Locate headless Chrome/Chromium executable on macOS or Linux."""
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
    ]
    for c in candidates:
        if c and Path(c).exists():
            return str(c)
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render a 19-page mobile phone golf yardage book (HTML & PDF).")
    parser.add_argument("--course-geo", required=True, type=Path)
    parser.add_argument("--lidar-analysis", required=True, type=Path)
    parser.add_argument("--strategy", required=True, type=Path)
    parser.add_argument("--out-html", required=True, type=Path)
    parser.add_argument("--out-pdf", type=Path, default=None)
    parser.add_argument("--tiles-dir", type=Path, default=None)
    parser.add_argument("--diagrams-dir", type=Path, default=None)
    parser.add_argument("--allow-shorthand", action="store_true")
    args = parser.parse_args(argv)

    geo = json.loads(args.course_geo.read_text())
    lidar = json.loads(args.lidar_analysis.read_text())
    strategy = json.loads(args.strategy.read_text())

    html_doc = render_yardage_book_html(
        geo, lidar, strategy,
        tiles_dir=args.tiles_dir,
        diagrams_dir=args.diagrams_dir,
        strict_plain_english=not args.allow_shorthand,
    )
    args.out_html.parent.mkdir(parents=True, exist_ok=True)
    args.out_html.write_text(html_doc)
    print(f"Wrote 19-page yardage book HTML -> {args.out_html} ({len(html_doc)} bytes)")

    if args.out_pdf:
        chrome = find_chrome_binary()
        if not chrome:
            raise SystemExit("Chrome/Chromium binary not found; cannot render PDF.")
        args.out_pdf.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="yb-chrome-") as tmp_profile:
            subprocess.run(
                [
                    chrome,
                    "--headless=new",
                    "--no-sandbox",
                    "--disable-gpu",
                    f"--user-data-dir={tmp_profile}",
                    "--no-pdf-header-footer",
                    f"--print-to-pdf={args.out_pdf.resolve()}",
                    args.out_html.resolve().as_uri(),
                ],
                check=True,
            )
        print(f"Rendered 19-page yardage book PDF -> {args.out_pdf}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
