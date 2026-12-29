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
import re
import statistics
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from typing import Any

GRAPHQL_URL = "https://api.trackmangolf.com/graphql"

# TrackMan GraphQL returns pure SI units (m/s and meters)
MPS_TO_MPH = 2.2369362920544
M_TO_YD = 1.0936132983377
M_TO_FT = 3.2808398950131
M_TO_IN = 39.370078740157
M_TO_MM = 1000.0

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


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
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


def normalize_scorecard(sc: dict[str, Any], include_location: bool = False) -> dict[str, Any]:
    td = clean_num(sc.get("totalDistance"), True)
    out = {
        "id": sc.get("id"),
        "kind": sc.get("kind"),
        "is_team_scorecard": sc.get("isTeamScorecard"),
        "is_tournament": sc.get("isTournamentScore"),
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
        for sh in h.get("shots") or []:
            tot_m = clean_num(sh.get("total"), True)
            h_out["shots"].append(
                {
                    "shot_number": sh.get("shotNumber"),
                    "club": sh.get("club"),
                    "launch_lie": sh.get("launchLie"),
                    "final_lie": sh.get("finalLie"),
                    "shot_result": sh.get("shotResult"),
                    "penalty_strokes": sh.get("shotsToAdd") or 0,
                    "total_yds": r1(tot_m * M_TO_YD, 1) if tot_m is not None else None,
                    "metrics": convert_measurement_to_imperial(sh.get("measurement")),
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
                    practice_sessions.append(
                        {
                            "id": node.get("id") or item["id"],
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


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only TrackMan player telemetry exporter (outputs PII-free JSON)."
    )
    parser.add_argument("--rounds", type=int, default=25, help="Max completed virtual rounds (default: 25)")
    parser.add_argument("--days", type=int, default=60, help="Practice lookback window in days (default: 60)")
    parser.add_argument("--max-practice", type=int, default=30, help="Max practice sessions (default: 30)")
    parser.add_argument("--out", type=str, default=None, help="Output JSON filename")
    args = parser.parse_args()

    raw_token = os.environ.get("TRACKMAN_TOKEN", "").strip()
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

    safe_handle = re.sub(r"[^A-Za-z0-9_-]+", "_", export["profile"]["handle"] or "player")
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
    if export["summary"]["on_course_approach_bands"]:
        print("  Approach Proximity (On-Course):")
        for band, b in export["summary"]["on_course_approach_bands"].items():
            print(
                f"    {band:>8s}: n={b['n']:3d} | GIR {b['hit_green_pct']:5.1f}% | "
                f"<=8ft Gimme {b['inside_8ft_gimme_pct']:5.1f}% | Med {b['median_proximity_ft']:4.1f} ft"
            )
    print("  Privacy:  Zero tokens, zero passwords, zero emails saved.")
    print("=" * 64)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
