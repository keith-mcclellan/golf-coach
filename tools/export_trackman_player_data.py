#!/usr/bin/env python3
"""
TrackMan Player Data Exporter (Strictly Read-Only, Zero Dependencies)
=====================================================================
Pulls a player's own TrackMan golf telemetry via TrackMan's GraphQL API
and saves a clean, PII-free JSON file for golf coaching & team strategy.

What it exports (golf data ONLY — NO email, full name, address, or tokens):
  1. Profile handle, dexterity, and TrackMan Handicap history
  2. Club Bag & Find-My-Distance club gapping / dispersion circles
  3. Recent Virtual Golf rounds (default: last 25 completed rounds) with
     full hole-by-hole stats, putting/gimme settings, and shot-by-shot
     club/lie/distance/launch telemetry (plus shared team round metadata)
  4. Recent Practice / Bay / Range sessions (default: last 60 days, up to 30)
     with club delivery and ball-flight shots
  5. Pre-computed per-club & approach yardage-band summaries (imperial units)

Requirements:
  - Python 3.9+ (uses ONLY Python standard library — no pip install needed!)
  - Your own active login to https://portal.trackmangolf.com

How to get your temporary TrackMan Bearer token (30 seconds):
  1. Log in to https://portal.trackmangolf.com in Chrome, Edge, or Safari.
  2. Open Developer Tools:
       - Mac Chrome/Edge: Cmd + Option + I
       - Windows Chrome/Edge: F12 (or Ctrl + Shift + I)
  3. Click the "Network" tab, filter by typing: graphql
  4. Click any page link (e.g., "Activities"), then click any "graphql" entry.
  5. Under "Headers" -> "Request Headers", copy the value of "authorization"
     (starts with "Bearer eyJ...").
  6. Run this script and paste when prompted (input is hidden & never saved!):
       python3 export_trackman_player_data.py
"""

from __future__ import annotations

import argparse
import datetime as dt
import getpass
import json
import math
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from typing import Any

GRAPHQL_URL = "https://api.trackmangolf.com/graphql"
KEYCHAIN_SERVICE = "golf-coach-trackman-token"
KEYCHAIN_ACCOUNT = "default"

# TrackMan GraphQL returns pure SI units (m/s and meters)
MPS_TO_MPH = 2.2369362920544
M_TO_YD = 1.0936132983377
M_TO_FT = 3.2808398950131
M_TO_IN = 39.370078740157
M_TO_MM = 1000.0

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)

# Canonical measurement_json keys accepted by Supabase /functions/v1/batch-import
ALLOWED_BATCH_MEASUREMENT_KEYS = frozenset(
    {
        "carry_yds",
        "total_yds",
        "club_speed_mph",
        "ball_speed_mph",
        "smash_factor",
        "spin_rate_rpm",
        "launch_angle_deg",
        "land_angle_deg",
        "attack_angle_deg",
        "club_path_deg",
        "face_angle_deg",
        "face_to_path_deg",
        "carry_side_yds",
        "total_side_yds",
        "curve_yds",
        "max_height_ft",
        "impact_offset_mm",
        "impact_height_mm",
        "low_point_distance_in",
        "strokes_gained",
    }
)

MAX_BATCH_ROUNDS = 50
MAX_SHOTS_PER_ROUND = 200
MAX_BATCH_SESSIONS = 50
MAX_SHOTS_PER_SESSION = 250
MAX_BATCH_BYTES = 4_000_000  # Strict margin under 5 MB Edge Function cap

# Strictly positive physical fields where TrackMan occasionally writes -1.0 / 0 sentinels
POSITIVE_ONLY_FIELDS = {
    "clubSpeed",
    "ballSpeed",
    "smashFactor",
    "spinRate",
    "ballSpin",
    "carry",
    "carryActual",
    "total",
    "totalActual",
}

# =============================================================================
# Schema-Validated GraphQL Queries (Read-Only, Strictly Scoped to `me`)
# =============================================================================

Q_PROFILE_AND_HCP = """
query ProfileAndHcp {
  me {
    profile {
      playerName
      dexterity
      outdoorHandicap
      category
    }
    hcp {
      currentHcp
      currentRecord {
        hcpOld
        hcpNew
        adjustedGrossScore
        scoreDifferential
        createdAt
      }
      playerHistory(skip: 0, take: 30) {
        totalCount
        items {
          createdAt
          hcpOld
          hcpNew
          adjustedGrossScore
          scoreDifferential
          isInAvg
          adjustment
          scorecard {
            id
            course { displayName }
            grossScore
            toPar
          }
        }
      }
    }
  }
}
"""

Q_CLUB_GAPPING = """
query ClubGapping {
  me {
    equipment {
      clubs(includeRetired: false) {
        id
        displayName
        isRetired
        clubHead {
          clubHeadKind
          clubHeadType
        }
        findMyDistance {
          numberOfShots
          clubStats {
            carry
            total
            standardDeviationCarry
            standardDeviationTotal
          }
          dispersionCircle {
            centerX
            centerY
            minAxis
            maxAxis
            angle
          }
        }
      }
    }
  }
}
"""

Q_COURSE_ROUNDS_FULL = """
query CourseRoundsFull($skip: Int, $take: Int, $completed: Boolean) {
  me {
    scorecards(skip: $skip, take: $take, completed: $completed) {
      id
      kind
      isTeamScorecard
      isTournamentScore
      createdAt
      startedAt
      finishedAt
      course { displayName }
      facility { name }
      bay { name }
      teeName
      par
      totalDistance
      greenStimp
      greenFirmness
      fairwayFirmness
      windMode
      numberOfHolesPlayed
      numberOfHolesToPlay
      isCompleted
      isInHcp
      grossScore
      netScore
      toPar
      netToPar
      outScore
      inScore
      courseHcp
      gameSettings {
        gameBall
        gamePlay
        gameScore
        handicapped
        mulligans
        pins
        teamSize
        puttingSettings {
          puttingMode
          autoGimmie
          gimmieDistance
          twoPutt
          isAuto
          isManual
        }
      }
      teamMembers {
        name
        hcp
        courseHcp
        tee
      }
      stat {
        driveAverage
        driveMax
        driveTotal
        driveCount
        highestBallSpeed
        fairwayHitFairway
        fairwayHitLeft
        fairwayHitRight
        greenInRegulation
        numberOfPutts
        averagePuttsPerHoleDecimal
        scramblingCount
        eagles
        birdies
        pars
        bogeys
        doubleBogeys
        tripleBogeysOrWorse
      }
      holes {
        holeNumber
        par
        strokeIndex
        distance
        grossScore
        netScore
        putts
        greenInRegulation
        gimmeWasGiven
        hcpStrokes
        mulligans
        pinPosition {
          x
          y
          z
        }
        shots {
          shotNumber
          club
          total
          launchLie
          finalLie
          shotResult
          shotsToAdd
          launchTime
          finalTime
          launchPosition {
            x
            y
            z
          }
          finalPosition {
            x
            y
            z
          }
          measurement {
            clubSpeed
            attackAngle
            clubPath
            faceAngle
            faceToPath
            dynamicLoft
            dynamicLie
            spinLoft
            swingPlane
            swingDirection
            swingRadius
            lowPointDistance
            lowPointHeight
            lowPointSide
            impactOffset
            impactHeight
            ballSpeed
            smashFactor
            launchAngle
            launchDirection
            spinRate
            spinAxis
            curve
            curveActual
            maxHeight
            landingAngle
            hangTime
            carry
            carryActual
            total
            totalActual
            carrySide
            carrySideActual
            totalSide
            totalSideActual
            distanceFromPin
            distanceFromPinTotal
            targetDistance
            tempo
            backswingTime
            forwardswingTime
            entrySpeedDistance
            rollPercentage
            skidDistance
            effectiveStimp
            totalBreak
          }
        }
      }
    }
  }
}
"""

# Lighter fallback if shot-level query ever times out on a huge round
Q_COURSE_ROUNDS_LITE = """
query CourseRoundsLite($skip: Int, $take: Int, $completed: Boolean) {
  me {
    scorecards(skip: $skip, take: $take, completed: $completed) {
      id
      kind
      isTeamScorecard
      createdAt
      startedAt
      course { displayName }
      teeName
      par
      totalDistance
      greenStimp
      numberOfHolesPlayed
      isCompleted
      isInHcp
      grossScore
      netScore
      toPar
      outScore
      inScore
      courseHcp
      gameSettings {
        gameBall
        gamePlay
        gameScore
        puttingSettings { puttingMode autoGimmie gimmieDistance twoPutt }
      }
      stat {
        driveAverage
        driveMax
        fairwayHitFairway
        fairwayHitLeft
        fairwayHitRight
        greenInRegulation
        numberOfPutts
        scramblingCount
        eagles
        birdies
        pars
        bogeys
        doubleBogeys
        tripleBogeysOrWorse
      }
      holes {
        holeNumber
        par
        strokeIndex
        distance
        grossScore
        netScore
        putts
        greenInRegulation
        gimmeWasGiven
        hcpStrokes
      }
    }
  }
}
"""

Q_LIST_ACTIVITIES = """
query ListActivities($skip: Int, $take: Int, $timeFrom: DateTime) {
  me {
    activities(skip: $skip, take: $take, timeFrom: $timeFrom, includeHidden: false) {
      totalCount
      items {
        __typename
        id
        time
        kind
        isHidden
      }
    }
  }
}
"""

Q_GET_PRACTICE_SESSION = """
query GetPracticeSession($id: ID!) {
  node(id: $id) {
    __typename
    ... on PlayerActivity {
      id
      time
      kind
    }
    ... on ShotAnalysisSessionActivity {
      reportLink
      strokeCount
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath dynamicLoft dynamicLie
          spinLoft swingPlane swingDirection lowPointDistance impactOffset impactHeight
          ballSpeed smashFactor launchAngle launchDirection spinRate spinAxis
          curve maxHeight landingAngle hangTime carry total carrySide totalSide
          tempo backswingTime forwardswingTime reducedAccuracy
        }
      }
    }
    ... on VirtualRangeSessionActivity {
      strokeCount
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath dynamicLoft dynamicLie
          spinLoft swingPlane swingDirection lowPointDistance impactOffset impactHeight
          ballSpeed smashFactor launchAngle launchDirection spinRate spinAxis
          curve maxHeight landingAngle hangTime carry total carrySide totalSide
          tempo backswingTime forwardswingTime reducedAccuracy
        }
      }
    }
    ... on SimulatorSessionActivity {
      strokeCount
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath dynamicLoft dynamicLie
          spinLoft swingPlane swingDirection lowPointDistance impactOffset impactHeight
          ballSpeed smashFactor launchAngle launchDirection spinRate spinAxis
          curve maxHeight landingAngle hangTime carry total carrySide totalSide
          tempo backswingTime forwardswingTime reducedAccuracy
        }
      }
    }
    ... on MapMyBagSessionActivity {
      strokeCount
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath dynamicLoft dynamicLie
          spinLoft swingPlane swingDirection lowPointDistance impactOffset impactHeight
          ballSpeed smashFactor launchAngle launchDirection spinRate spinAxis
          curve maxHeight landingAngle hangTime carry total carrySide totalSide
          tempo backswingTime forwardswingTime reducedAccuracy
        }
      }
    }
    ... on SessionActivity {
      strokeCount
      strokes {
        time
        club
        measurement {
          clubSpeed attackAngle clubPath faceAngle faceToPath dynamicLoft dynamicLie
          spinLoft swingPlane swingDirection lowPointDistance impactOffset impactHeight
          ballSpeed smashFactor launchAngle launchDirection spinRate spinAxis
          curve maxHeight landingAngle hangTime carry total carrySide totalSide
          tempo backswingTime forwardswingTime reducedAccuracy
        }
      }
    }
    ... on RangePracticeActivity {
      numberOfStrokes
      clubs
      strokes {
        rangeTime: time
        club
        bayName
        measurement {
          ballSpeed carry total carrySide totalSide launchAngle launchDirection
          landingAngle maxHeight ballSpin spinAxis curve hangTime
          distanceFromPin targetDistance reducedAccuracy
        }
      }
    }
    ... on RangeFindMyDistanceActivity {
      numberOfStrokes
      clubs
      strokes {
        rangeTime: time
        club
        measurement {
          ballSpeed carry total carrySide totalSide launchAngle launchDirection
          landingAngle maxHeight ballSpin spinAxis curve hangTime
          distanceFromPin targetDistance reducedAccuracy
        }
      }
    }
  }
}
"""

PRACTICE_TYPENAMES = {
    "ShotAnalysisSessionActivity",
    "VirtualRangeSessionActivity",
    "SimulatorSessionActivity",
    "MapMyBagSessionActivity",
    "SessionActivity",
    "RangePracticeActivity",
    "RangeFindMyDistanceActivity",
}


# =============================================================================
# HTTP Client & Sanitization Helpers
# =============================================================================


class TrackManAuthError(RuntimeError):
    pass


class TrackManGraphQLError(RuntimeError):
    pass


def normalize_token(raw: str) -> str:
    tok = raw.strip().strip('"').strip("'")
    if tok.lower().startswith("authorization:"):
        tok = tok.split(":", 1)[1].strip()
    if tok.lower().startswith("bearer "):
        tok = tok[7:].strip()
    return tok


def read_trackman_token_from_store() -> str | None:
    """Read cached TrackMan Bearer token from macOS Keychain (or 0600 fallback file on Linux)."""
    if sys.platform == "darwin":
        try:
            proc = subprocess.run(
                [
                    "/usr/bin/security",
                    "find-generic-password",
                    "-w",
                    "-s",
                    KEYCHAIN_SERVICE,
                    "-a",
                    KEYCHAIN_ACCOUNT,
                ],
                capture_output=True,
                text=True,
                check=False,
                timeout=10,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_token(proc.stdout)
        except (OSError, subprocess.SubprocessError):
            return None
        return None

    tok_file = Path.home() / ".config" / "golf-coach" / "trackman_token.json"
    if not tok_file.is_file():
        return None
    try:
        parsed = json.loads(tok_file.read_text(encoding="utf-8"))
        tok = parsed.get("token") if isinstance(parsed, dict) else None
        return normalize_token(tok) if isinstance(tok, str) and tok.strip() else None
    except (OSError, json.JSONDecodeError):
        return None


def ensure_trackman_token_via_browser(
    force_login: bool = False,
    no_headless: bool = False,
    timeout_sec: int = 300,
) -> str:
    """Invoke local zero-dependency tools/trackman_auth.mjs to ensure a valid cached Bearer token."""
    helper_path = Path(__file__).resolve().parent / "trackman_auth.mjs"
    if not helper_path.is_file():
        raise TrackManAuthError(f"Missing browser auth helper: {helper_path}")
    cmd = ["node", str(helper_path), "login" if force_login else "ensure", "--timeout", str(int(timeout_sec))]
    if no_headless:
        cmd.append("--no-headless")
    proc = subprocess.run(cmd, capture_output=False, text=True, check=False)
    if proc.returncode != 0:
        raise TrackManAuthError(f"TrackMan browser login helper failed (exit {proc.returncode}).")
    token = read_trackman_token_from_store()
    if not token or len(token) < 20:
        raise TrackManAuthError("TrackMan browser login succeeded but no token was found in secure storage.")
    return token


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if fp is not None:
            fp.close()
        raise TrackManGraphQLError(f"Refused unexpected HTTP {code} redirect to protect Bearer token.")


_OPENER = urllib.request.build_opener(NoRedirectHandler())


def sanitize_text(val: Any, max_len: int = 120) -> str:
    s = re.sub(r"[\x00-\x1f\x7f\x1b\[[0-9;]*[A-Za-z]]", " ", str(val or ""))
    return " ".join(s.split())[:max_len]


def gql_post(
    query: str,
    token: str,
    variables: dict[str, Any] | None = None,
    endpoint: str = GRAPHQL_URL,
    timeout: int = 30,
    max_retries: int = 3,
    allow_custom_endpoint: bool = False,
) -> dict[str, Any]:
    if not allow_custom_endpoint and endpoint != GRAPHQL_URL:
        raise TrackManGraphQLError("Refusing to send TrackMan token to non-TrackMan endpoint.")
    payload = json.dumps({"query": query, "variables": variables or {}}).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
        "User-Agent": "TrackManPlayerExporter/1.1",
    }
    last_err: Exception | None = None
    for attempt in range(max_retries):
        req = urllib.request.Request(endpoint, data=payload, headers=headers, method="POST")
        try:
            with _OPENER.open(req, timeout=timeout) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise TrackManAuthError(
                    f"TrackMan rejected the token (HTTP {e.code}). "
                    "Please sign in to portal.trackmangolf.com and copy a fresh Authorization header."
                ) from e
            last_err = e
            if e.code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                time.sleep(1.5 * (2**attempt))
                continue
            raise TrackManGraphQLError(f"HTTP {e.code} from TrackMan GraphQL") from e
        except (urllib.error.URLError, TimeoutError) as e:
            last_err = e
            if attempt < max_retries - 1:
                time.sleep(1.5 * (2**attempt))
                continue
            raise TrackManGraphQLError(f"Network error: {type(e).__name__}") from e

        if body.get("errors") and not body.get("data"):
            msgs = "; ".join(sanitize_text(err.get("message", "GraphQL error"), 100) for err in body["errors"][:3])
            raise TrackManGraphQLError(f"GraphQL error: {msgs}")
        return body

    raise TrackManGraphQLError(f"Failed after retries: {type(last_err).__name__}")


def clean_num(val: Any, positive_only: bool = False) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    if positive_only and f <= 0.0:
        return None
    return f


def r1(val: float | None, digits: int = 1) -> float | None:
    return round(val, digits) if val is not None else None


def convert_measurement_to_imperial(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Convert TrackMan SI (m/s, meters) measurement dict to canonical imperial units."""
    if not raw:
        return {}
    out: dict[str, Any] = {}

    def get(k: str) -> float | None:
        return clean_num(raw.get(k), positive_only=(k in POSITIVE_ONLY_FIELDS))

    # Speeds (m/s -> mph)
    if (v := get("clubSpeed")) is not None:
        out["club_speed_mph"] = r1(v * MPS_TO_MPH, 1)
    if (v := get("ballSpeed")) is not None:
        out["ball_speed_mph"] = r1(v * MPS_TO_MPH, 1)
    if (v := get("smashFactor")) is not None:
        out["smash_factor"] = r1(v, 2)

    # Club delivery & launch angles (degrees)
    for src, dst in [
        ("attackAngle", "attack_angle_deg"),
        ("clubPath", "club_path_deg"),
        ("faceAngle", "face_angle_deg"),
        ("faceToPath", "face_to_path_deg"),
        ("dynamicLoft", "dynamic_loft_deg"),
        ("dynamicLie", "dynamic_lie_deg"),
        ("spinLoft", "spin_loft_deg"),
        ("swingPlane", "swing_plane_deg"),
        ("swingDirection", "swing_direction_deg"),
        ("launchAngle", "launch_angle_deg"),
        ("launchDirection", "launch_direction_deg"),
        ("spinAxis", "spin_axis_deg"),
        ("landingAngle", "landing_angle_deg"),
    ]:
        if (v := get(src)) is not None:
            out[dst] = r1(v, 2)

    # Spin (rpm)
    spin = get("spinRate") if get("spinRate") is not None else get("ballSpin")
    if spin is not None:
        out["spin_rate_rpm"] = round(spin)

    # Distances (meters -> yards)
    for src, dst in [
        ("carry", "carry_yds"),
        ("carryActual", "carry_actual_yds"),
        ("total", "total_yds"),
        ("totalActual", "total_actual_yds"),
        ("distanceFromPin", "distance_from_pin_yds"),
        ("distanceFromPinTotal", "distance_from_pin_total_yds"),
        ("targetDistance", "target_distance_yds"),
    ]:
        if (v := get(src)) is not None:
            out[dst] = r1(v * M_TO_YD, 1)

    # Lateral, curve, height (meters -> feet)
    for src, dst in [
        ("carrySide", "carry_side_ft"),
        ("carrySideActual", "carry_side_actual_ft"),
        ("totalSide", "total_side_ft"),
        ("totalSideActual", "total_side_actual_ft"),
        ("curve", "curve_ft"),
        ("maxHeight", "max_height_ft"),
    ]:
        if (v := get(src)) is not None:
            out[dst] = r1(v * M_TO_FT, 1)

    # Pin proximity in feet (handy for 8-ft gimme circle checks!)
    if (v := get("distanceFromPin")) is not None:
        out["distance_from_pin_ft"] = r1(v * M_TO_FT, 1)

    # Strike & low point (meters -> mm / inches)
    if (v := get("impactOffset")) is not None:
        out["impact_offset_mm"] = r1(v * M_TO_MM, 1)
    if (v := get("impactHeight")) is not None:
        out["impact_height_mm"] = r1(v * M_TO_MM, 1)
    if (v := get("lowPointDistance")) is not None:
        out["low_point_in"] = r1(v * M_TO_IN, 2)

    # Tempo / time / putting
    for src, dst in [
        ("hangTime", "hang_time_s"),
        ("tempo", "tempo"),
        ("backswingTime", "backswing_time_s"),
        ("forwardswingTime", "forwardswing_time_s"),
        ("rollPercentage", "roll_pct"),
        ("effectiveStimp", "effective_stimp"),
    ]:
        if (v := get(src)) is not None:
            out[dst] = r1(v, 2)

    if (v := get("entrySpeedDistance")) is not None:
        out["entry_speed_dist_ft"] = r1(v * M_TO_FT, 1)
    if raw.get("reducedAccuracy") is True:
        out["reduced_accuracy"] = True

    return out


def convert_stat_to_imperial(stat: dict[str, Any] | None) -> dict[str, Any]:
    if not stat:
        return {}
    out = dict(stat)
    for k in ("driveAverage", "driveMax", "driveTotal"):
        v = clean_num(stat.get(k), positive_only=True)
        if v is not None:
            out[f"{k}_yds"] = r1(v * M_TO_YD, 1)
    bs = clean_num(stat.get("highestBallSpeed"), positive_only=True)
    if bs is not None:
        out["highestBallSpeed_mph"] = r1(bs * MPS_TO_MPH, 1)
    return out


def _horiz_dist_m(pos_a: dict[str, Any] | None, pos_b: dict[str, Any] | None) -> float | None:
    """Horizontal (x, z) Euclidean distance in meters in TrackMan Unity coordinates (y is elevation)."""
    if not isinstance(pos_a, dict) or not isinstance(pos_b, dict):
        return None
    ax, az = clean_num(pos_a.get("x")), clean_num(pos_a.get("z"))
    bx, bz = clean_num(pos_b.get("x")), clean_num(pos_b.get("z"))
    if ax is None or az is None or bx is None or bz is None:
        return None
    return math.hypot(ax - bx, az - bz)


def normalize_scorecard(sc: dict[str, Any], include_location: bool = False) -> dict[str, Any]:
    td = clean_num(sc.get("totalDistance"), True)
    out = {
        "id": sc.get("id"),
        "kind": sc.get("kind"),
        "is_team_scorecard": sc.get("isTeamScorecard"),
        "is_tournament": sc.get("isTournamentScore"),
        "started_at": sc.get("startedAt") or sc.get("createdAt"),
        "date": (sc.get("startedAt") or sc.get("createdAt") or "")[:10] or None,
        "course": (sc.get("course") or {}).get("displayName"),
        "tee_name": sc.get("teeName"),
        "par": sc.get("par"),
        "total_distance_yds": r1(td * M_TO_YD, 0) if td is not None else None,
        "green_stimp": sc.get("greenStimp"),
        "green_firmness": sc.get("greenFirmness"),
        "fairway_firmness": sc.get("fairwayFirmness"),
        "wind_mode": sc.get("windMode"),
        "holes_played": sc.get("numberOfHolesPlayed"),
        "is_completed": sc.get("isCompleted"),
        "is_in_hcp": sc.get("isInHcp"),
        "gross_score": sc.get("grossScore"),
        "net_score": sc.get("netScore"),
        "to_par": sc.get("toPar"),
        "out_score": sc.get("outScore"),
        "in_score": sc.get("inScore"),
        "course_hcp": sc.get("courseHcp"),
        "game_settings": sc.get("gameSettings"),
        "team_size": len(sc.get("teamMembers") or []),
        "stat": convert_stat_to_imperial(sc.get("stat")),
        "holes": [],
    }
    if include_location:
        out["started_at"] = sc.get("startedAt") or sc.get("createdAt")
        out["finished_at"] = sc.get("finishedAt")
        out["facility"] = (sc.get("facility") or {}).get("name")
        out["bay"] = (sc.get("bay") or {}).get("name")
    for h in sc.get("holes") or []:
        dist_m = clean_num(h.get("distance"), True)
        h_out = {
            "hole": h.get("holeNumber"),
            "par": h.get("par"),
            "stroke_index": h.get("strokeIndex"),
            "distance_yds": round(dist_m * M_TO_YD) if dist_m is not None else None,
            "gross": h.get("grossScore"),
            "net": h.get("netScore"),
            "putts": h.get("putts"),
            "gir": h.get("greenInRegulation"),
            "gimme_given": h.get("gimmeWasGiven"),
            "hcp_strokes": h.get("hcpStrokes"),
            "mulligans": h.get("mulligans"),
            "shots": [],
        }
        pin_pos = h.get("pinPosition")
        for idx, sh in enumerate(h.get("shots") or []):
            tot_m = clean_num(sh.get("total"), True)
            shot_num = sh.get("shotNumber")
            shot_result = sh.get("shotResult")
            raw_add = sh.get("shotsToAdd") or 0
            if shot_result == "AutoPutt":
                penalty_strokes = 0
                auto_putts = raw_add
            elif shot_result == "Pickup":
                penalty_strokes = 0
                auto_putts = None
            else:
                penalty_strokes = raw_add if isinstance(raw_add, int) and raw_add > 0 else 0
                auto_putts = None

            launch_lie = sh.get("launchLie")
            if (shot_num == 1 or idx == 0) and launch_lie in (None, "Fairway", "None"):
                launch_lie = "Tee"

            metrics = convert_measurement_to_imperial(sh.get("measurement"))
            start_m = _horiz_dist_m(sh.get("launchPosition"), pin_pos)
            end_m = _horiz_dist_m(sh.get("finalPosition"), pin_pos)
            start_dist_yds = r1(start_m * M_TO_YD, 1) if start_m is not None else metrics.get("target_distance_yds")
            end_dist_yds = r1(end_m * M_TO_YD, 1) if end_m is not None else metrics.get("distance_from_pin_yds")
            end_dist_ft = r1(end_m * M_TO_FT, 1) if end_m is not None else metrics.get("distance_from_pin_ft")
            if end_dist_yds is not None and "distance_from_pin_yds" not in metrics:
                metrics["distance_from_pin_yds"] = end_dist_yds
            if end_dist_ft is not None and "distance_from_pin_ft" not in metrics:
                metrics["distance_from_pin_ft"] = end_dist_ft
            if start_dist_yds is not None and "target_distance_yds" not in metrics:
                metrics["target_distance_yds"] = start_dist_yds

            h_out["shots"].append(
                {
                    "shot_number": shot_num,
                    "club": sh.get("club"),
                    "launch_lie": launch_lie,
                    "final_lie": sh.get("finalLie"),
                    "shot_result": shot_result,
                    "penalty_strokes": penalty_strokes,
                    "auto_putts": auto_putts,
                    "gimme_given": (shot_result == "AutoPutt" and auto_putts == 1) or bool(h.get("gimmeWasGiven") and idx == len(h.get("shots") or []) - 1),
                    "start_dist_yds": start_dist_yds,
                    "end_dist_yds": end_dist_yds,
                    "end_dist_ft": end_dist_ft,
                    "total_yds": r1(tot_m * M_TO_YD, 1) if tot_m is not None else None,
                    "metrics": metrics,
                }
            )
        out["holes"].append(h_out)
    return out


def compute_summary(
    rounds: list[dict[str, Any]],
    practice_sessions: list[dict[str, Any]],
    club_gapping: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compute ready-to-use per-club carry/dispersion and approach yardage-band summaries."""
    club_shots: dict[str, list[dict[str, Any]]] = defaultdict(list)

    # Collect practice shots (excluding reducedAccuracy flags)
    for sess in practice_sessions:
        for st in sess.get("shots") or []:
            m = st.get("metrics") or {}
            if m.get("reduced_accuracy"):
                continue
            club = st.get("club") or "Unknown"
            club_shots[club].append(m)

    # Collect on-course shot-by-shot metrics + approach yardage-band proximity!
    band_buckets = [
        ("<50y", 0, 50),
        ("50-100y", 50, 100),
        ("100-150y", 100, 150),
        ("150-175y", 150, 175),
        ("175-200y", 175, 200),
        ("200-230y", 200, 230),
        ("230+y", 230, 999),
    ]
    approach_bands: dict[str, list[dict[str, Any]]] = {name: [] for name, _, _ in band_buckets}
    course_club_shots: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for rd in rounds:
        for h in rd.get("holes") or []:
            shots = h.get("shots") or []
            for idx, sh in enumerate(shots):
                club = sh.get("club") or "Unknown"
                m = sh.get("metrics") or {}
                if club != "Putter":
                    course_club_shots[club].append(m)
                # Infer distance-to-pin BEFORE this shot (skip invalid prior shots with penalties/OB):
                dist_before = m.get("target_distance_yds")
                if dist_before is None:
                    if idx == 0:
                        dist_before = h.get("distance_yds")
                    elif (shots[idx - 1].get("penalty_strokes") or 0) == 0:
                        dist_before = (shots[idx - 1].get("metrics") or {}).get("distance_from_pin_yds")
                dist_after_ft = m.get("distance_from_pin_ft")
                is_approach_or_short = (
                    club != "Putter"
                    and sh.get("launch_lie") != "Green"
                    and dist_before is not None
                    and (h.get("par") == 3 or idx >= 1 or dist_before < 250)
                )
                if is_approach_or_short and dist_after_ft is not None:
                    for bname, lo, hi in band_buckets:
                        if lo <= dist_before < hi:
                            approach_bands[bname].append(
                                {
                                    "dist_before_yds": dist_before,
                                    "dist_after_ft": dist_after_ft,
                                    "final_lie": sh.get("final_lie"),
                                    "inside_8ft": dist_after_ft <= 8.0 and sh.get("final_lie") == "Green",
                                    "hit_green": sh.get("final_lie") == "Green",
                                    "penalty": sh.get("penalty_strokes") or 0,
                                }
                            )
                            break

    def summarize_club_dict(src: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
        res: dict[str, Any] = {}
        for club, items in sorted(src.items()):
            carries = [x["carry_yds"] for x in items if x.get("carry_yds") is not None]
            totals = [x["total_yds"] for x in items if x.get("total_yds") is not None]
            sides = [x["total_side_ft"] for x in items if x.get("total_side_ft") is not None]
            cs = [x["club_speed_mph"] for x in items if x.get("club_speed_mph") is not None]
            faces = [x["face_angle_deg"] for x in items if x.get("face_angle_deg") is not None]
            paths = [x["club_path_deg"] for x in items if x.get("club_path_deg") is not None]
            aoas = [x["attack_angle_deg"] for x in items if x.get("attack_angle_deg") is not None]
            if not carries and not totals:
                continue
            res[club] = {
                "n": len(items),
                "carry_median_yds": r1(statistics.median(carries), 1) if carries else None,
                "carry_mean_yds": r1(statistics.mean(carries), 1) if carries else None,
                "total_median_yds": r1(statistics.median(totals), 1) if totals else None,
                "side_mean_ft": r1(statistics.mean(sides), 1) if sides else None,
                "side_sd_ft": r1(statistics.stdev(sides), 1) if len(sides) >= 2 else None,
                "club_speed_median_mph": r1(statistics.median(cs), 1) if cs else None,
                "aoa_median_deg": r1(statistics.median(aoas), 1) if aoas else None,
                "path_median_deg": r1(statistics.median(paths), 1) if paths else None,
                "face_median_deg": r1(statistics.median(faces), 1) if faces else None,
            }
        return res

    band_summary: dict[str, Any] = {}
    for bname, rows in approach_bands.items():
        if not rows:
            continue
        prox = [r["dist_after_ft"] for r in rows]
        band_summary[bname] = {
            "n": len(rows),
            "hit_green_pct": r1(100.0 * sum(1 for r in rows if r["hit_green"]) / len(rows), 1),
            "inside_8ft_gimme_pct": r1(100.0 * sum(1 for r in rows if r["inside_8ft"]) / len(rows), 1),
            "median_proximity_ft": r1(statistics.median(prox), 1),
            "mean_proximity_ft": r1(statistics.mean(prox), 1),
        }

    return {
        "practice_clubs": summarize_club_dict(club_shots),
        "on_course_clubs": summarize_club_dict(course_club_shots),
        "on_course_approach_bands": band_summary,
        "find_my_distance_clubs_count": len(club_gapping),
    }


def export_player_data(
    token: str,
    max_rounds: int = 25,
    practice_days: int = 60,
    max_practice_sessions: int = 30,
    endpoint: str = GRAPHQL_URL,
) -> dict[str, Any]:
    warnings: list[str] = []

    print("1/4 Fetching player handle & TrackMan handicap history...")
    prof_resp = gql_post(Q_PROFILE_AND_HCP, token, endpoint=endpoint)
    me_prof = (prof_resp.get("data") or {}).get("me") or {}
    profile = me_prof.get("profile") or {}
    hcp = me_prof.get("hcp") or {}
    handle = profile.get("playerName") or "player"
    print(f"    -> Handle: {handle} | Current TrackMan HCP: {hcp.get('currentHcp')}")

    print("2/4 Fetching club bag & Find-My-Distance gapping...")
    club_gapping: list[dict[str, Any]] = []
    try:
        cg_resp = gql_post(Q_CLUB_GAPPING, token, endpoint=endpoint)
        raw_clubs = (((cg_resp.get("data") or {}).get("me") or {}).get("equipment") or {}).get("clubs") or []
        for c in raw_clubs:
            fmd = c.get("findMyDistance") or {}
            cs = fmd.get("clubStats") or {}
            dc = fmd.get("dispersionCircle") or {}
            carry_m = clean_num(cs.get("carry"), True)
            total_m = clean_num(cs.get("total"), True)
            carry_sd_m = clean_num(cs.get("standardDeviationCarry"), True)
            total_sd_m = clean_num(cs.get("standardDeviationTotal"), True)
            club_gapping.append(
                {
                    "name": c.get("displayName"),
                    "club_type": (c.get("clubHead") or {}).get("clubHeadType"),
                    "number_of_shots": fmd.get("numberOfShots"),
                    "carry_yds": r1(carry_m * M_TO_YD, 1) if carry_m is not None else None,
                    "total_yds": r1(total_m * M_TO_YD, 1) if total_m is not None else None,
                    "carry_sd_yds": r1(carry_sd_m * M_TO_YD, 1) if carry_sd_m is not None else None,
                    "total_sd_yds": r1(total_sd_m * M_TO_YD, 1) if total_sd_m is not None else None,
                    "dispersion_circle_ft": {
                        "center_x_ft": r1(clean_num(dc.get("centerX")) * M_TO_FT, 1)
                        if clean_num(dc.get("centerX")) is not None
                        else None,
                        "center_y_yds": r1(clean_num(dc.get("centerY")) * M_TO_YD, 1)
                        if clean_num(dc.get("centerY")) is not None
                        else None,
                        "min_axis_ft": r1(clean_num(dc.get("minAxis")) * M_TO_FT, 1)
                        if clean_num(dc.get("minAxis")) is not None
                        else None,
                        "max_axis_ft": r1(clean_num(dc.get("maxAxis")) * M_TO_FT, 1)
                        if clean_num(dc.get("maxAxis")) is not None
                        else None,
                        "angle_deg": r1(clean_num(dc.get("angle")), 1),
                    }
                    if dc
                    else None,
                }
            )
        print(f"    -> Found {len(club_gapping)} active clubs.")
    except TrackManGraphQLError as e:
        warnings.append(f"club_gapping skipped: {e}")
        print(f"    -> Warning: {e}")

    print(f"3/4 Fetching up to {max_rounds} completed Virtual Golf rounds (shot-by-shot)...")
    rounds: list[dict[str, Any]] = []
    page_size = 5
    for skip in range(0, max_rounds, page_size):
        take = min(page_size, max_rounds - skip)
        try:
            rd_resp = gql_post(
                Q_COURSE_ROUNDS_FULL,
                token,
                variables={"skip": skip, "take": take, "completed": True},
                endpoint=endpoint,
                timeout=45,
            )
            batch = ((rd_resp.get("data") or {}).get("me") or {}).get("scorecards") or []
        except TrackManGraphQLError as e:
            warnings.append(f"scorecards full batch skip={skip} fell back to lite: {e}")
            rd_resp = gql_post(
                Q_COURSE_ROUNDS_LITE,
                token,
                variables={"skip": skip, "take": take, "completed": True},
                endpoint=endpoint,
                timeout=30,
            )
            batch = ((rd_resp.get("data") or {}).get("me") or {}).get("scorecards") or []
        if not batch:
            break
        for sc in batch:
            rounds.append(normalize_scorecard(sc))
        print(f"    -> Pulled {len(rounds)} rounds so far...")
        if len(batch) < take:
            break

    total_course_shots = sum(len(h["shots"]) for r in rounds for h in r["holes"])
    print(f"    -> Exported {len(rounds)} rounds ({total_course_shots} course shots).")

    print(f"4/4 Fetching practice sessions from last {practice_days} days (max {max_practice_sessions})...")
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=practice_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    practice_sessions: list[dict[str, Any]] = []
    try:
        act_items: list[dict[str, Any]] = []
        for a_skip in range(0, 240, 80):
            act_resp = gql_post(
                Q_LIST_ACTIVITIES,
                token,
                variables={"skip": a_skip, "take": 80, "timeFrom": since},
                endpoint=endpoint,
            )
            page_items = (((act_resp.get("data") or {}).get("me") or {}).get("activities") or {}).get("items") or []
            act_items.extend(page_items)
            if len(page_items) < 80:
                break
        practice_items = [a for a in act_items if a.get("__typename") in PRACTICE_TYPENAMES][:max_practice_sessions]
        for idx, item in enumerate(practice_items, 1):
            try:
                s_resp = gql_post(
                    Q_GET_PRACTICE_SESSION,
                    token,
                    variables={"id": item["id"]},
                    endpoint=endpoint,
                    timeout=30,
                )
                node = (s_resp.get("data") or {}).get("node") or {}
                shots_out = []
                for st in node.get("strokes") or []:
                    shots_out.append(
                        {
                            "time": st.get("time") or st.get("rangeTime"),
                            "club": st.get("club"),
                            "bay": st.get("bayName"),
                            "metrics": convert_measurement_to_imperial(st.get("measurement")),
                        }
                    )
                if shots_out:
                    report_uuid = _extract_uuid_from_report_link(node.get("reportLink"))
                    practice_sessions.append(
                        {
                            "id": node.get("id") or item["id"],
                            "report_uuid": report_uuid,
                            "type": node.get("__typename") or item.get("__typename"),
                            "kind": node.get("kind") or item.get("kind"),
                            "time": node.get("time") or item.get("time"),
                            "shot_count": len(shots_out),
                            "shots": shots_out,
                        }
                    )
            except TrackManGraphQLError as e:
                warnings.append(f"practice session {item.get('id')} skipped: {e}")
            if idx % 5 == 0 or idx == len(practice_items):
                print(f"    -> Processed {idx}/{len(practice_items)} practice sessions...")
    except TrackManGraphQLError as e:
        warnings.append(f"activities list skipped: {e}")
        print(f"    -> Warning: {e}")

    total_practice_shots = sum(s["shot_count"] for s in practice_sessions)
    print(f"    -> Exported {len(practice_sessions)} practice sessions ({total_practice_shots} shots).")

    summary = compute_summary(rounds, practice_sessions, club_gapping)
    return {
        "schema_version": "1.0",
        "exported_at_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "units": "imperial (mph, yards, feet, inches, mm, deg, rpm)",
        "profile": {
            "handle": handle,
            "dexterity": profile.get("dexterity"),
            "outdoor_handicap": profile.get("outdoorHandicap"),
            "current_trackman_hcp": hcp.get("currentHcp"),
            "hcp_history": ((hcp.get("playerHistory") or {}).get("items") or []),
        },
        "summary": summary,
        "club_gapping": club_gapping,
        "virtual_rounds": rounds,
        "practice_sessions": practice_sessions,
        "warnings": warnings,
    }


# =============================================================================
# Supabase Edge /functions/v1/batch-import Payload Builders & Push Client
# =============================================================================


def _extract_uuid_from_report_link(raw: Any) -> str | None:
    """Extract only a bare canonical UUID from a TrackMan report UUID or share link."""
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    if UUID_RE.fullmatch(trimmed):
        return trimmed.lower()
    try:
        parsed = urllib.parse.urlparse(trimmed)
        qs = urllib.parse.parse_qs(parsed.query)
        for key in ("r", "a"):
            if key in qs and qs[key]:
                cand = qs[key][0].strip()
                if UUID_RE.fullmatch(cand):
                    return cand.lower()
    except ValueError:
        return None
    return None


def _clean_non_negative_num(val: Any) -> float | None:
    num = clean_num(val, positive_only=False)
    if num is None or num < 0.0:
        return None
    return round(num, 2)


def sanitize_batch_measurement(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Map export measurement metrics to the strict /batch-import whitelist."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}

    for key in ALLOWED_BATCH_MEASUREMENT_KEYS:
        if key in raw:
            val = clean_num(raw.get(key))
            if val is not None:
                out[key] = round(val, 3) if key == "smash_factor" else round(val, 2)

    # Map imperial export field names/units into canonical /batch-import keys when absent
    if "land_angle_deg" not in out:
        la = clean_num(raw.get("landing_angle_deg"))
        if la is not None:
            out["land_angle_deg"] = round(la, 2)

    for src_ft, dst_yds in (
        ("carry_side_ft", "carry_side_yds"),
        ("total_side_ft", "total_side_yds"),
        ("curve_ft", "curve_yds"),
    ):
        if dst_yds not in out:
            ft_val = clean_num(raw.get(src_ft))
            if ft_val is not None:
                out[dst_yds] = round(ft_val / 3.0, 2)

    if "low_point_distance_in" not in out:
        lp = clean_num(raw.get("low_point_in"))
        if lp is not None:
            out["low_point_distance_in"] = round(lp, 2)

    return out


def _normalize_round_played_at(rd: dict[str, Any]) -> str | None:
    for key in ("played_at", "started_at"):
        val = rd.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    date_str = rd.get("date")
    if isinstance(date_str, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str.strip()):
        return f"{date_str.strip()}T12:00:00Z"
    return None


def build_batch_import_round_payloads(
    export_data: dict[str, Any],
    max_rounds_per_batch: int = 25,
    max_shots_per_round: int = MAX_SHOTS_PER_ROUND,
    max_batch_bytes: int = MAX_BATCH_BYTES,
) -> list[dict[str, Any]]:
    """Transform export_data['virtual_rounds'] into /batch-import `trackman_rounds` payloads."""
    raw_rounds = export_data.get("virtual_rounds") if isinstance(export_data, dict) else None
    if not isinstance(raw_rounds, list) or not raw_rounds:
        return []

    rounds_limit = min(max(1, int(max_rounds_per_batch)), MAX_BATCH_ROUNDS)
    shots_limit = min(max(1, int(max_shots_per_round)), MAX_SHOTS_PER_ROUND)
    byte_limit = min(max(1024, int(max_batch_bytes)), MAX_BATCH_BYTES)

    normalized_rounds: list[dict[str, Any]] = []
    for rd in raw_rounds:
        if not isinstance(rd, dict):
            continue
        course_name = sanitize_text(rd.get("course") or rd.get("course_name"), 120)
        if not course_name:
            continue

        raw_ext_id = rd.get("id") or rd.get("external_round_id")
        external_round_id = sanitize_text(raw_ext_id, 80) if raw_ext_id else None
        tee_name = sanitize_text(rd.get("tee_name"), 48)
        env_context = "outdoor_grass" if rd.get("env_context") == "outdoor_grass" else "indoor_mat"
        raw_gross = rd.get("gross_score")
        gross_score = raw_gross if isinstance(raw_gross, int) and not isinstance(raw_gross, bool) else None
        raw_par = rd.get("par")
        par_val = raw_par if isinstance(raw_par, int) and not isinstance(raw_par, bool) and 9 <= raw_par <= 100 else None
        raw_dist = clean_num(rd.get("total_distance_yds"), positive_only=True)
        total_distance_yds = int(round(raw_dist)) if raw_dist is not None else None
        played_at = _normalize_round_played_at(rd)

        game_settings = rd.get("game_settings") if isinstance(rd.get("game_settings"), dict) else {}
        raw_gameplay = str(game_settings.get("gamePlay") or rd.get("round_format") or "").strip().lower()
        if "alternate" in raw_gameplay or "foursome" in raw_gameplay:
            round_format = "alternate"
        elif "scramble" in raw_gameplay:
            round_format = "scramble"
        elif rd.get("is_team_scorecard") is True:
            round_format = "team"
        else:
            round_format = "individual"

        putting_settings_json: dict[str, Any] = {}
        raw_putting = game_settings.get("puttingSettings")
        if isinstance(raw_putting, dict):
            if raw_putting.get("puttingMode"):
                putting_settings_json["putting_mode"] = sanitize_text(raw_putting.get("puttingMode"), 48)
            if isinstance(raw_putting.get("autoGimmie"), bool):
                putting_settings_json["auto_putt_mode"] = "auto_gimme" if raw_putting["autoGimmie"] else "manual"
            gimme_m = clean_num(raw_putting.get("gimmieDistance"), positive_only=True)
            if gimme_m is not None:
                putting_settings_json["gimme_circle_ft"] = round(gimme_m * M_TO_FT, 1)
        stimp = clean_num(rd.get("green_stimp"), positive_only=True)
        if stimp is not None:
            putting_settings_json["green_stimp"] = round(stimp, 1)

        hole_summaries: list[dict[str, Any]] = []
        flat_shots: list[dict[str, Any]] = []
        holes = rd.get("holes")
        if isinstance(holes, list) and holes:
            for hole in holes:
                if not isinstance(hole, dict):
                    continue
                hole_no = hole.get("hole") if hole.get("hole") is not None else hole.get("hole_no")
                if not isinstance(hole_no, int) or isinstance(hole_no, bool) or not (1 <= hole_no <= 18):
                    continue
                hole_shots = hole.get("shots") or []
                hole_gimme = hole.get("gimme_given") is True
                hole_dist = _clean_non_negative_num(hole.get("distance_yds"))
                hole_par = hole.get("par")
                hole_gross = hole.get("gross") if hole.get("gross") is not None else hole.get("gross_score")
                if (
                    isinstance(hole_par, int)
                    and not isinstance(hole_par, bool)
                    and 3 <= hole_par <= 6
                    and isinstance(hole_gross, int)
                    and not isinstance(hole_gross, bool)
                    and 1 <= hole_gross <= 25
                ):
                    h_entry: dict[str, Any] = {
                        "hole_no": hole_no,
                        "par": hole_par,
                        "gross_score": hole_gross,
                    }
                    si = hole.get("stroke_index")
                    if isinstance(si, int) and not isinstance(si, bool) and 1 <= si <= 18:
                        h_entry["stroke_index"] = si
                    if hole_dist is not None and hole_dist > 0:
                        h_entry["yardage_yds"] = int(round(hole_dist))
                    putts_val = hole.get("putts")
                    if isinstance(putts_val, int) and not isinstance(putts_val, bool) and 0 <= putts_val <= 10:
                        h_entry["putts"] = putts_val
                    if hole_gimme:
                        h_entry["gimme_given"] = True
                    hole_summaries.append(h_entry)

                for idx, sh in enumerate(hole_shots):
                    if len(flat_shots) >= shots_limit:
                        break
                    if not isinstance(sh, dict):
                        continue
                    shot_no = sh.get("shot_number") if sh.get("shot_number") is not None else idx + 1
                    if not isinstance(shot_no, int) or isinstance(shot_no, bool) or shot_no < 1:
                        shot_no = idx + 1

                    metrics = sh.get("metrics") if isinstance(sh.get("metrics"), dict) else {}
                    start_dist = _clean_non_negative_num(sh.get("start_dist_yds"))
                    if start_dist is None:
                        start_dist = _clean_non_negative_num(metrics.get("target_distance_yds"))
                    if start_dist is None:
                        if idx == 0:
                            start_dist = hole_dist
                        else:
                            prev = hole_shots[idx - 1]
                            if isinstance(prev, dict) and (prev.get("penalty_strokes") or 0) == 0:
                                prev_m = prev.get("metrics") if isinstance(prev.get("metrics"), dict) else {}
                                start_dist = _clean_non_negative_num(
                                    prev.get("end_dist_yds") if prev.get("end_dist_yds") is not None else prev_m.get("distance_from_pin_yds")
                                )

                    end_dist = _clean_non_negative_num(sh.get("end_dist_yds"))
                    if end_dist is None:
                        end_dist = _clean_non_negative_num(metrics.get("distance_from_pin_yds"))
                    pen = sh.get("penalty_strokes")
                    penalty_strokes = pen if isinstance(pen, int) and not isinstance(pen, bool) and pen >= 0 else 0
                    is_last_shot = idx == len(hole_shots) - 1
                    gimme_given = sh.get("gimme_given") is True or (hole_gimme and is_last_shot)
                    reduced_accuracy = sh.get("reduced_accuracy") is True or metrics.get("reduced_accuracy") is True

                    flat_shots.append(
                        {
                            "hole_no": hole_no,
                            "shot_no": shot_no,
                            "club": sanitize_text(sh.get("club") or "Unknown", 48) or "Unknown",
                            "start_dist_yds": start_dist,
                            "end_dist_yds": end_dist,
                            "start_lie": sanitize_text(sh.get("launch_lie") or sh.get("start_lie") or "fairway", 32)
                            or "fairway",
                            "end_lie": sanitize_text(sh.get("final_lie") or sh.get("end_lie") or "fairway", 32)
                            or "fairway",
                            "penalty_strokes": penalty_strokes,
                            "gimme_given": gimme_given,
                            "reduced_accuracy": reduced_accuracy,
                            "measurement_json": sanitize_batch_measurement(metrics),
                        }
                    )
                if len(flat_shots) >= shots_limit:
                    break
        elif isinstance(rd.get("shots"), list):
            for sh in rd["shots"][:shots_limit]:
                if not isinstance(sh, dict):
                    continue
                hole_no = sh.get("hole_no")
                shot_no = sh.get("shot_no")
                if (
                    not isinstance(hole_no, int)
                    or isinstance(hole_no, bool)
                    or not (1 <= hole_no <= 18)
                    or not isinstance(shot_no, int)
                    or isinstance(shot_no, bool)
                    or shot_no < 1
                ):
                    continue
                pen = sh.get("penalty_strokes")
                flat_shots.append(
                    {
                        "hole_no": hole_no,
                        "shot_no": shot_no,
                        "club": sanitize_text(sh.get("club") or "Unknown", 48) or "Unknown",
                        "start_dist_yds": _clean_non_negative_num(sh.get("start_dist_yds")),
                        "end_dist_yds": _clean_non_negative_num(sh.get("end_dist_yds")),
                        "start_lie": sanitize_text(sh.get("start_lie") or "fairway", 32) or "fairway",
                        "end_lie": sanitize_text(sh.get("end_lie") or "fairway", 32) or "fairway",
                        "penalty_strokes": pen if isinstance(pen, int) and not isinstance(pen, bool) and pen >= 0 else 0,
                        "gimme_given": sh.get("gimme_given") is True,
                        "reduced_accuracy": sh.get("reduced_accuracy") is True,
                        "measurement_json": sanitize_batch_measurement(sh.get("measurement_json")),
                    }
                )

        round_item: dict[str, Any] = {
            "external_round_id": external_round_id,
            "course_name": course_name,
            "tee_name": tee_name,
            "env_context": env_context,
            "gross_score": gross_score,
            "round_format": round_format,
            "played_at": played_at,
            "shots": flat_shots,
        }
        if par_val is not None:
            round_item["par"] = par_val
        if total_distance_yds is not None:
            round_item["total_distance_yds"] = total_distance_yds
        if hole_summaries:
            round_item["holes"] = hole_summaries
        if putting_settings_json:
            round_item["putting_settings_json"] = putting_settings_json
        normalized_rounds.append(round_item)

    if not normalized_rounds:
        return []

    payloads: list[dict[str, Any]] = []
    cur_batch: list[dict[str, Any]] = []

    def make_payload(items: list[dict[str, Any]]) -> dict[str, Any]:
        return {"import_type": "trackman_rounds", "rounds": items}

    for item in normalized_rounds:
        candidate = cur_batch + [item]
        size_bytes = len(json.dumps(make_payload(candidate), ensure_ascii=False).encode("utf-8"))
        if cur_batch and (len(candidate) > rounds_limit or size_bytes >= byte_limit):
            payloads.append(make_payload(cur_batch))
            cur_batch = [item]
        else:
            cur_batch = candidate

    if cur_batch:
        payloads.append(make_payload(cur_batch))
    return payloads


def _normalize_practice_shot_for_batch(sh: dict[str, Any]) -> dict[str, Any]:
    """Flatten a TrackMan practice shot into canonical /batch-import `trackman_practice` columns."""
    metrics = sh.get("metrics") if isinstance(sh.get("metrics"), dict) else {}

    def lookup(key: str) -> Any:
        if key in metrics and metrics[key] is not None:
            return metrics[key]
        return sh.get(key)

    def get_num(keys: tuple[str, ...], *, positive_only: bool = False, digits: int = 2) -> float | None:
        for key in keys:
            val = clean_num(lookup(key), positive_only=positive_only)
            if val is not None:
                return round(val, digits)
        return None

    shot_time = sh.get("time") or sh.get("shot_time")
    flat: dict[str, Any] = {
        "shot_time": shot_time.strip() if isinstance(shot_time, str) and shot_time.strip() else None,
        "club_name": sanitize_text(sh.get("club") or sh.get("club_name") or "Unknown", 48) or "Unknown",
        "reduced_accuracy": sh.get("reduced_accuracy") is True or metrics.get("reduced_accuracy") is True,
    }

    positive_specs: tuple[tuple[str, tuple[str, ...], int], ...] = (
        ("carry_yds", ("carry_yds",), 2),
        ("total_yds", ("total_yds",), 2),
        ("club_speed_mph", ("club_speed_mph",), 2),
        ("ball_speed_mph", ("ball_speed_mph",), 2),
        ("smash_factor", ("smash_factor",), 3),
        ("spin_rate_rpm", ("spin_rate_rpm",), 2),
        ("land_angle_deg", ("land_angle_deg", "landing_angle_deg"), 2),
    )
    for dst, src_keys, digits in positive_specs:
        val = get_num(src_keys, positive_only=True, digits=digits)
        if val is not None:
            flat[dst] = val

    signed_specs: tuple[tuple[str, tuple[str, ...]], ...] = (
        ("launch_angle_deg", ("launch_angle_deg",)),
        ("attack_angle_deg", ("attack_angle_deg",)),
        ("club_path_deg", ("club_path_deg",)),
        ("face_angle_deg", ("face_angle_deg",)),
        ("face_to_path_deg", ("face_to_path_deg",)),
        ("impact_offset_mm", ("impact_offset_mm",)),
        ("impact_height_mm", ("impact_height_mm",)),
        ("low_point_distance_in", ("low_point_distance_in", "low_point_in")),
    )
    for dst, src_keys in signed_specs:
        val = get_num(src_keys, positive_only=False, digits=2)
        if val is not None:
            flat[dst] = val

    carry_side_yds = get_num(("carry_side_yds",), positive_only=False, digits=2)
    if carry_side_yds is None:
        carry_side_ft = clean_num(lookup("carry_side_ft"), positive_only=False)
        if carry_side_ft is not None:
            carry_side_yds = round(carry_side_ft / 3.0, 2)
    if carry_side_yds is not None:
        flat["carry_side_yds"] = carry_side_yds

    tempo_3_to_1 = get_num(("tempo_3_to_1", "tempo"), positive_only=True, digits=2)
    if tempo_3_to_1 is None:
        bs_s = clean_num(lookup("backswing_time_s"), positive_only=True)
        fs_s = clean_num(lookup("forwardswing_time_s"), positive_only=True)
        if bs_s is not None and fs_s is not None:
            tempo_3_to_1 = round(bs_s / fs_s, 2)
    if tempo_3_to_1 is not None:
        flat["tempo_3_to_1"] = tempo_3_to_1

    return flat


def build_batch_import_practice_payloads(
    export_data: dict[str, Any],
    max_sessions_per_batch: int = 20,
    max_shots_per_session: int = MAX_SHOTS_PER_SESSION,
    max_batch_bytes: int = MAX_BATCH_BYTES,
) -> list[dict[str, Any]]:
    """Transform export_data['practice_sessions'] into /batch-import `trackman_practice` payloads."""
    raw_sessions = export_data.get("practice_sessions") if isinstance(export_data, dict) else None
    if not isinstance(raw_sessions, list) or not raw_sessions:
        return []

    sessions_limit = min(max(1, int(max_sessions_per_batch)), MAX_BATCH_SESSIONS)
    shots_limit = min(max(1, int(max_shots_per_session)), MAX_SHOTS_PER_SESSION)
    byte_limit = min(max(1024, int(max_batch_bytes)), MAX_BATCH_BYTES)

    normalized_sessions: list[dict[str, Any]] = []
    for sess in raw_sessions:
        if not isinstance(sess, dict):
            continue
        raw_shots = sess.get("shots")
        if not isinstance(raw_shots, list) or not raw_shots:
            continue

        shots_out: list[dict[str, Any]] = [
            _normalize_practice_shot_for_batch(sh)
            for sh in raw_shots[:shots_limit]
            if isinstance(sh, dict)
        ]
        if not shots_out:
            continue

        raw_ext_id = sess.get("id") or sess.get("external_session_id")
        external_session_id = sanitize_text(raw_ext_id, 80) if raw_ext_id else None
        report_uuid = _extract_uuid_from_report_link(sess.get("report_uuid") or sess.get("report_link"))
        raw_started = sess.get("started_at") or sess.get("time")
        started_at = raw_started.strip() if isinstance(raw_started, str) and raw_started.strip() else None
        env_context = "outdoor_grass" if sess.get("env_context") == "outdoor_grass" else "indoor_mat"

        normalized_sessions.append(
            {
                "external_session_id": external_session_id,
                "report_uuid": report_uuid,
                "started_at": started_at,
                "env_context": env_context,
                "shots": shots_out,
            }
        )

    if not normalized_sessions:
        return []

    payloads: list[dict[str, Any]] = []
    cur_batch: list[dict[str, Any]] = []

    def make_payload(items: list[dict[str, Any]]) -> dict[str, Any]:
        return {"import_type": "trackman_practice", "sessions": items}

    for item in normalized_sessions:
        candidate = cur_batch + [item]
        size_bytes = len(json.dumps(make_payload(candidate), ensure_ascii=False).encode("utf-8"))
        if cur_batch and (len(candidate) > sessions_limit or size_bytes >= byte_limit):
            payloads.append(make_payload(cur_batch))
            cur_batch = [item]
        else:
            cur_batch = candidate

    if cur_batch:
        payloads.append(make_payload(cur_batch))
    return payloads


def validate_push_url(push_url: str, allow_local_http: bool = False) -> str:
    """Strictly validate Supabase /batch-import URL as https:// (or loopback http if opted in)."""
    trimmed = (push_url or "").strip()
    if not trimmed:
        raise ValueError("push_url must be a non-empty HTTPS URL.")
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.username or parsed.password:
        raise ValueError("push_url must not contain embedded credentials.")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("push_url must include a valid hostname.")
    if parsed.scheme == "https":
        return trimmed
    if parsed.scheme == "http" and allow_local_http and host in ("127.0.0.1", "localhost", "::1"):
        return trimmed
    raise ValueError(
        "Refusing insecure --push-url: must use https:// "
        "(or http://127.0.0.1 / http://localhost only with --allow-local-http)."
    )


def push_batch_import(
    payloads: list[dict[str, Any]],
    push_url: str,
    supabase_jwt: str,
    allow_local_http: bool = False,
    timeout: int = 30,
) -> list[dict[str, Any]]:
    """POST TrackMan batch-import payloads using strict HTTPS validation and NoRedirectHandler."""
    validated_url = validate_push_url(push_url, allow_local_http=allow_local_http)
    jwt = normalize_token(supabase_jwt)
    if len(jwt) < 10:
        raise TrackManAuthError("Missing or malformed Supabase user JWT for --push-url.")

    responses: list[dict[str, Any]] = []
    for idx, payload in enumerate(payloads, 1):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            validated_url,
            data=data,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {jwt}",
                "User-Agent": "TrackManPlayerExporter/1.2",
            },
            method="POST",
        )
        try:
            with _OPENER.open(req, timeout=timeout) as resp:
                raw_body = resp.read().decode("utf-8")
                responses.append(json.loads(raw_body) if raw_body else {"ok": True})
        except TrackManGraphQLError:
            raise
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise TrackManAuthError(
                    f"Supabase /batch-import rejected JWT (HTTP {e.code}) on batch {idx}/{len(payloads)}."
                ) from e
            raise TrackManGraphQLError(
                f"HTTP {e.code} from /batch-import on batch {idx}/{len(payloads)}."
            ) from e
        except (urllib.error.URLError, TimeoutError) as e:
            raise TrackManGraphQLError(
                f"Network error pushing batch {idx}/{len(payloads)}: {type(e).__name__}"
            ) from e
    return responses


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only TrackMan player telemetry exporter (outputs PII-free JSON)."
    )
    parser.add_argument("--rounds", type=int, default=25, help="Max completed virtual rounds (default: 25)")
    parser.add_argument("--days", type=int, default=60, help="Practice lookback window in days (default: 60)")
    parser.add_argument("--max-practice", type=int, default=30, help="Max practice sessions (default: 30)")
    parser.add_argument("--out", type=str, default=None, help="Output JSON filename")
    parser.add_argument(
        "--push-url",
        type=str,
        default=None,
        help="Optional HTTPS Supabase /functions/v1/batch-import endpoint URL to upload cleaned rounds/practice",
    )
    parser.add_argument(
        "--push-file",
        type=str,
        default=None,
        help="Existing exported JSON file to push via --push-url without prompting for a TrackMan token",
    )
    parser.add_argument(
        "--supabase-jwt",
        type=str,
        default=None,
        help="Supabase user JWT for --push-url (or set SUPABASE_USER_JWT env var)",
    )
    parser.add_argument(
        "--allow-local-http",
        action="store_true",
        help="Allow http://127.0.0.1 or http://localhost for --push-url during local testing",
    )
    parser.add_argument(
        "--use-keychain",
        action="store_true",
        help="Read cached TrackMan Bearer token from macOS Keychain (or ~/.config/golf-coach/trackman_token.json)",
    )
    parser.add_argument(
        "--browser-auth",
        action="store_true",
        help="Automatically ensure/refresh TrackMan Bearer token via isolated Chrome login (tools/trackman_auth.mjs)",
    )
    parser.add_argument(
        "--force-login",
        action="store_true",
        help="With --browser-auth, force interactive TrackMan Chrome login even if a cached token exists",
    )
    args = parser.parse_args()

    export: dict[str, Any]
    if args.push_file:
        if not args.push_url:
            print("Error: --push-file requires --push-url.", file=sys.stderr)
            return 1
        try:
            with open(args.push_file, "r", encoding="utf-8") as f:
                export = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            print(f"Error reading --push-file {args.push_file}: {e}", file=sys.stderr)
            return 1
    else:
        raw_token = os.environ.get("TRACKMAN_TOKEN", "").strip()
        if not raw_token and args.browser_auth:
            try:
                raw_token = ensure_trackman_token_via_browser(force_login=args.force_login)
            except TrackManAuthError as e:
                print(f"\nAUTH ERROR: {e}", file=sys.stderr)
                return 2
        elif not raw_token and args.use_keychain:
            raw_token = read_trackman_token_from_store() or ""
            if not raw_token:
                print(
                    "Error: No TrackMan token found in secure storage. Run with --browser-auth or `node tools/trackman_auth.mjs ensure`.",
                    file=sys.stderr,
                )
                return 2
        if not raw_token:
            print("\nTrackMan Read-Only Data Exporter")
            print("Paste your Authorization header value from portal.trackmangolf.com DevTools")
            print("(Network tab -> filter 'graphql' -> Request Headers -> 'authorization').")
            print("Your token is hidden while typing and is NEVER saved to the output file.\n")
            raw_token = getpass.getpass("Paste Bearer token and press Enter: ")

        token = normalize_token(raw_token)
        if len(token) < 20:
            print("Error: Token looks too short. Copy the full 'Bearer eyJ...' value from DevTools.", file=sys.stderr)
            return 1

        try:
            export = export_player_data(
                token=token,
                max_rounds=args.rounds,
                practice_days=args.days,
                max_practice_sessions=args.max_practice,
            )
        except TrackManAuthError as e:
            print(f"\nAUTH ERROR: {e}", file=sys.stderr)
            return 2
        except Exception as e:
            print(f"\nEXPORT ERROR: {e}", file=sys.stderr)
            return 3

        safe_handle = re.sub(r"[^A-Za-z0-9_-]+", "_", (export.get("profile") or {}).get("handle") or "player")
        out_path = args.out or f"trackman_export_{safe_handle}.json"
        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(export, f, indent=2)

        size_kb = os.path.getsize(out_path) / 1024.0
        print("\n" + "=" * 64)
        print(f"DONE! Saved {out_path} ({size_kb:.1f} KB)")
        print(f"  Player:   {export['profile']['handle']} (HCP: {export['profile']['current_trackman_hcp']})")
        print(f"  Rounds:   {len(export['virtual_rounds'])} virtual rounds")
        print(f"  Practice: {len(export['practice_sessions'])} sessions")
        if (export.get("summary") or {}).get("on_course_approach_bands"):
            print("  Approach Proximity (On-Course):")
            for band, b in export["summary"]["on_course_approach_bands"].items():
                print(
                    f"    {band:>8s}: n={b['n']:3d} | GIR {b['hit_green_pct']:5.1f}% | "
                    f"<=8ft Gimme {b['inside_8ft_gimme_pct']:5.1f}% | Med {b['median_proximity_ft']:4.1f} ft"
                )
        print("  Privacy:  Zero tokens, zero passwords, zero emails saved.")
        print("=" * 64)

    if args.push_url:
        raw_jwt = (args.supabase_jwt or os.environ.get("SUPABASE_USER_JWT", "")).strip()
        if not raw_jwt:
            raw_jwt = getpass.getpass("Paste Supabase user JWT and press Enter: ")
        round_payloads = build_batch_import_round_payloads(export)
        practice_payloads = build_batch_import_practice_payloads(export)
        all_payloads = round_payloads + practice_payloads
        if not all_payloads:
            print("No virtual_rounds or practice_sessions found to push.")
            return 0
        try:
            push_batch_import(
                all_payloads,
                push_url=args.push_url,
                supabase_jwt=raw_jwt,
                allow_local_http=args.allow_local_http,
            )
        except (TrackManAuthError, TrackManGraphQLError, ValueError) as e:
            print(f"\nBATCH PUSH ERROR: {e}", file=sys.stderr)
            return 4
        print(
            f"Pushed {len(round_payloads)} round batch(es) and {len(practice_payloads)} "
            "practice batch(es) to /functions/v1/batch-import."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
