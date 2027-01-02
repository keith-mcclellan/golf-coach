"""Strict zero-dependency TDD test suite for the reusable mobile yardage book CLIs and skill.

Covers:
  - tools/fetch_course_geo_lidar.py (PNG header parser, Web Mercator math, striped/tiled/Deflate
    Float32 TIFF parser, 1m LiDAR slope/fall-line/inner-shelf optimizer, 30-60d golfer dispersion
    & lie retention engine, OB & 400%-zoom audit HTML builders, CLI subcommands)
  - tools/render_yardage_book.py (strict config & plain-English validation, 19-page phone HTML
    renderer, Skia-safe relative tile offsets, aerial fallback, HTML escaping, CLI execution)
  - .agents/skills/yardage-book-builder/ (frontmatter, schema reference, public-repo hygiene)

Runs with stock Python 3 stdlib: `python3 -m unittest discover -s tests/python -v`.
"""

from __future__ import annotations

from contextlib import redirect_stdout
import io
import json
import math
from pathlib import Path
import re
import struct
import sys
import tempfile
import unittest
import zlib
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
TOOLS_DIR = REPO_ROOT / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import fetch_course_geo_lidar as geo_cli  # type: ignore[import-not-found]
import render_yardage_book as yb_cli  # type: ignore[import-not-found]


def _make_minimal_png(width: int, height: int) -> bytes:
    """Create a valid minimal PNG header+IHDR payload for png_dims testing."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", len(ihdr)) + b"IHDR" + ihdr + struct.pack(">I", 0)


def _build_float32_tiff(
    grid: list[list[float]],
    *,
    endian: str = "<",
    tiled: bool = False,
    tile_size: int = 4,
    deflate: bool = False,
    bps: int = 32,
) -> bytes:
    """Construct a valid classic Float32 TIFF byte stream (striped or tiled, raw or Deflate)."""
    h = len(grid)
    w = len(grid[0])
    magic_bytes = b"II" if endian == "<" else b"MM"
    comp = 8 if deflate else 1

    chunks: list[bytes] = []
    if not tiled:
        # Split into 2 strips when h >= 2 to verify multi-strip assembly
        split = max(1, h // 2)
        for r0, r1 in ((0, split), (split, h)) if split < h else ((0, h),):
            flat = [grid[r][c] for r in range(r0, r1) for c in range(w)]
            raw = struct.pack(endian + f"{len(flat)}f", *flat)
            chunks.append(zlib.compress(raw) if deflate else raw)
    else:
        nx = (w + tile_size - 1) // tile_size
        ny = (h + tile_size - 1) // tile_size
        for ty in range(ny):
            for tx in range(nx):
                flat = []
                for r in range(tile_size):
                    gy = ty * tile_size + r
                    for c in range(tile_size):
                        gx = tx * tile_size + c
                        flat.append(grid[gy][gx] if (gy < h and gx < w) else -9999.0)
                raw = struct.pack(endian + f"{len(flat)}f", *flat)
                chunks.append(zlib.compress(raw) if deflate else raw)

    # Assemble header + chunk data + out-of-line offset arrays + IFD
    buf = bytearray(magic_bytes + struct.pack(endian + "HI", 42, 0))  # placeholder IFD offset
    offsets: list[int] = []
    byte_counts: list[int] = []
    for ch in chunks:
        offsets.append(len(buf))
        byte_counts.append(len(ch))
        buf.extend(ch)

    entries: list[tuple[int, int, int, list[int]]] = [
        (256, 4, 1, [w]),
        (257, 4, 1, [h]),
        (258, 3, 1, [bps]),
        (259, 3, 1, [comp]),
    ]
    if not tiled:
        entries.append((273, 4, len(offsets), offsets))
        entries.append((279, 4, len(byte_counts), byte_counts))
    else:
        entries.append((322, 4, 1, [tile_size]))
        entries.append((323, 4, 1, [tile_size]))
        entries.append((324, 4, len(offsets), offsets))
        entries.append((325, 4, len(byte_counts), byte_counts))

    # Write out-of-line arrays (>4 bytes) first
    extra_offs: dict[int, int] = {}
    for tag, typ, cnt, vals in entries:
        sz = (2 if typ == 3 else 4) * cnt
        if sz > 4:
            extra_offs[tag] = len(buf)
            fmt = "H" if typ == 3 else "I"
            buf.extend(struct.pack(endian + fmt * cnt, *vals))

    ifd_off = len(buf)
    struct.pack_into(endian + "I", buf, 4, ifd_off)
    buf.extend(struct.pack(endian + "H", len(entries)))
    for tag, typ, cnt, vals in sorted(entries, key=lambda e: e[0]):
        sz = (2 if typ == 3 else 4) * cnt
        if sz <= 4:
            fmt = "H" if typ == 3 else "I"
            raw_val = struct.pack(endian + fmt * cnt, *vals).ljust(4, b"\x00")
            buf.extend(struct.pack(endian + "HHI", tag, typ, cnt) + raw_val)
        else:
            buf.extend(struct.pack(endian + "HHII", tag, typ, cnt, extra_offs[tag]))
    buf.extend(struct.pack(endian + "I", 0))  # next IFD = 0
    return bytes(buf)


def _make_synthetic_plane_grid(
    size: int,
    half_m: float,
    elev_fn: Any,
) -> list[list[float]]:
    """Build a north-up (size x size) elevation grid over [-half_m, +half_m]."""
    cell = (2.0 * half_m) / size
    grid: list[list[float]] = []
    for r in range(size):
        north_m = half_m - (r + 0.5) * cell
        row: list[float] = []
        for c in range(size):
            east_m = -half_m + (c + 0.5) * cell
            row.append(float(elev_fn(east_m, north_m)))
        grid.append(row)
    return grid


def _make_synthetic_18_hole_bundle() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Build a complete, valid, course-agnostic 18-hole (geo, lidar_analysis, strategy) fixture."""
    poly = [[-13.0, -14.0], [13.0, -14.0], [14.0, 0.0], [12.0, 14.0], [-12.0, 14.0], [-14.0, 0.0]]
    grid = _make_synthetic_plane_grid(76, 38.0, lambda e, n: 100.0 + 0.02 * e + 0.015 * n)
    sample_lidar = geo_cli.analyze_green_lidar(poly, 0.0, grid, 38.0, apply_smoothing=False)

    geo_holes: dict[str, Any] = {}
    lidar_holes: dict[str, Any] = {}
    strat_holes: dict[str, Any] = {}

    modes = (
        ["ATTACK"] * 6 + ["SELECTIVE"] * 4 + ["MANAGE"] * 8
    )  # 6 Atk, 4 Sel, 8 Mng
    setups = ["LEFT", "RIGHT", "CENTER"]

    for hn in range(1, 19):
        par = 3 if hn in (6, 15) else (5 if hn in (5, 10) else 4)
        card = 175 if par == 3 else (515 if par == 5 else 385)
        geo_holes[str(hn)] = {
            "par": par,
            "card_yds": card,
            "straight_yds": card - 3,
            "bearing_deg": float((hn * 17) % 360),
            "tee_latlon": [35.1900 + hn * 0.0002, -79.4700],
            "gc_latlon": [35.1930 + hn * 0.0002, -79.4690],
            "green_width_y": 28.0,
            "green_depth_y": 28.0,
            "osm_green_local": poly,
        }
        lidar_holes[str(hn)] = sample_lidar
        setup = setups[(hn - 1) % 3]
        spec: dict[str, Any] = {
            "mode": modes[hn - 1],
            "si": hn,
            "tm_range": f"{card - 5}–{card + 5}y",
            "card_yds": card,
            "straight_yds": card - 3,
            "elev_pill": "+12ft (+4y)" if hn % 2 == 0 else "Flat",
            "index_key": "OB L · Flat" if hn == 1 else "Flat",
            "tee_club": "6i" if par == 3 else ("Driver" if hn % 2 == 1 else "7w"),
            "tee_disp_club": "6i" if par == 3 else ("Driver" if hn % 2 == 1 else "7w"),
            "app_disp_club": "6i" if par == 3 else "9i",
            "tee_setup": setup,
            "tee_badge": "6i 172y -> Ctr" if par == 3 else "Dr 248y -> Right-Ctr",
            "app_label": "135y -> 9i",
            "tee_xy": [50.0, 88.0],
            "aim_xy": [53.0, 42.0],
            "land_xy": [55.0, 40.0],
            "green_xy": [50.0, 16.0],
            "dead_xy": [68.0, 15.0],
            "green_target_rf": [1.5, -1.5],
            "green_target_label": "FLAT SHELF",
            "green_elev": "Flat",
            "dead_arrows": [["right", "DEEP BUNKER"]],
            "zones": [
                ["yellow", [[22, 32], [36, 32], [36, 54], [22, 54]], "+1 Rough", [28, 42], "L"],
                ["orange", [[64, 28], [78, 28], [78, 50], [64, 50]], "+1.5 Scrub", [72, 39], "R"],
            ],
            "tee_note": f"Tee on the <strong>{setup}</strong> side. Aim inside the playable fairway.",
            "app_note": "Stock <code>9i</code> to the <strong>flat center shelf</strong>.",
            "dead_note": "<strong>RIGHT BUNKER</strong> &mdash; deep lip.",
            "miss_note": "<span class='mc-y'>Rough (+1):</span> take <code>8i</code>. <span class='mc-h'>Open Pine Straw:</span> plays firm.",
        }
        if hn == 1:
            spec["ob"] = ["L", 16.0, 12.0, 88.0, "OB LEFT (ROAD)"]
            spec["cut135_y"] = 48.0
            spec["bail_from_xy"] = [70.0, 38.0]
            spec["bail_xy"] = [46.0, 24.0]
            spec["bail_label"] = "MISS -> APRON"
            spec["green_extra_tag"] = [68, 24, "BACK CLIFF"]
        strat_holes[str(hn)] = spec

    geo = {"course_name": "Example Links", "holes": geo_holes}
    lidar = {"source": "Synthetic 1m LiDAR", "holes": lidar_holes}
    strategy = {
        "course_name": "Example Links",
        "player_label": "Solo Low Round",
        "tee_label": "White Tees · 6,250y",
        "tee_short_label": "WHITE",
        "edition_tag": "FINAL · LiDAR",
        "target_label": "Gross 74",
        "club_dispersion_50": {
            "Driver": [15.0, 12.0],
            "7w": [10.0, 9.0],
            "6i": [7.0, 6.5],
            "9i": [5.0, 4.5],
        },
        "club_carries": [
            {"club": "Driver", "carry": "248y", "spread": "±15y", "wide": True},
            {"club": "7w", "carry": "215y", "spread": "±10y"},
            {"club": "6i", "carry": "172y", "spread": "±7y"},
            {"club": "9i", "carry": "135y", "spread": "±5y"},
        ],
        "holes": strat_holes,
    }
    return geo, lidar, strategy


class TestGeoAndTiffParsing(unittest.TestCase):
    """Strict unit tests for PNG dims, Mercator projections, and Float32 TIFF decoding."""

    def test_png_dims_valid_and_invalid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "hole.png"
            p.write_bytes(_make_minimal_png(412, 918))
            self.assertEqual(geo_cli.png_dims(p), (412, 918))

            bad = Path(td) / "not_a_png.png"
            bad.write_bytes(b"JPEG_HEADER_NOT_PNG_BYTES_1234567890")
            with self.assertRaisesRegex(ValueError, "Not a valid PNG"):
                geo_cli.png_dims(bad)

    def test_mercator_and_rotated_tile_coords(self) -> None:
        x0, y0 = geo_cli.latlon_to_3857(0.0, 0.0)
        self.assertAlmostEqual(x0, 0.0, places=6)
        self.assertAlmostEqual(y0, 0.0, places=6)

        mx, my = geo_cli.latlon_to_merc_px(0.0, 0.0, 18)
        expected_mid = 256.0 * (2 ** 18) * 0.5
        self.assertAlmostEqual(mx, expected_mid, places=4)
        self.assertAlmostEqual(my, expected_mid, places=4)

        ypp_eq = geo_cli.yds_per_merc_px(0.0, 18)
        self.assertAlmostEqual(ypp_eq, (156543.03392 / (2 ** 18)) * geo_cli.M2Y, places=6)

        coords = geo_cli.tile_coords_for_rotated_box(512.0, 512.0, 100.0, 100.0, 0.0)
        self.assertEqual(coords, [(1, 1), (1, 2), (2, 1), (2, 2)])

    def test_parse_float32_tiff_striped_little_and_big_endian(self) -> None:
        expected = [
            [101.25, 102.50, 103.75],
            [104.125, 105.0, 106.875],
            [107.5, 108.25, 109.0],
        ]
        for endian in ("<", ">"):
            raw = _build_float32_tiff(expected, endian=endian, tiled=False, deflate=False)
            w, h, got = geo_cli.parse_float32_tiff(raw)
            self.assertEqual((w, h), (3, 3))
            for r in range(3):
                for c in range(3):
                    self.assertAlmostEqual(got[r][c], expected[r][c], places=5)

    def test_parse_float32_tiff_tiled_deflate_with_partial_edge_tiles(self) -> None:
        # 5x5 image stored in 4x4 Deflate-compressed tiles -> tests 2x2 tiles + boundary clipping
        expected = [[float(150.0 + r * 1.25 + c * 0.5) for c in range(5)] for r in range(5)]
        raw = _build_float32_tiff(expected, endian="<", tiled=True, tile_size=4, deflate=True)
        w, h, got = geo_cli.parse_float32_tiff(raw)
        self.assertEqual((w, h), (5, 5))
        for r in range(5):
            for c in range(5):
                self.assertAlmostEqual(got[r][c], expected[r][c], places=5)

    def test_parse_float32_tiff_rejects_invalid_inputs(self) -> None:
        with self.assertRaisesRegex(ValueError, "Not a valid TIFF"):
            geo_cli.parse_float32_tiff(b"NOTATIFF")

        bad_bps = _build_float32_tiff([[1.0, 2.0], [3.0, 4.0]], bps=16)
        with self.assertRaisesRegex(ValueError, "Expected 32-bit float TIFF"):
            geo_cli.parse_float32_tiff(bad_bps)


class TestLidarSlopeEngine(unittest.TestCase):
    """Strict physics & optimization tests for analyze_green_lidar."""

    def test_uniform_5pct_west_to_east_plane_exact_slope_and_fall_line(self) -> None:
        poly = [[-12.0, -12.0], [12.0, -12.0], [12.0, 12.0], [-12.0, 12.0]]
        # Elevation increases east at 5.0% -> downhill fall-line points strictly WEST (-right)
        grid = _make_synthetic_plane_grid(76, 38.0, lambda e, n: 100.0 + 0.05 * e)
        res = geo_cli.analyze_green_lidar(poly, 0.0, grid, 38.0, apply_smoothing=False)

        self.assertAlmostEqual(res["median_slope_pct"], 5.0, delta=0.05)
        self.assertEqual(res["flat_pct_le_3_5"], 0.0)
        for cell in res["cells"]:
            self.assertAlmostEqual(cell["s"], 5.0, delta=0.06)
            self.assertAlmostEqual(cell["fr"], -0.05, delta=0.002)
            self.assertAlmostEqual(cell["ff"], 0.0, delta=0.002)

        # Drops 6 yards outside edges: right edge is +18y east (+0.823m = +2.7ft), left is -2.7ft
        expected_drop = 18.0 * geo_cli.Y2M * 0.05 * geo_cli.M2FT
        self.assertAlmostEqual(res["drops_ft"]["right"], expected_drop, delta=0.15)
        self.assertAlmostEqual(res["drops_ft"]["left"], -expected_drop, delta=0.15)
        self.assertAlmostEqual(res["drops_ft"]["short"], 0.0, delta=0.1)
        self.assertAlmostEqual(res["drops_ft"]["long"], 0.0, delta=0.1)

    def test_rotated_bearing_90deg_transforms_forward_axis_east(self) -> None:
        poly = [[-10.0, -10.0], [10.0, -10.0], [10.0, 10.0], [-10.0, 10.0]]
        # Approach bearing = 90 deg (due East). Elevation drops east at 4.0% -> back of green falls off!
        grid = _make_synthetic_plane_grid(76, 38.0, lambda e, n: 100.0 - 0.04 * e)
        res = geo_cli.analyze_green_lidar(poly, 90.0, grid, 38.0, apply_smoothing=False)

        self.assertAlmostEqual(res["median_slope_pct"], 4.0, delta=0.05)
        self.assertLess(res["drops_ft"]["long"], -1.5)
        self.assertGreater(res["drops_ft"]["short"], 1.5)
        self.assertAlmostEqual(res["drops_ft"]["left"], 0.0, delta=0.1)
        self.assertAlmostEqual(res["drops_ft"]["right"], 0.0, delta=0.1)
        self.assertGreater(res["cells"][0]["ff"], 0.035)  # downhill runs forward (+f)

    def test_optimal_target_avoids_left_cliff_and_stays_inside_inner_shelf(self) -> None:
        poly = [[-14.0, -14.0], [14.0, -14.0], [14.0, 14.0], [-14.0, 14.0]]

        def shelf_with_left_cliff(east_m: float, north_m: float) -> float:
            # Flat 0% plateau for east >= -1m; steep 14% cliff dropping off to the west
            if east_m >= -1.0:
                return 100.0
            return 100.0 + 0.14 * (east_m + 1.0)

        grid = _make_synthetic_plane_grid(76, 38.0, shelf_with_left_cliff)
        res = geo_cli.analyze_green_lidar(poly, 0.0, grid, 38.0, apply_smoothing=False)
        opt_r, opt_f = res["opt_rf_yds"]

        self.assertTrue(geo_cli.point_in_poly(opt_r, opt_f, poly))
        self.assertGreaterEqual(geo_cli.dist_to_poly_edge(opt_r, opt_f, poly), 5.0)
        self.assertGreater(opt_r, 2.0, f"Expected optimal target on flat right shelf, got {res['opt_rf_yds']}")
        self.assertLess(abs(opt_f), 4.0)


class TestGolferDispersionEngine(unittest.TestCase):
    """Strict empirical tests for compute_golfer_dispersion."""

    def test_filters_team_incomplete_tops_ricochets_and_computes_exact_stats(self) -> None:
        def _shot(club: str, lie: str, carry: float, total: float, cside_ft: float, tside_ft: float, curve_ft: float, ldir: float, ca: float | None = None, ta: float | None = None) -> dict[str, Any]:
            m: dict[str, Any] = {
                "carry_yds": carry,
                "total_yds": total,
                "carry_side_ft": cside_ft,
                "total_side_ft": tside_ft,
                "curve_ft": curve_ft,
                "launch_direction_deg": ldir,
            }
            if ca is not None:
                m["carry_actual_yds"] = ca
            if ta is not None:
                m["total_actual_yds"] = ta
            return {"club": club, "launch_lie": lie, "metrics": m}

        export_data = {
            "virtual_rounds": [
                {
                    "course": "Example Links",
                    "is_completed": True,
                    "is_team_scorecard": False,
                    "holes": [
                        {
                            "shots": [
                                _shot("Driver", "Tee", 240, 260, 0, 9, 45, -3.0),     # net +3y, crv +15y
                                _shot("Driver", "Tee", 245, 265, 6, 15, 48, -3.5),    # net +5y, crv +16y
                                _shot("Driver", "Tee", 250, 270, 9, 21, 51, -2.5),    # net +7y, crv +17y
                                _shot("Driver", "Tee", 110, 125, -30, -30, 0, -5.0),  # TOP (<65% med) -> EXCLUDE!
                                _shot("9i", "Fairway", 130, 134, -9, -9, 6, -1.0),
                                _shot("9i", "Fairway", 135, 139, 0, 0, 9, 0.0),
                                _shot("8i", "Rough", 150, 155, 0, 0, 0, 0.0, ca=127.5, ta=131.5),   # 85%, 4y roll
                                _shot("8i", "Scrub", 150, 155, 0, 0, 0, 0.0, ca=105.0, ta=110.0),   # 70%, 5y roll
                                _shot("8i", "Scrub", 150, 155, 0, 0, 0, 0.0, ca=45.0, ta=50.0),     # 30% ricochet -> EXCLUDE!
                                _shot("7i", "Pinestraw", 160, 168, 0, 0, 0, 0.0, ca=160.0, ta=174.0),  # 100%, 14y hot roll
                            ]
                        }
                    ],
                },
                {
                    "course": "Example Links",
                    "is_completed": True,
                    "is_team_scorecard": False,
                    "holes": [
                        {
                            "shots": [
                                _shot("Driver", "Tee", 255, 275, 18, 30, 54, -2.0),   # net +10y, crv +18y
                                _shot("Driver", "Tee", 260, 280, 24, 39, 57, -1.5),   # net +13y, crv +19y
                                _shot("9i", "Fairway", 138, 142, 6, 6, 12, 0.5),
                                _shot("9i", "Fairway", 140, 144, 9, 9, 12, 0.5),
                                _shot("9i", "Fairway", 142, 146, 15, 15, 15, 1.0),
                            ]
                        }
                    ],
                },
                {
                    "course": "Other Course",
                    "is_completed": True,
                    "is_team_scorecard": False,
                    "holes": [],
                },
                {
                    "course": "Example Links",
                    "is_completed": True,
                    "is_team_scorecard": True,  # EXCLUDE team round
                    "holes": [{"shots": [_shot("Driver", "Tee", 300, 320, 0, 0, 0, 0)]}],
                },
                {
                    "course": "Example Links",
                    "is_completed": False,  # EXCLUDE incomplete round
                    "is_team_scorecard": False,
                    "holes": [{"shots": [_shot("Driver", "Tee", 300, 320, 0, 0, 0, 0)]}],
                },
            ]
        }

        stats = geo_cli.compute_golfer_dispersion(export_data, min_shots=5)
        self.assertEqual(stats["rounds_analyzed"], 3)
        self.assertEqual(sorted(stats["clubs"].keys()), ["9i", "Driver"])

        drv = stats["clubs"]["Driver"]
        self.assertEqual(drv["n"], 5)  # topped shot & team/incomplete rounds excluded
        self.assertEqual(drv["carry_med_y"], 250.0)
        self.assertEqual(drv["total_med_y"], 270.0)
        self.assertEqual(drv["net_side_med_y"], 7.0)  # sorted sides: [3, 5, 7, 10, 13]
        self.assertEqual(drv["curve_med_y"], 17.0)
        self.assertEqual(drv["start_dir_med_deg"], -2.5)
        self.assertEqual(drv["lat_iqr_half_y"], 2.5)  # (q75=10 - q25=5) / 2
        self.assertEqual(drv["dep_iqr_half_y"], 5.0)  # (q75=275 - q25=265) / 2

        self.assertEqual(stats["lie_penalties"]["Rough"], {"n": 1, "carry_retention_pct": 85.0, "median_roll_y": 4.0})
        self.assertEqual(stats["lie_penalties"]["Scrub"], {"n": 1, "carry_retention_pct": 70.0, "median_roll_y": 5.0})
        self.assertEqual(stats["lie_penalties"]["Pinestraw"], {"n": 1, "carry_retention_pct": 100.0, "median_roll_y": 14.0})

        filtered = geo_cli.compute_golfer_dispersion(export_data, min_shots=5, course_filter="Example Links")
        self.assertEqual(filtered["rounds_analyzed"], 2)


class TestYardageBookValidationAndRenderer(unittest.TestCase):
    """Strict validation, SVG rendering, Skia regression, and CLI tests for render_yardage_book.py."""

    def test_validate_strategy_rejects_missing_fields_bad_enums_and_all_banned_shorthand(self) -> None:
        _, _, strat = _make_synthetic_18_hole_bundle()
        self.assertEqual(yb_cli.validate_strategy_config(strat), [])

        # Missing top-level key
        bad_top = dict(strat)
        del bad_top["club_dispersion_50"]
        errs = yb_cli.validate_strategy_config(bad_top)
        self.assertEqual(errs, ["Missing top-level field: 'club_dispersion_50'"])

        # Bad mode, tee_setup, dispersion club, and coordinate pair
        _, _, strat_bad = _make_synthetic_18_hole_bundle()
        strat_bad["holes"]["4"]["mode"] = "YOLO"
        strat_bad["holes"]["4"]["tee_setup"] = "BACK"
        strat_bad["holes"]["4"]["tee_disp_club"] = "2i"
        strat_bad["holes"]["4"]["green_xy"] = [50.0]
        errs2 = yb_cli.validate_strategy_config(strat_bad)
        self.assertTrue(any("Hole #4: invalid mode 'YOLO'" in e for e in errs2))
        self.assertTrue(any("Hole #4: invalid tee_setup 'BACK'" in e for e in errs2))
        self.assertTrue(any("Hole #4: tee_disp_club='2i' missing" in e for e in errs2))
        self.assertTrue(any("Hole #4: field 'green_xy' must be a 2-element" in e for e in errs2))

        # Every banned shorthand caught in BOTH note fields and map zone tags
        for token in ("Open PS", "R/Sc", "Sc/Sand", "GS Sand"):
            _, _, s_note = _make_synthetic_18_hole_bundle()
            s_note["holes"]["2"]["miss_note"] = f"From {token} take stock club."
            errs_n = yb_cli.validate_strategy_config(s_note, strict_plain_english=True)
            self.assertEqual(len(errs_n), 1, f"Failed to reject {token} in miss_note")
            self.assertIn("Hole #2.miss_note: banned shorthand", errs_n[0])
            self.assertEqual(yb_cli.validate_strategy_config(s_note, strict_plain_english=False), [])

            _, _, s_tag = _make_synthetic_18_hole_bundle()
            s_tag["holes"]["3"]["zones"][0][2] = f"+1 {token}"
            errs_t = yb_cli.validate_strategy_config(s_tag, strict_plain_english=True)
            self.assertEqual(len(errs_t), 1, f"Failed to reject {token} in zone tag")
            self.assertIn("Hole #3.zones[0].tag: banned shorthand", errs_t[0])

    def test_render_19_page_html_contents_skia_relative_tiles_and_escaping(self) -> None:
        geo, lidar, strat = _make_synthetic_18_hole_bundle()
        strat["course_name"] = "Example <script>alert(1)</script> Links"

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tiles_dir = root / "tiles"
            diagrams_dir = root / "diagrams"
            diagrams_dir.mkdir(parents=True)

            # Populate synthetic diagrams + real-coordinate z=18 & z=19 dummy tiles
            for hn in range(1, 19):
                (diagrams_dir / f"hole_{hn:02d}_aerial.png").write_bytes(_make_minimal_png(300, 620))
                h = geo["holes"][str(hn)]
                for z, lat, lon in (
                    (18, 0.5 * (h["tee_latlon"][0] + h["gc_latlon"][0]), 0.5 * (h["tee_latlon"][1] + h["gc_latlon"][1])),
                    (19, h["gc_latlon"][0], h["gc_latlon"][1]),
                ):
                    mx, my = geo_cli.latlon_to_merc_px(lat, lon, z)
                    tx0, ty0 = int(math.floor(mx / 256.0)), int(math.floor(my / 256.0))
                    zdir = tiles_dir / str(z)
                    zdir.mkdir(parents=True, exist_ok=True)
                    for dx in (-1, 0, 1):
                        for dy in (-1, 0, 1):
                            (zdir / f"{tx0 + dx}_{ty0 + dy}.jpg").write_bytes(b"\xff\xd8\xff\xd9")

            # 1) Official diagram mode
            html_out = yb_cli.render_yardage_book_html(
                geo, lidar, strat, tiles_dir=tiles_dir, diagrams_dir=diagrams_dir
            )
            self.assertEqual(html_out.count('<div class="phone-page'), 19)
            self.assertIn("6 Atk &middot; 4 Sel &middot; 8 Mng", html_out)
            self.assertIn("Attack Holes (6)", html_out)
            self.assertIn("Example &lt;script&gt;alert(1)&lt;/script&gt; Links", html_out)
            self.assertNotIn("<script>alert(1)</script>", html_out)
            self.assertIn('stroke="#9333EA"', html_out)
            self.assertIn("SETUP: LEFT", html_out)
            self.assertIn("SETUP: RIGHT", html_out)
            self.assertIn("SETUP: CENTER", html_out)
            self.assertIn("OB LEFT (ROAD)", html_out)
            self.assertIn('clip-path="url(#clipPoly_1)"', html_out)
            self.assertIn("BACK CLIFF", html_out)
            self.assertIn("MISS -&gt; APRON", html_out)

            # Verify Skia 32-bit float culling fix: ALL <image x="..." y="..."> coordinates must stay small!
            img_coords = re.findall(r'<image[^>]*\sx="([^"]+)"\s+y="([^"]+)"', html_out)
            self.assertGreater(len(img_coords), 30)
            for xs, ys in img_coords:
                self.assertLess(abs(float(xs)), 5000.0, f"Raw huge tile X leaked: {xs}")
                self.assertLess(abs(float(ys)), 5000.0, f"Raw huge tile Y leaked: {ys}")

            # 2) Aerial z=18 fallback mode (no diagrams_dir) + Foursomes optional hooks
            strat_fs = json.loads(json.dumps(strat))
            strat_fs["carries_title"] = "Team Carries & 50% Spread"
            strat_fs["index_col2_hdr"] = "Who"
            strat_fs["lidar_source_short"] = "0.6m County LiDAR"
            strat_fs["rule0_text"] = "RULE 0: Winter air + elevation FIRST!"
            strat_fs["miss_key_rows"] = [
                ["kr-b", "kp-b", "WATER", "Avoid penalty water hazards!"],
            ]
            strat_fs["club_carries"][1]["group"] = "partner"
            strat_fs["holes"]["4"]["stroke_hole"] = True
            strat_fs["holes"]["4"]["tee_badge_class"] = "p2"
            strat_fs["holes"]["4"]["tee_index_short"] = "P2·Dr"
            strat_fs["holes"]["4"]["tee_lbl"] = "P2 · TEE"
            strat_fs["holes"]["4"]["app_lbl"] = "P1 · 2ND"
            strat_fs["holes"]["4"]["tee_marker"] = "B"
            strat_fs["holes"]["4"]["alt_tee_xy"] = [50.0, 78.0]
            strat_fs["holes"]["4"]["alt_tee_marker"] = "W"
            strat_fs["holes"]["4"]["zones"].append(["water", [[10, 20], [20, 20], [20, 40], [10, 40]], "WATER", [15, 30], "L"])
            html_fallback = yb_cli.render_yardage_book_html(
                geo, lidar, strat_fs, tiles_dir=tiles_dir, diagrams_dir=None
            )
            self.assertEqual(html_fallback.count('<div class="phone-page'), 19)
            self.assertIn("Team Carries &amp; 50% Spread", html_fallback)
            self.assertIn("0.6m County LiDAR", html_fallback)
            self.assertIn("RULE 0: Winter air + elevation FIRST!", html_fallback)
            self.assertIn("Avoid penalty water hazards!", html_fallback)
            self.assertIn(">B</text>", html_fallback)
            self.assertIn(">W</text>", html_fallback)
            self.assertIn("rgba(37,99,235,0.28)", html_fallback)
            self.assertIn("background:#FFFBEB; border-color:#F59E0B", html_fallback)
            self.assertIn("yb-p2", html_fallback)
            self.assertIn("P2·Dr", html_fallback)
            self.assertIn("P2 · TEE", html_fallback)
            self.assertIn("P1 · 2ND", html_fallback)
            self.assertIn("yb-star", html_fallback)
            self.assertIn(str(tiles_dir / "18"), html_fallback)
            fb_coords = re.findall(r'<image[^>]*\sx="([^"]+)"\s+y="([^"]+)"', html_fallback)
            self.assertGreater(len(fb_coords), 30)
            for xs, ys in fb_coords:
                self.assertLess(abs(float(xs)), 5000.0, f"Fallback tile X leaked: {xs}")
                self.assertLess(abs(float(ys)), 5000.0, f"Fallback tile Y leaked: {ys}")

    def test_tour_caddie_hazard_numbers_and_green_fmb_depth_strip(self) -> None:
        geo, lidar, strat = _make_synthetic_18_hole_bundle()
        # Par 4 (#1) relative Front/Mid/Back math from synthetic poly [-14..+14] (depth=28y) and target f=-1.5 -> +12 or +13y on
        fmb_p4 = yb_cli.compute_green_fmb(geo["holes"]["1"], strat["holes"]["1"])
        self.assertEqual(fmb_p4["depth_y"], 28)
        self.assertEqual(fmb_p4["front"], "-14y")
        self.assertEqual(fmb_p4["mid"], "0")
        self.assertEqual(fmb_p4["back"], "+14y")
        self.assertEqual(fmb_p4["target_on_y"], 12)  # round(-1.5 - (-14.0)) = round(12.5) = 12
        self.assertIn("+12y ON", fmb_p4["note"])

        # Par 3 (#6, card=175y, poly [-14..+14]) absolute Front/Mid/Back yardages
        fmb_p3 = yb_cli.compute_green_fmb(geo["holes"]["6"], strat["holes"]["6"])
        self.assertEqual(fmb_p3["front"], "161y")
        self.assertEqual(fmb_p3["mid"], "175y")
        self.assertEqual(fmb_p3["back"], "189y")
        self.assertEqual(fmb_p3["depth_y"], 28)

        # Custom multi-tee override on Par 3 (#15)
        strat["holes"]["15"]["green_fmb"] = {
            "front": "W110/B130",
            "mid": "W126/B146",
            "back": "W143/B163",
            "note": "34y DEEP · SAFE +16y ON",
        }
        fmb_custom = yb_cli.compute_green_fmb(geo["holes"]["15"], strat["holes"]["15"])
        self.assertEqual(fmb_custom["front"], "W110/B130")
        self.assertEqual(fmb_custom["back"], "W143/B163")

        # Valid hazard_numbers on #1 (Par 4) & #6 (Par 3)
        strat["holes"]["1"]["hazard_numbers"] = [
            ["carry", "L Bunker", "192y"],
            ["runout", "R Sand", "248y"],
            ["width", "FW @250y", "34y"],
        ]
        strat["holes"]["6"]["hazard_numbers"] = [
            ["cover", "Front Lip", "163y"],
            ["runout", "Back Cliff", "191y"],
        ]
        self.assertEqual(yb_cli.validate_strategy_config(strat), [])

        # Invalid hazard_numbers kind, malformed length, and banned shorthand MUST fail validation!
        bad_strat = json.loads(json.dumps(strat))
        bad_strat["holes"]["2"]["hazard_numbers"] = [["bogus", "Pond", "180y"]]
        bad_strat["holes"]["3"]["hazard_numbers"] = [["carry", "OnlyTwo"]]
        bad_strat["holes"]["4"]["hazard_numbers"] = [["carry", "Open PS", "210y"]]
        errs = yb_cli.validate_strategy_config(bad_strat)
        self.assertTrue(any("Hole #2" in e and "hazard_numbers" in e for e in errs), errs)
        self.assertTrue(any("Hole #3" in e and "hazard_numbers" in e for e in errs), errs)
        self.assertTrue(any("Hole #4" in e and "Open PS" in e for e in errs), errs)

        # Render full HTML and verify Tour Carry/Run-Out Cover Bar + Front/Mid/Back Strip + 1/3 Green Lines!
        html_doc = yb_cli.render_yardage_book_html(geo, lidar, strat)
        self.assertEqual(html_doc.count('<div class="phone-page'), 19)
        self.assertEqual(html_doc.count('class="green-fmb-bar"'), 18)
        self.assertEqual(html_doc.count('class="green-third-line"'), 36)  # 2 third-dividers per green x 18 holes
        self.assertIn('class="tour-cover-bar"', html_doc)
        self.assertIn("CARRY", html_doc)
        self.assertIn("L Bunker", html_doc)
        self.assertIn("192y", html_doc)
        self.assertIn("RUNOUT", html_doc)
        self.assertIn("R Sand", html_doc)
        self.assertIn("248y", html_doc)
        self.assertIn("W110/B130", html_doc)
        self.assertIn("161y", html_doc)
        self.assertIn("189y", html_doc)

    def test_marching_squares_contours_ray_carries_and_translucent_callouts(self) -> None:
        # 1. Exact Marching Squares test on a linear ramp (z = 2.0 * y ft over y in [-5..+5])
        xs = [-4.0 + i * 1.0 for i in range(9)]
        ys = [-5.0 + j * 1.0 for j in range(11)]
        grid_ramp = [[2.0 * y for _ in xs] for y in ys]
        contours = geo_cli.extract_elevation_contours(grid_ramp, xs, ys, interval=2.0, ref_val=0.0, major_mult=2)
        levels = sorted({round(c["level"], 1) for c in contours})
        # Levels between -10 and +10 at 2ft step (excluding exact boundary extrema if tangent): -8, -6, -4, -2, 0, +2, +4, +6, +8
        for expected_lvl in (-8.0, -4.0, 0.0, 4.0, 8.0):
            self.assertIn(expected_lvl, levels)
        for c in contours:
            expected_y = c["level"] / 2.0
            self.assertGreaterEqual(len(c["pts"]), 2)
            for px, py in c["pts"]:
                self.assertAlmostEqual(py, expected_y, delta=0.05)
            self.assertEqual(c["major"], (int(round(c["level"])) % 4 == 0))

        # 2. Exact Ray-vs-Polygon outcrop carry math (mirrors Westfields #3 lake geometry!)
        # L-shaped lake: main body x in [-20..0], y in [50..160] + right outcrop x in [0..+12], y in [80..120]
        lake = [
            (-20.0, 50.0), (0.0, 50.0), (0.0, 80.0), (12.0, 80.0),
            (12.0, 120.0), (0.0, 120.0), (0.0, 160.0), (-20.0, 160.0),
        ]
        # Ray 1: x=+6 straight north -> crosses ONLY the right outcrop (entry 80y, exit 120y)
        hits_outcrop = geo_cli.ray_polygon_intersections((6.0, 0.0), (6.0, 180.0), lake)
        self.assertEqual(len(hits_outcrop), 2)
        self.assertAlmostEqual(hits_outcrop[0][0], 80.0, delta=0.1)
        self.assertAlmostEqual(hits_outcrop[1][0], 120.0, delta=0.1)
        # Ray 2: x=-6 straight north -> crosses FULL length of lake (entry 50y, exit 160y)
        hits_full = geo_cli.ray_polygon_intersections((-6.0, 0.0), (-6.0, 180.0), lake)
        self.assertEqual(len(hits_full), 2)
        self.assertAlmostEqual(hits_full[0][0], 50.0, delta=0.1)
        self.assertAlmostEqual(hits_full[1][0], 160.0, delta=0.1)
        # Ray 3: x=+18 straight north -> completely misses lake right!
        self.assertEqual(geo_cli.ray_polygon_intersections((18.0, 0.0), (18.0, 180.0), lake), [])

        # 3. analyze_green_lidar emits real surround_contours on a built-up plateau green!
        poly = [[-12.0, -12.0], [12.0, -12.0], [12.0, 12.0], [-12.0, 12.0]]
        # Flat green top, then steep -12ft cliff behind green (north_m > 12m)
        def built_up(e_m: float, n_m: float) -> float:
            return 100.0 if n_m <= 12.0 else 100.0 - 0.35 * (n_m - 12.0)

        grid_bu = _make_synthetic_plane_grid(76, 38.0, built_up)
        res_bu = geo_cli.analyze_green_lidar(poly, 0.0, grid_bu, 38.0, apply_smoothing=False)
        self.assertIn("surround_contours", res_bu)
        sc_levels = sorted({round(c["level"], 1) for c in res_bu["surround_contours"]})
        self.assertIn(-4.0, sc_levels)
        self.assertIn(-8.0, sc_levels)

        # 4. Renderer renders translucent text boxes, carry_callouts, green contours & main topo contours!
        geo, lidar, strat = _make_synthetic_18_hole_bundle()
        lidar["holes"]["6"] = res_bu  # Par 3 hole #6 gets built-up green surround contours
        strat["holes"]["6"]["carry_callouts"] = [
            {"pt_xy": [42.0, 48.0], "from_xy": [50.0, 88.0], "label": "OUTCROP W100/B149", "side": "L", "kind": "carry"},
            {"pt_xy": [38.0, 22.0], "from_xy": [50.0, 88.0], "label": "BACK-L W148/B181", "side": "L", "kind": "runout"},
        ]
        strat["holes"]["6"]["tee_badge_side"] = "R"
        strat["holes"]["6"]["topo_contours"] = [
            {"level": -5.0, "major": False, "pts": [[20.0, 10.0], [50.0, 11.0], [80.0, 10.0]]},
            {"level": -10.0, "major": True, "pts": [[20.0, 6.0], [50.0, 7.0], [80.0, 6.0]]},
        ]
        self.assertEqual(yb_cli.validate_strategy_config(strat), [])

        # Banned shorthand & invalid kind in carry_callouts must be rejected
        bad = json.loads(json.dumps(strat))
        bad["holes"]["6"]["carry_callouts"] = [
            {"pt_xy": [42.0, 48.0], "label": "Open PS 140y", "side": "L", "kind": "carry"},
            {"pt_xy": [42.0, 48.0], "label": "Bad kind", "side": "Z", "kind": "bogus"},
        ]
        errs = yb_cli.validate_strategy_config(bad)
        self.assertTrue(any("Open PS" in e for e in errs), errs)
        self.assertTrue(any("carry_callouts" in e and "side" in e for e in errs), errs)
        self.assertTrue(any("carry_callouts" in e and "kind" in e for e in errs), errs)

        html_doc = yb_cli.render_yardage_book_html(geo, lidar, strat)
        self.assertIn('class="green-contour', html_doc)
        self.assertIn('class="topo-contour', html_doc)
        self.assertIn('class="carry-callout', html_doc)
        self.assertIn("OUTCROP W100/B149", html_doc)
        self.assertIn("BACK-L W148/B181", html_doc)
        # Verify frosted translucency on map text boxes (never solid opaque blocks over imagery)
        self.assertIn('fill-opacity="0.7', html_doc)

    def test_contour_downhill_arrows_and_fmb_safe_green_targets(self) -> None:
        # 1. Downhill arrows on linear ramp z = 2.0 * y (increases with +y -> downhill MUST be (0, -1)!)
        xs = [-10.0 + i * 2.0 for i in range(11)]
        ys = [-10.0 + j * 2.0 for j in range(11)]
        grid_ramp = [[2.0 * y for _ in xs] for y in ys]
        contours = geo_cli.extract_elevation_contours(
            grid_ramp, xs, ys, interval=4.0, ref_val=0.0, major_mult=1, add_arrows=True, min_arrow_arc=6.0
        )
        all_arrows = [arr for c in contours for arr in c.get("arrows", [])]
        self.assertGreater(len(all_arrows), 0, "Expected downhill arrows on major contours")
        for _ax, _ay, ux, uy in all_arrows:
            self.assertAlmostEqual(ux, 0.0, delta=0.05)
            self.assertLess(uy, -0.95, f"Expected downhill arrow pointing toward -y, got ({ux}, {uy})")

        # 2. analyze_green_lidar emits F/M/B safe targets & caps red back-cliff greens!
        poly = [[-14.0, -15.0], [14.0, -15.0], [14.0, 15.0], [-14.0, 15.0]]

        def left_and_back_cliff(e_m: float, n_m: float) -> float:
            # Flat plateau for east >= -1m and north <= 4m; steep 14% cliff left (e<-1) AND back (n>4m)!
            z = 100.0
            if e_m < -1.0:
                z += 0.14 * (e_m + 1.0)
            if n_m > 4.0:
                z -= 0.14 * (n_m - 4.0)
            return z

        grid_cl = _make_synthetic_plane_grid(76, 38.0, left_and_back_cliff)
        res_cl = geo_cli.analyze_green_lidar(poly, 0.0, grid_cl, 38.0, apply_smoothing=False)
        self.assertIn("fmb_targets", res_cl)
        fmb_t = res_cl["fmb_targets"]
        self.assertEqual(sorted(fmb_t.keys()), ["B", "F", "M"])
        # All 3 targets must avoid the left cliff (r > 1.0)
        for k in ("F", "M", "B"):
            self.assertGreater(fmb_t[k]["rf"][0], 1.0, f"Target {k} should avoid left cliff: {fmb_t[k]}")
        # Front target sits in front half (f < -2), Back target MUST be capped short of steep back cliff!
        self.assertLess(fmb_t["F"]["rf"][1], -2.0)
        self.assertTrue(fmb_t["B"]["capped"], f"Expected Back target capped on >10% back cliff: {fmb_t['B']}")
        self.assertLess(fmb_t["B"]["rf"][1], 7.0)

        # Surround contours around the cliff MUST carry downhill arrows!
        sc_arrows = [a for c in res_cl["surround_contours"] for a in c.get("arrows", [])]
        self.assertGreater(len(sc_arrows), 0, "Expected downhill arrows on surround contours")

        # 3. Renderer emits F/M/B green dots, per-cell safe target labels, and contour downhill arrows!
        geo, lidar, strat = _make_synthetic_18_hole_bundle()
        lidar["holes"]["6"] = res_cl
        strat["holes"]["6"]["topo_contours"] = [
            {
                "level": -10.0,
                "major": True,
                "pts": [[20.0, 10.0], [50.0, 10.0], [80.0, 10.0]],
                "arrows": [[50.0, 10.0, 0.0, -1.0]],
            }
        ]
        html_doc = yb_cli.render_yardage_book_html(geo, lidar, strat)
        self.assertIn('class="green-contour-arrow"', html_doc)
        self.assertIn('class="topo-contour-arrow"', html_doc)
        self.assertIn('class="fmb-dot-F"', html_doc)
        self.assertIn('class="fmb-dot-M"', html_doc)
        self.assertIn('class="fmb-dot-B"', html_doc)
        self.assertIn('class="fmb-tgt fmb-tgt-f"', html_doc)
        self.assertIn('class="fmb-tgt fmb-tgt-m"', html_doc)
        self.assertIn('class="fmb-tgt fmb-tgt-b"', html_doc)

        # 4. Verify NO approach dashed line on Par 4/5 AND NO shot target/aim line/oval on Par 3 main maps!
        p4_main, _ = yb_cli.build_hole_svgs(1, geo["holes"]["1"], lidar["holes"]["1"], strat["holes"]["1"], strat["club_dispersion_50"])
        self.assertIn('stroke="#9333EA"', p4_main)        # Par 4 tee shot aim line KEPT
        self.assertIn('stroke="#0284C7"', p4_main)        # Par 4 tee shot flight curve KEPT
        self.assertNotIn("marker-end=\"url(#arrGreen_1)\"", p4_main)  # Par 4 approach dashed line REMOVED

        p3_main, p3_green = yb_cli.build_hole_svgs(6, geo["holes"]["6"], lidar["holes"]["6"], strat["holes"]["6"], strat["club_dispersion_50"])
        self.assertNotIn('stroke="#9333EA"', p3_main)     # Par 3 aim line & target dot REMOVED
        self.assertNotIn("<ellipse ", p3_main)            # Par 3 dispersion oval on main map REMOVED
        self.assertIn('class="fmb-dot-F"', p3_green)      # F/M/B safe targets KEPT on Green Zoom!
        self.assertIn('class="fmb-dot-M"', p3_green)
        self.assertIn('class="fmb-dot-B"', p3_green)

    def test_polyline_ob_no_red_x_and_highres_with_esri_fallback(self) -> None:
        geo, lidar, strat = _make_synthetic_18_hole_bundle()
        # 1. Remove dead_xy on #2 (must now be optional) and use angled polyline OB on #5!
        del strat["holes"]["2"]["dead_xy"]
        strat["holes"]["5"]["ob"] = [
            "L",
            [[28.0, 84.0], [34.0, 52.0], [39.0, 14.0]],
            "OB LEFT (FENCE)",
        ]
        self.assertEqual(yb_cli.validate_strategy_config(strat), [])

        # Banned shorthand inside polyline OB label must still be rejected
        bad = json.loads(json.dumps(strat))
        bad["holes"]["5"]["ob"] = ["L", [[28.0, 84.0], [39.0, 14.0]], "OB Open PS"]
        errs = yb_cli.validate_strategy_config(bad)
        self.assertTrue(any("Open PS" in e for e in errs), errs)

        # 2. Verify NO red circle X (&times;) on ANY main hole map (Par 3, Par 4, Par 5)
        p4_svg, _ = yb_cli.build_hole_svgs(5, geo["holes"]["5"], lidar["holes"]["5"], strat["holes"]["5"], strat["club_dispersion_50"])
        self.assertNotIn("&times;", p4_svg)
        self.assertIn('class="ob-line"', p4_svg)
        self.assertIn("<polyline", p4_svg)
        self.assertIn("OB LEFT (FENCE)", p4_svg)

        p3_svg, _ = yb_cli.build_hole_svgs(6, geo["holes"]["6"], lidar["holes"]["6"], strat["holes"]["6"], strat["club_dispersion_50"])
        self.assertNotIn("&times;", p3_svg)

        # 3. High-res county plate renders single image when present AND falls back cleanly to tiles when missing!
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            hr_dir = root / "highres"
            tiles_dir = root / "tiles"
            hr_dir.mkdir()
            (tiles_dir / "18").mkdir(parents=True)
            (tiles_dir / "19").mkdir(parents=True)
            # Only create high-res plate for Hole #1 (Hole #2 missing -> MUST gracefully fall back to Esri tiles!)
            h1_jpg = hr_dir / "hole_01_bg.jpg"
            g1_jpg = hr_dir / "green_01_bg.jpg"
            h1_jpg.write_bytes(b"\xff\xd8\xff\xe0MOCKJPEG")
            g1_jpg.write_bytes(b"\xff\xd8\xff\xe0MOCKJPEG")
            tlat, tlon = geo["holes"]["1"]["tee_latlon"]
            glat, glon = geo["holes"]["1"]["gc_latlon"]
            cx, cy = geo_cli.latlon_to_3857(0.5 * (tlat + glat), 0.5 * (tlon + glon))
            gx, gy = geo_cli.latlon_to_3857(glat, glon)
            manifest = {
                "source": "Synthetic 3-Inch County Ortho",
                "holes": {
                    "1": {
                        "hole_img": "hole_01_bg.jpg",
                        "hole_bbox_3857": [cx - 280.0, cy - 280.0, cx + 280.0, cy + 280.0],
                        "green_img": "green_01_bg.jpg",
                        "green_bbox_3857": [gx - 42.0, gy - 42.0, gx + 42.0, gy + 42.0],
                    }
                },
            }
            (hr_dir / "manifest.json").write_text(json.dumps(manifest))

            # Create Esri fallback tile for Hole #2 so fallback renders cleanly
            h2 = geo["holes"]["2"]
            m2x, m2y = geo_cli.latlon_to_merc_px(
                0.5 * (h2["tee_latlon"][0] + h2["gc_latlon"][0]),
                0.5 * (h2["tee_latlon"][1] + h2["gc_latlon"][1]),
                18,
            )
            (tiles_dir / "18" / f"{int(m2x // 256)}_{int(m2y // 256)}.jpg").write_bytes(b"\xff\xd8MOCK")

            h1_main, h1_grn = yb_cli.build_hole_svgs(
                1, geo["holes"]["1"], lidar["holes"]["1"], strat["holes"]["1"], strat["club_dispersion_50"],
                tiles_dir=tiles_dir, highres_dir=hr_dir,
            )
            self.assertIn("hole_01_bg.jpg", h1_main)
            self.assertIn("green_01_bg.jpg", h1_grn)
            # Real aerial maps MUST automatically outline the putting green boundary!
            self.assertIn('class="main-green-outline"', h1_main)
            self.assertIn('class="main-green-outline-halo"', h1_main)
            # Skia-safe relative coords check on high-res plates
            for xs, ys in re.findall(r'<image[^>]*\sx="([^"]+)"\s+y="([^"]+)"', h1_main + h1_grn):
                self.assertLess(abs(float(xs)), 2000.0)
                self.assertLess(abs(float(ys)), 2000.0)

            h2_main, _ = yb_cli.build_hole_svgs(
                2, geo["holes"]["2"], lidar["holes"]["2"], strat["holes"]["2"], strat["club_dispersion_50"],
                tiles_dir=tiles_dir, highres_dir=hr_dir,
            )
            self.assertNotIn("hole_02_bg.jpg", h2_main)
            self.assertIn(str(tiles_dir / "18"), h2_main)
            self.assertIn('class="main-green-outline"', h2_main)

            # Diagram-based holes support optional explicit green_outline_poly, fairway_outline_polys,
            # waste hatch, and compound evenodd rough rings!
            d_dir = root / "diagrams"
            d_dir.mkdir()
            (d_dir / "hole_01_aerial.png").write_bytes(_make_minimal_png(210, 500))
            spec_with_go = dict(strat["holes"]["1"])
            spec_with_go["green_outline_poly"] = [[46.0, 12.0], [54.0, 12.0], [54.0, 18.0], [46.0, 18.0]]
            spec_with_go["fairway_outline_polys"] = [[[40.0, 25.0], [60.0, 25.0], [58.0, 70.0], [42.0, 70.0]]]
            spec_with_go["zones"] = [
                [
                    "rough",
                    {
                        "outer": [[30.0, 20.0], [70.0, 20.0], [68.0, 78.0], [32.0, 78.0]],
                        "holes": [[[40.0, 25.0], [60.0, 25.0], [58.0, 70.0], [42.0, 70.0]]],
                    },
                    "",
                    None,
                    "C",
                ],
                ["waste", [[42.0, 70.0], [62.0, 70.0], [62.0, 82.0], [42.0, 82.0]], "WASTE CARRY", [60.0, 76.0], "R"],
            ]
            d1_main, _ = yb_cli.build_hole_svgs(
                1, geo["holes"]["1"], lidar["holes"]["1"], spec_with_go, strat["club_dispersion_50"],
                diagrams_dir=d_dir,
            )
            self.assertIn('class="main-green-outline"', d1_main)
            self.assertIn('class="main-fairway-outline"', d1_main)
            self.assertIn('fill-rule="evenodd"', d1_main)
            self.assertIn("url(#wasteHatch_1)", d1_main)
            self.assertIn("WASTE CARRY", d1_main)


class TestCLIEndToEndAndSkillHygiene(unittest.TestCase):
    """End-to-end CLI subcommand tests and public-repo hygiene checks."""

    def test_cli_subcommands_end_to_end(self) -> None:
        geo, _, strat = _make_synthetic_18_hole_bundle()
        grid = _make_synthetic_plane_grid(76, 38.0, lambda e, n: 100.0 + 0.03 * e)
        raw_lidar = {
            "source": "Synthetic 1m LiDAR",
            "holes": {
                str(hn): {
                    "gc_latlon": geo["holes"][str(hn)]["gc_latlon"],
                    "half_m_ground": 38.0,
                    "size": 76,
                    "grid_m": grid,
                }
                for hn in range(1, 19)
            },
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            geo_p = root / "course_geo.json"
            lidar_p = root / "green_lidar.json"
            analysis_p = root / "green_analysis.json"
            strat_p = root / "strategy.json"
            out_html = root / "book.html"
            tiles_dir = root / "tiles"
            diagrams_dir = root / "diagrams"
            audits_dir = root / "audits"
            diagrams_dir.mkdir()
            tiles_dir.mkdir()
            for hn in range(1, 19):
                (diagrams_dir / f"hole_{hn:02d}_aerial.png").write_bytes(_make_minimal_png(280, 600))

            geo_p.write_text(json.dumps(geo))
            lidar_p.write_text(json.dumps(raw_lidar))
            strat_p.write_text(json.dumps(strat))

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc1 = geo_cli.main(["analyze-lidar", "--course-geo", str(geo_p), "--lidar", str(lidar_p), "--out", str(analysis_p)])
                rc2 = geo_cli.main([
                    "build-audits",
                    "--course-geo", str(geo_p),
                    "--tiles-dir", str(tiles_dir),
                    "--out-dir", str(audits_dir),
                    "--diagrams-dir", str(diagrams_dir),
                    "--strategy", str(strat_p),
                ])
                rc3 = yb_cli.main([
                    "--course-geo", str(geo_p),
                    "--lidar-analysis", str(analysis_p),
                    "--strategy", str(strat_p),
                    "--tiles-dir", str(tiles_dir),
                    "--diagrams-dir", str(diagrams_dir),
                    "--out-html", str(out_html),
                ])
            self.assertEqual((rc1, rc2, rc3), (0, 0, 0))
            self.assertEqual(len(json.loads(analysis_p.read_text())["holes"]), 18)
            self.assertTrue((audits_dir / "ob_satellite_audit.html").exists())
            gr_audit = (audits_dir / "green_zoom_diagram_audit.html").read_text()
            self.assertIn("#1 dot=(50.0,16.0)", gr_audit)
            self.assertEqual(out_html.read_text().count('<div class="phone-page'), 19)

    def test_skill_structure_and_public_repo_hygiene(self) -> None:
        skill_dir = REPO_ROOT / ".agents" / "skills" / "yardage-book-builder"
        skill_md = skill_dir / "SKILL.md"
        schema_md = skill_dir / "references" / "strategy_schema.md"
        self.assertTrue(skill_md.exists(), "Missing yardage-book-builder SKILL.md")
        self.assertTrue(schema_md.exists(), "Missing strategy_schema.md reference")

        txt = skill_md.read_text()
        self.assertTrue(txt.startswith("---\nname: yardage-book-builder\n"))
        self.assertIn("references/strategy_schema.md", txt)
        self.assertIn("tools/fetch_course_geo_lidar.py", txt)
        self.assertIn("tools/render_yardage_book.py", txt)

        # Public-repo hygiene check across all newly packaged yardage-book deliverables
        files_to_scan = [
            TOOLS_DIR / "fetch_course_geo_lidar.py",
            TOOLS_DIR / "render_yardage_book.py",
            skill_md,
            schema_md,
        ]
        # Build regexes dynamically so this public test file itself contains zero sensitive literals
        forbidden_patterns = [
            ("local user path", re.compile("/" + "Users/|/" + "home/|C:\\\\" + "Users\\\\", re.I)),
            ("personal email", re.compile(r"[a-z0-9._%+-]+@" + r"(?:gmail|yahoo|icloud|outlook|hotmail)\.com", re.I)),
            ("trackman activity id", re.compile(r"\bM_GY\d{4,}\b", re.I)),
            ("service_role key", re.compile(r"\b(?:SUPABASE_SERVICE_ROLE_KEY|service_role)\b", re.I)),
            ("hardcoded token", re.compile(r"\b(?:AIza" + r"Sy|sb_" + r"secret_|gh" + r"o_|sb" + r"p_)[A-Za-z0-9_-]+")),
        ]
        for fp in files_to_scan:
            content = fp.read_text(encoding="utf-8")
            for label, pattern in forbidden_patterns:
                self.assertIsNone(
                    pattern.search(content),
                    f"Forbidden {label} found in {fp.relative_to(REPO_ROOT)}",
                )


if __name__ == "__main__":
    unittest.main()
