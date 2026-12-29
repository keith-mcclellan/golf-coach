#!/usr/bin/env python3
"""
Deterministic YouTube Golf Coach Pre-Processor CLI (Zero-Dependency Core)
=========================================================================
Parses local YouTube coaching transcripts (.txt, .vtt, .srt, .json) — or
optionally fetches live captions if youtube_transcript_api / yt-dlp is installed —
sanitizes untrusted text, chunks into deterministic ~90s windows, deduplicates
idempotently by (channel_handle, video_id, start_sec), and builds/pushes
Supabase Edge /functions/v1/batch-import `youtube_chunks` payloads.

Core parsing, chunking, sanitization, deduplication, and HTTPS batch push use
ONLY the Python 3 standard library.
"""

from __future__ import annotations

import argparse
import getpass
import html
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
BRACKET_VIDEO_ID_RE = re.compile(r"\[([A-Za-z0-9_-]{11})\]")
SUFFIX_VIDEO_ID_RE = re.compile(r"(?:^|[_-])([A-Za-z0-9_-]{11})$")
TXT_TIMESTAMP_RE = re.compile(r"^\s*\[(?:(\d+):)?(\d{1,3}):(\d{2})(?:\.(\d+))?\]\s*(.*)$")
VTT_SRT_TIMING_RE = re.compile(
    r"^\s*(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*"
    r"(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})(?:\s+.*)?$"
)
DURATION_RE = re.compile(r"^(?:(\d+):)?(\d{1,3}):(\d{2})$")
ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])")
SCRIPT_BLOCK_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script>", re.IGNORECASE)
STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>[\s\S]*?</style>", re.IGNORECASE)
REF_DEF_RE = re.compile(r"^\s*\[[^\]]+\]:\s*\S+.*$", re.MULTILINE)
HTML_TAG_RE = re.compile(r"<[^>]*>")
ASS_TAG_RE = re.compile(r"\{\\[^}]*\}")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

ALLOWED_YOUTUBE_HOSTS = frozenset({"youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"})
SUPPORTED_EXTENSIONS = frozenset({".txt", ".vtt", ".srt", ".json"})

MAX_CHUNKS_PER_BATCH = 500
MAX_BATCH_BYTES = 4_000_000  # Strict safety margin under 5 MB Edge Function cap
HARD_MAX_CHUNK_CHARS = 3800  # Strict safety margin under 4000-char Edge Function cap
HARD_MAX_WINDOW_SEC = 150
MAX_SILENCE_GAP_SEC = 30.0
DEFAULT_TARGET_WINDOW_SEC = 90
DEFAULT_MAX_CHARS = 1800


class BatchPushError(RuntimeError):
    """Raised when pushing batch-import payloads fails or a redirect is refused."""


class LiveFetchDependencyError(RuntimeError):
    """Raised when live YouTube fetch is requested without optional dependencies."""


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuses all HTTP 3xx redirects so the Bearer JWT is never leaked."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        if fp is not None:
            fp.close()
        raise BatchPushError(
            f"Refused unexpected HTTP {code} redirect to protect Supabase Bearer JWT."
        )


_OPENER = urllib.request.build_opener(NoRedirectHandler())


@dataclass(frozen=True)
class TranscriptSegment:
    start_sec: float
    end_sec: float
    text: str


@dataclass(frozen=True)
class ParsedTranscript:
    video_id: str
    video_title: str
    segments: list[TranscriptSegment]


def validate_video_id(video_id: str) -> str:
    """Strictly validate an 11-character YouTube video_id."""
    if not isinstance(video_id, str):
        raise ValueError("YouTube video_id must be a string.")
    trimmed = video_id.strip()
    if not VIDEO_ID_RE.fullmatch(trimmed):
        raise ValueError(
            f"Invalid YouTube video_id {trimmed!r}: expected exactly 11 characters matching ^[A-Za-z0-9_-]{{11}}$."
        )
    return trimmed


def extract_video_id_from_ref(ref: str) -> str:
    """Extract and strictly validate a YouTube video_id from a bare ID or official YouTube URL."""
    trimmed = (ref or "").strip()
    if VIDEO_ID_RE.fullmatch(trimmed):
        return trimmed
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme != "https" or (parsed.hostname or "").lower() not in ALLOWED_YOUTUBE_HOSTS:
        raise ValueError("Expected an 11-character YouTube video_id or https://youtube.com / https://youtu.be URL.")
    host = (parsed.hostname or "").lower()
    if host == "youtu.be":
        candidate = parsed.path.lstrip("/").split("/", 1)[0]
        return validate_video_id(candidate)
    qs = urllib.parse.parse_qs(parsed.query)
    if "v" in qs and qs["v"]:
        return validate_video_id(qs["v"][0])
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) >= 2 and parts[0] in ("shorts", "embed", "live"):
        return validate_video_id(parts[1])
    raise ValueError("Could not extract a valid 11-character YouTube video_id from URL.")


def extract_video_id_from_filename(path: Path) -> str | None:
    """Infer an 11-character YouTube video_id from common transcript filename patterns."""
    name = path.name
    bracket_match = BRACKET_VIDEO_ID_RE.search(name)
    if bracket_match:
        return bracket_match.group(1)

    stem = path.stem
    # Strip trailing caption language tags such as .en, .en-US, .en-orig, .auto
    stem = re.sub(r"\.(?:en(?:-[A-Za-z0-9]+)?|auto|orig)$", "", stem, flags=re.IGNORECASE)
    if VIDEO_ID_RE.fullmatch(stem):
        return stem
    suffix_match = SUFFIX_VIDEO_ID_RE.search(stem)
    if suffix_match:
        return suffix_match.group(1)
    return None


def _strip_markdown_links_and_images_once(text: str) -> str:
    """Iterative balanced-bracket/paren Markdown image & link stripper matching Edge security.ts."""
    out: list[str] = []
    i = 0
    n = len(text)

    while i < n:
        is_image = text[i] == "!" and i + 1 < n and text[i + 1] == "["
        is_link = text[i] == "["
        if not is_image and not is_link:
            out.append(text[i])
            i += 1
            continue

        bracket_start = i + 1 if is_image else i
        b = bracket_start + 1
        bracket_depth = 1
        while b < n and bracket_depth > 0:
            if text[b] == "\\" and b + 1 < n:
                b += 2
                continue
            if text[b] == "[":
                bracket_depth += 1
            elif text[b] == "]":
                bracket_depth -= 1
            b += 1

        if bracket_depth != 0:
            out.append(text[i])
            i += 1
            continue

        bracket_end = b - 1
        label = text[bracket_start + 1 : bracket_end]
        next_char = text[bracket_end + 1] if bracket_end + 1 < n else ""

        # Inline Markdown link/image: !?[label](url-with-balanced-parens)
        if next_char == "(":
            p = bracket_end + 2
            paren_depth = 1
            while p < n and paren_depth > 0:
                if text[p] == "\\" and p + 1 < n:
                    p += 2
                    continue
                if text[p] == "(":
                    paren_depth += 1
                elif text[p] == ")":
                    paren_depth -= 1
                p += 1
            if paren_depth == 0:
                out.append(" " if is_image else label)
                i = p
                continue

        # Reference-style Markdown link/image: !?[label][ref]
        if next_char == "[":
            r = bracket_end + 2
            ref_depth = 1
            while r < n and ref_depth > 0:
                if text[r] == "\\" and r + 1 < n:
                    r += 2
                    continue
                if text[r] == "[":
                    ref_depth += 1
                elif text[r] == "]":
                    ref_depth -= 1
                r += 1
            if ref_depth == 0:
                out.append(" " if is_image else label)
                i = r
                continue

        out.append(text[i])
        i += 1

    return "".join(out)


def sanitize_text(raw: Any, max_len: int = HARD_MAX_CHUNK_CHARS) -> str:
    """Sanitize untrusted YouTube transcript or metadata text safely."""
    if not isinstance(raw, str):
        return ""
    text = raw

    # Decode HTML entities before tag stripping so encoded <script> payloads are also neutralized
    for _ in range(2):
        unescaped = html.unescape(text)
        if unescaped == text:
            break
        text = unescaped

    # Strip ANSI escape sequences
    text = ANSI_ESCAPE_RE.sub(" ", text)

    # Iteratively strip <script>...</script> and <style>...</style> blocks
    for _ in range(8):
        prev = text
        text = SCRIPT_BLOCK_RE.sub(" ", text)
        text = STYLE_BLOCK_RE.sub(" ", text)
        if text == prev:
            break

    # Strip Markdown reference-link definitions before collapsing newlines
    text = REF_DEF_RE.sub(" ", text)

    # Iteratively strip nested inline and reference Markdown images & links
    for _ in range(10):
        prev = text
        text = _strip_markdown_links_and_images_once(text)
        if text == prev:
            break

    # Strip HTML/XML tags and ALL remaining angle brackets so untrusted-envelope breakout is impossible
    text = HTML_TAG_RE.sub(" ", text)
    text = text.replace("<", " ").replace(">", " ")

    # Strip ASCII control characters
    text = CONTROL_CHAR_RE.sub("", text)

    # Collapse whitespace cleanly
    text = " ".join(text.split())
    if max_len > 0 and len(text) > max_len:
        text = text[:max_len].rstrip()
    return text


def _hms_to_seconds(hours: str | None, minutes: str, seconds: str, millis: str | None = None) -> float:
    total = (int(hours) * 3600 if hours is not None else 0) + int(minutes) * 60 + int(seconds)
    if millis:
        total += int(millis.ljust(3, "0")[:3]) / 1000.0
    return float(total)


def _normalize_compare_line(line: str) -> str:
    return " ".join(line.lower().split())


def _parse_txt_content(
    content: str,
    path: Path,
    index_titles: dict[str, str] | None = None,
) -> ParsedTranscript:
    text = content.lstrip("\ufeff")
    lines = text.splitlines()

    header_title: str | None = None
    header_video_id: str | None = None
    header_duration_sec: float | None = None
    transcript_start_idx: int | None = None

    for idx, raw_line in enumerate(lines):
        stripped = raw_line.strip()
        if stripped.upper() == "=== TRANSCRIPT ===":
            transcript_start_idx = idx + 1
            break
        if TXT_TIMESTAMP_RE.match(raw_line) and transcript_start_idx is None:
            # No explicit === TRANSCRIPT === marker; stop scanning headers at first timestamp
            break
        upper = stripped.upper()
        if upper.startswith("TITLE:") and header_title is None:
            header_title = stripped.split(":", 1)[1].strip()
        elif upper.startswith("VIDEO_ID:") and header_video_id is None:
            header_video_id = stripped.split(":", 1)[1].strip()
        elif upper.startswith("DURATION:") and header_duration_sec is None:
            dur_raw = stripped.split(":", 1)[1].strip()
            dm = DURATION_RE.match(dur_raw)
            if dm:
                header_duration_sec = _hms_to_seconds(dm.group(1), dm.group(2), dm.group(3))

    if header_video_id is not None:
        video_id = validate_video_id(header_video_id)
    else:
        inferred = extract_video_id_from_filename(path)
        if not inferred:
            raise ValueError(f"Could not determine valid 11-character video_id for {path.name}")
        video_id = validate_video_id(inferred)

    body_lines = lines[transcript_start_idx:] if transcript_start_idx is not None else lines
    raw_entries: list[tuple[float, list[str]]] = []

    for raw_line in body_lines:
        m = TXT_TIMESTAMP_RE.match(raw_line)
        if m:
            sec = _hms_to_seconds(m.group(1), m.group(2), m.group(3), m.group(4))
            seg_text = m.group(5).strip()
            raw_entries.append((sec, [seg_text] if seg_text else []))
        elif raw_entries:
            stripped = raw_line.strip()
            if stripped and not (stripped.startswith("===") and stripped.endswith("===")):
                raw_entries[-1][1].append(stripped)

    segments: list[TranscriptSegment] = []
    for idx, (start_sec, parts) in enumerate(raw_entries):
        cleaned = sanitize_text(" ".join(parts), max_len=HARD_MAX_CHUNK_CHARS * 4)
        if not cleaned:
            continue
        if idx + 1 < len(raw_entries):
            next_start = raw_entries[idx + 1][0]
            end_sec = max(start_sec, next_start)
        elif (
            header_duration_sec is not None
            and header_duration_sec >= start_sec
            and header_duration_sec - start_sec <= 120.0
        ):
            end_sec = header_duration_sec
        else:
            est = max(5.0, min(30.0, len(cleaned.split()) / 2.5))
            end_sec = start_sec + est
        segments.append(TranscriptSegment(start_sec=start_sec, end_sec=end_sec, text=cleaned))

    title = header_title or (index_titles or {}).get(video_id) or path.stem
    return ParsedTranscript(
        video_id=video_id,
        video_title=sanitize_text(title, max_len=200),
        segments=segments,
    )


def _parse_vtt_content(
    content: str,
    path: Path,
    index_titles: dict[str, str] | None = None,
) -> ParsedTranscript:
    video_id_candidate = extract_video_id_from_filename(path)
    if not video_id_candidate:
        raise ValueError(f"Could not determine valid 11-character video_id for {path.name}")
    video_id = validate_video_id(video_id_candidate)

    text = content.lstrip("\ufeff")
    blocks = re.split(r"\r?\n[ \t]*\r?\n", text)

    segments: list[TranscriptSegment] = []
    prev_cue_norm_lines: list[str] = []

    for block in blocks:
        raw_lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not raw_lines:
            continue
        first_upper = raw_lines[0].upper()
        if (
            first_upper.startswith("WEBVTT")
            or first_upper.startswith("NOTE")
            or first_upper.startswith("STYLE")
            or first_upper.startswith("REGION")
        ):
            continue

        timing_idx = -1
        timing_match = None
        for idx, ln in enumerate(raw_lines):
            m = VTT_SRT_TIMING_RE.match(ln)
            if m:
                timing_idx = idx
                timing_match = m
                break
        if timing_match is None:
            continue

        start_sec = _hms_to_seconds(
            timing_match.group(1),
            timing_match.group(2),
            timing_match.group(3),
            timing_match.group(4),
        )
        end_sec = max(
            start_sec,
            _hms_to_seconds(
                timing_match.group(5),
                timing_match.group(6),
                timing_match.group(7),
                timing_match.group(8),
            ),
        )

        cue_lines_clean: list[str] = []
        cue_norm_lines: list[str] = []
        for raw_text_line in raw_lines[timing_idx + 1 :]:
            no_ass = ASS_TAG_RE.sub(" ", raw_text_line)
            cleaned_line = sanitize_text(no_ass, max_len=HARD_MAX_CHUNK_CHARS)
            if not cleaned_line:
                continue
            norm = _normalize_compare_line(cleaned_line)
            if cue_norm_lines and cue_norm_lines[-1] == norm:
                continue
            cue_lines_clean.append(cleaned_line)
            cue_norm_lines.append(norm)

        if not cue_lines_clean:
            continue

        novel_lines: list[str] = []
        for cleaned_line, norm in zip(cue_lines_clean, cue_norm_lines):
            if norm in prev_cue_norm_lines:
                continue
            novel_lines.append(cleaned_line)

        prev_cue_norm_lines = cue_norm_lines[-4:]

        if not novel_lines:
            if segments and end_sec > segments[-1].end_sec:
                prev = segments[-1]
                segments[-1] = TranscriptSegment(
                    start_sec=prev.start_sec,
                    end_sec=end_sec,
                    text=prev.text,
                )
            continue

        joined = " ".join(novel_lines)
        segments.append(TranscriptSegment(start_sec=start_sec, end_sec=end_sec, text=joined))

    title = (index_titles or {}).get(video_id) or path.stem
    return ParsedTranscript(
        video_id=video_id,
        video_title=sanitize_text(title, max_len=200),
        segments=segments,
    )


def _parse_srt_content(
    content: str,
    path: Path,
    index_titles: dict[str, str] | None = None,
) -> ParsedTranscript:
    video_id_candidate = extract_video_id_from_filename(path)
    if not video_id_candidate:
        raise ValueError(f"Could not determine valid 11-character video_id for {path.name}")
    video_id = validate_video_id(video_id_candidate)

    text = content.lstrip("\ufeff")
    blocks = re.split(r"\r?\n[ \t]*\r?\n", text)

    segments: list[TranscriptSegment] = []
    last_norm = ""

    for block in blocks:
        raw_lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not raw_lines:
            continue

        timing_idx = -1
        timing_match = None
        for idx, ln in enumerate(raw_lines):
            m = VTT_SRT_TIMING_RE.match(ln)
            if m:
                timing_idx = idx
                timing_match = m
                break
        if timing_match is None:
            continue

        start_sec = _hms_to_seconds(
            timing_match.group(1),
            timing_match.group(2),
            timing_match.group(3),
            timing_match.group(4),
        )
        end_sec = max(
            start_sec,
            _hms_to_seconds(
                timing_match.group(5),
                timing_match.group(6),
                timing_match.group(7),
                timing_match.group(8),
            ),
        )

        cleaned_parts: list[str] = []
        for raw_text_line in raw_lines[timing_idx + 1 :]:
            no_ass = ASS_TAG_RE.sub(" ", raw_text_line)
            cleaned_line = sanitize_text(no_ass, max_len=HARD_MAX_CHUNK_CHARS)
            if cleaned_line:
                cleaned_parts.append(cleaned_line)
        joined = " ".join(cleaned_parts)
        if not joined:
            continue
        norm = _normalize_compare_line(joined)
        if norm == last_norm:
            if segments and end_sec > segments[-1].end_sec:
                prev = segments[-1]
                segments[-1] = TranscriptSegment(
                    start_sec=prev.start_sec,
                    end_sec=end_sec,
                    text=prev.text,
                )
            continue
        last_norm = norm
        segments.append(TranscriptSegment(start_sec=start_sec, end_sec=end_sec, text=joined))

    title = (index_titles or {}).get(video_id) or path.stem
    return ParsedTranscript(
        video_id=video_id,
        video_title=sanitize_text(title, max_len=200),
        segments=segments,
    )


def _parse_json_content(
    content: str,
    path: Path,
    index_titles: dict[str, str] | None = None,
) -> ParsedTranscript:
    data = json.loads(content)
    explicit_video_id: str | None = None
    explicit_title: str | None = None

    if isinstance(data, list):
        raw_segments = data
    elif isinstance(data, dict):
        if data.get("video_id") is not None:
            explicit_video_id = str(data["video_id"])
        raw_title = data.get("title") or data.get("video_title")
        if isinstance(raw_title, str) and raw_title.strip():
            explicit_title = raw_title
        raw_segments = data.get("segments")
        if not isinstance(raw_segments, list):
            raw_segments = data.get("transcript")
        if not isinstance(raw_segments, list):
            raise ValueError(f"JSON transcript {path.name} missing 'segments' list.")
    else:
        raise ValueError(f"JSON transcript {path.name} must be a list or object.")

    if explicit_video_id is not None:
        video_id = validate_video_id(explicit_video_id)
    else:
        inferred = extract_video_id_from_filename(path)
        if not inferred:
            raise ValueError(f"Could not determine valid 11-character video_id for {path.name}")
        video_id = validate_video_id(inferred)

    segments: list[TranscriptSegment] = []
    for item in raw_segments:
        if not isinstance(item, dict):
            continue
        raw_text = item.get("text")
        if not isinstance(raw_text, str):
            continue
        cleaned = sanitize_text(raw_text, max_len=HARD_MAX_CHUNK_CHARS * 4)
        if not cleaned:
            continue
        raw_start = item.get("start") if item.get("start") is not None else item.get("start_sec")
        if raw_start is None or isinstance(raw_start, bool):
            continue
        start_sec = float(raw_start)
        if not math.isfinite(start_sec) or start_sec < 0:
            continue

        raw_end = item.get("end") if item.get("end") is not None else item.get("end_sec")
        raw_dur = item.get("duration")
        if raw_end is not None and not isinstance(raw_end, bool):
            end_sec = float(raw_end)
        elif raw_dur is not None and not isinstance(raw_dur, bool):
            end_sec = start_sec + max(0.0, float(raw_dur))
        else:
            end_sec = start_sec
        if not math.isfinite(end_sec) or end_sec < start_sec:
            end_sec = start_sec
        segments.append(TranscriptSegment(start_sec=start_sec, end_sec=end_sec, text=cleaned))

    title = explicit_title or (index_titles or {}).get(video_id) or path.stem
    return ParsedTranscript(
        video_id=video_id,
        video_title=sanitize_text(title, max_len=200),
        segments=segments,
    )


def load_index_metadata(directory: Path) -> dict[str, str]:
    """Load optional _index.json video_id -> title metadata from a transcript directory."""
    index_path = directory / "_index.json"
    if not index_path.is_file():
        return {}
    try:
        raw = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}

    titles: dict[str, str] = {}
    items = raw if isinstance(raw, list) else raw.get("videos", []) if isinstance(raw, dict) else []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        vid = entry.get("video_id")
        title = entry.get("title") or entry.get("video_title")
        if isinstance(vid, str) and VIDEO_ID_RE.fullmatch(vid.strip()) and isinstance(title, str) and title.strip():
            titles[vid.strip()] = sanitize_text(title, max_len=200)
    return titles


def parse_transcript_file(
    path: Path,
    index_titles: dict[str, str] | None = None,
) -> ParsedTranscript:
    """Parse a .txt, .vtt, .srt, or .json transcript file deterministically."""
    file_path = Path(path)
    ext = file_path.suffix.lower()
    content = file_path.read_text(encoding="utf-8")
    if ext == ".txt":
        return _parse_txt_content(content, file_path, index_titles=index_titles)
    if ext == ".vtt":
        return _parse_vtt_content(content, file_path, index_titles=index_titles)
    if ext == ".srt":
        return _parse_srt_content(content, file_path, index_titles=index_titles)
    if ext == ".json":
        return _parse_json_content(content, file_path, index_titles=index_titles)
    raise ValueError(f"Unsupported transcript extension {ext!r} for {file_path.name}")


def _split_oversized_text(text: str, max_chars: int) -> list[str]:
    """Split text exceeding max_chars cleanly on word boundaries."""
    if len(text) <= max_chars:
        return [text]
    words = text.split(" ")
    parts: list[str] = []
    cur: list[str] = []
    cur_len = 0

    for word in words:
        if len(word) > max_chars:
            if cur:
                parts.append(" ".join(cur))
                cur = []
                cur_len = 0
            for idx in range(0, len(word), max_chars):
                parts.append(word[idx : idx + max_chars])
            continue
        add_len = len(word) + (1 if cur else 0)
        if cur and cur_len + add_len > max_chars:
            parts.append(" ".join(cur))
            cur = [word]
            cur_len = len(word)
        else:
            cur.append(word)
            cur_len += add_len

    if cur:
        parts.append(" ".join(cur))
    return [p.strip() for p in parts if p.strip()]


def chunk_transcript(
    transcript: ParsedTranscript,
    target_window_sec: int = DEFAULT_TARGET_WINDOW_SEC,
    max_window_sec: int = HARD_MAX_WINDOW_SEC,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> list[dict[str, Any]]:
    """Group consecutive transcript segments into deterministic, bounded chunks."""
    video_id = validate_video_id(transcript.video_id)
    video_title = sanitize_text(transcript.video_title, max_len=200)

    eff_max_chars = min(max(50, int(max_chars)), HARD_MAX_CHUNK_CHARS)
    eff_max_window = min(max(10, int(max_window_sec)), HARD_MAX_WINDOW_SEC)
    eff_target_window = min(max(10, int(target_window_sec)), eff_max_window)

    # Pre-split any oversized individual segments so no chunk can ever exceed eff_max_chars
    prepared: list[TranscriptSegment] = []
    ordered = sorted(transcript.segments, key=lambda s: (s.start_sec, s.end_sec))
    for seg in ordered:
        cleaned = sanitize_text(seg.text, max_len=0)
        if not cleaned:
            continue
        start_s = max(0.0, float(seg.start_sec))
        end_s = max(start_s, float(seg.end_sec))
        pieces = _split_oversized_text(cleaned, eff_max_chars)
        if len(pieces) == 1:
            prepared.append(TranscriptSegment(start_sec=start_s, end_sec=end_s, text=pieces[0]))
        else:
            span = max(float(len(pieces)), end_s - start_s)
            step = span / len(pieces)
            for idx, piece in enumerate(pieces):
                p_start = start_s + idx * step
                p_end = max(p_start, start_s + (idx + 1) * step)
                prepared.append(TranscriptSegment(start_sec=p_start, end_sec=p_end, text=piece))

    if not prepared:
        return []

    chunks: list[dict[str, Any]] = []
    cur_start = prepared[0].start_sec
    cur_end = prepared[0].end_sec
    cur_texts = [prepared[0].text]
    cur_len = len(prepared[0].text)

    def flush(start_f: float, end_f: float, texts: list[str]) -> None:
        s_int = max(0, int(math.floor(start_f)))
        e_int = max(s_int, int(math.ceil(end_f)))
        # Ensure strict monotonic start_sec if two sub-chunks share the same floored second
        if chunks and s_int <= chunks[-1]["start_sec"]:
            s_int = chunks[-1]["start_sec"] + 1
            e_int = max(s_int, e_int)
        chunk_text = sanitize_text(" ".join(texts), max_len=eff_max_chars)
        if not chunk_text:
            return
        chunks.append(
            {
                "video_id": video_id,
                "video_title": video_title,
                "start_sec": s_int,
                "end_sec": e_int,
                "chunk_text": chunk_text,
            }
        )

    for seg in prepared[1:]:
        candidate_len = cur_len + 1 + len(seg.text)
        current_span = cur_end - cur_start
        next_end = max(cur_end, seg.end_sec)
        next_span = next_end - cur_start
        seg_offset = seg.start_sec - cur_start
        silence_gap = seg.start_sec - cur_end

        should_flush = (
            candidate_len > eff_max_chars
            or next_span > eff_max_window
            or current_span >= eff_target_window
            or seg_offset >= eff_target_window
            or silence_gap > MAX_SILENCE_GAP_SEC
        )
        if should_flush:
            flush(cur_start, cur_end, cur_texts)
            cur_start = seg.start_sec
            cur_end = seg.end_sec
            cur_texts = [seg.text]
            cur_len = len(seg.text)
        else:
            cur_texts.append(seg.text)
            cur_len = candidate_len
            cur_end = next_end

    flush(cur_start, cur_end, cur_texts)
    return chunks


def deduplicate_chunks(
    chunks: list[dict[str, Any]],
    channel_handle: str,
) -> list[dict[str, Any]]:
    """Deterministically deduplicate chunks by (channel_handle, video_id, start_sec)."""
    safe_handle = sanitize_text(channel_handle, max_len=64)
    seen: dict[tuple[str, str, int], dict[str, Any]] = {}
    for chunk in chunks:
        vid = validate_video_id(str(chunk["video_id"]))
        start_sec = int(chunk["start_sec"])
        end_sec = max(start_sec, int(chunk["end_sec"]))
        title = sanitize_text(str(chunk.get("video_title", "")), max_len=200)
        body = sanitize_text(str(chunk.get("chunk_text", "")), max_len=HARD_MAX_CHUNK_CHARS)
        if start_sec < 0 or not body:
            continue
        key = (safe_handle, vid, start_sec)
        if key not in seen:
            seen[key] = {
                "video_id": vid,
                "video_title": title,
                "start_sec": start_sec,
                "end_sec": end_sec,
                "chunk_text": body,
            }
    return sorted(seen.values(), key=lambda c: (c["video_id"], c["start_sec"]))


def build_batch_import_payloads(
    chunks: list[dict[str, Any]],
    channel_handle: str,
    coach_name: str,
    max_chunks_per_batch: int = MAX_CHUNKS_PER_BATCH,
    max_batch_bytes: int = MAX_BATCH_BYTES,
) -> list[dict[str, Any]]:
    """Build deterministic /functions/v1/batch-import `youtube_chunks` payloads."""
    safe_handle = sanitize_text(channel_handle, max_len=64)
    safe_coach = sanitize_text(coach_name, max_len=80)
    if not safe_handle:
        raise ValueError("channel_handle must be non-empty.")
    if not safe_coach:
        raise ValueError("coach_name must be non-empty.")

    deduped = deduplicate_chunks(chunks, safe_handle)
    if not deduped:
        return []

    chunk_limit = min(max(1, int(max_chunks_per_batch)), MAX_CHUNKS_PER_BATCH)
    byte_limit = min(max(512, int(max_batch_bytes)), MAX_BATCH_BYTES)

    batches: list[dict[str, Any]] = []
    cur_batch: list[dict[str, Any]] = []

    def make_payload(items: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "import_type": "youtube_chunks",
            "channel_handle": safe_handle,
            "coach_name": safe_coach,
            "chunks": items,
        }

    for item in deduped:
        candidate = cur_batch + [item]
        encoded_len = len(json.dumps(make_payload(candidate), ensure_ascii=False).encode("utf-8"))
        if cur_batch and (len(candidate) > chunk_limit or encoded_len >= byte_limit):
            batches.append(make_payload(cur_batch))
            cur_batch = [item]
        else:
            cur_batch = candidate

    if cur_batch:
        batches.append(make_payload(cur_batch))
    return batches


def collect_and_build_payloads(
    input_dirs: list[Path],
    input_files: list[Path],
    channel_handle: str,
    coach_name: str,
    target_window_sec: int = DEFAULT_TARGET_WINDOW_SEC,
    max_chars: int = DEFAULT_MAX_CHARS,
    extra_transcripts: list[ParsedTranscript] | None = None,
) -> list[dict[str, Any]]:
    """Scan local directories/files, parse, chunk, deduplicate, and build batch payloads."""
    all_chunks: list[dict[str, Any]] = []

    for directory in sorted(Path(d) for d in input_dirs):
        if not directory.is_dir():
            raise FileNotFoundError(f"Input directory not found: {directory}")
        index_titles = load_index_metadata(directory)
        files = sorted(
            p
            for p in directory.iterdir()
            if p.is_file() and p.name != "_index.json" and p.suffix.lower() in SUPPORTED_EXTENSIONS
        )
        for fpath in files:
            parsed = parse_transcript_file(fpath, index_titles=index_titles)
            all_chunks.extend(
                chunk_transcript(
                    parsed,
                    target_window_sec=target_window_sec,
                    max_chars=max_chars,
                )
            )

    for fpath in sorted(Path(f) for f in input_files):
        if not fpath.is_file():
            raise FileNotFoundError(f"Input file not found: {fpath}")
        index_titles = load_index_metadata(fpath.parent)
        parsed = parse_transcript_file(fpath, index_titles=index_titles)
        all_chunks.extend(
            chunk_transcript(
                parsed,
                target_window_sec=target_window_sec,
                max_chars=max_chars,
            )
        )

    for parsed in extra_transcripts or []:
        all_chunks.extend(
            chunk_transcript(
                parsed,
                target_window_sec=target_window_sec,
                max_chars=max_chars,
            )
        )

    return build_batch_import_payloads(
        all_chunks,
        channel_handle=channel_handle,
        coach_name=coach_name,
    )


def validate_push_url(url: str, allow_local_http: bool = False) -> str:
    """Strictly validate --push-url as https:// (or local loopback http only if opted in)."""
    trimmed = (url or "").strip()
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


def normalize_jwt(raw: str) -> str:
    tok = (raw or "").strip().strip('"').strip("'")
    if tok.lower().startswith("authorization:"):
        tok = tok.split(":", 1)[1].strip()
    if tok.lower().startswith("bearer "):
        tok = tok[7:].strip()
    return tok


def push_batch_payloads(
    payloads: list[dict[str, Any]],
    push_url: str,
    supabase_jwt: str,
    allow_local_http: bool = False,
    timeout: int = 30,
) -> list[dict[str, Any]]:
    """POST youtube_chunks batch payloads to Supabase /functions/v1/batch-import safely."""
    validated_url = validate_push_url(push_url, allow_local_http=allow_local_http)
    token = normalize_jwt(supabase_jwt)
    if len(token) < 10:
        raise BatchPushError("Missing or malformed Supabase user JWT.")

    responses: list[dict[str, Any]] = []
    for idx, payload in enumerate(payloads, 1):
        raw_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            validated_url,
            data=raw_bytes,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
                "User-Agent": "HolisticGolfCoachYouTubeIngest/1.0",
            },
            method="POST",
        )
        try:
            with _OPENER.open(req, timeout=timeout) as resp:
                body_text = resp.read().decode("utf-8")
                responses.append(json.loads(body_text) if body_text else {"ok": True})
        except BatchPushError:
            raise
        except urllib.error.HTTPError as e:
            raise BatchPushError(
                f"Batch {idx}/{len(payloads)} rejected by /batch-import (HTTP {e.code})."
            ) from e
        except (urllib.error.URLError, TimeoutError) as e:
            raise BatchPushError(
                f"Network error pushing batch {idx}/{len(payloads)}: {type(e).__name__}"
            ) from e
    return responses


def fetch_video_live(video_ref: str) -> ParsedTranscript:
    """Optional live single-video caption fetch using youtube_transcript_api or yt-dlp."""
    video_id = extract_video_id_from_ref(video_ref)
    has_yta = importlib.util.find_spec("youtube_transcript_api") is not None
    yt_dlp_bin = shutil.which("yt-dlp")

    if not has_yta and not yt_dlp_bin:
        raise LiveFetchDependencyError(
            "Live YouTube fetch requires optional `youtube_transcript_api` "
            "(pip install youtube-transcript-api) OR `yt-dlp` on PATH. "
            "Alternatively, pass local .txt/.vtt/.srt/.json files via --input-dir or --input-file."
        )

    if has_yta:
        import youtube_transcript_api  # type: ignore[import-not-found]

        api_cls = youtube_transcript_api.YouTubeTranscriptApi
        if hasattr(api_cls, "get_transcript"):
            raw_items = api_cls.get_transcript(video_id, languages=["en", "en-US", "en-GB"])
        else:
            fetched = api_cls().fetch(video_id, languages=["en", "en-US", "en-GB"])
            raw_items = [
                {"text": s.text, "start": s.start, "duration": s.duration}
                for s in fetched
            ]
        segments: list[TranscriptSegment] = []
        for item in raw_items:
            cleaned = sanitize_text(str(item.get("text", "")), max_len=HARD_MAX_CHUNK_CHARS)
            if not cleaned:
                continue
            start_s = max(0.0, float(item.get("start", 0.0)))
            dur_s = max(0.0, float(item.get("duration", 0.0)))
            segments.append(TranscriptSegment(start_sec=start_s, end_sec=start_s + dur_s, text=cleaned))
        return ParsedTranscript(video_id=video_id, video_title=video_id, segments=segments)

    return fetch_with_yt_dlp(f"https://www.youtube.com/watch?v={video_id}", max_videos=1)[0]


def fetch_with_yt_dlp(youtube_url: str, max_videos: int = 25) -> list[ParsedTranscript]:
    """Optional live caption fetch for a YouTube channel/playlist/video URL via yt-dlp."""
    parsed_url = urllib.parse.urlparse((youtube_url or "").strip())
    if parsed_url.scheme != "https" or (parsed_url.hostname or "").lower() not in ALLOWED_YOUTUBE_HOSTS:
        raise ValueError("Live fetch URL must use https:// on an official youtube.com or youtu.be host.")

    yt_dlp_bin = shutil.which("yt-dlp")
    if not yt_dlp_bin:
        raise LiveFetchDependencyError(
            "Channel/playlist live fetch requires optional `yt-dlp` on PATH "
            "(or install `youtube_transcript_api` for --fetch-video). "
            "Alternatively, pass local .txt/.vtt/.srt/.json files via --input-dir or --input-file."
        )

    with tempfile.TemporaryDirectory() as tmpdir:
        out_template = str(Path(tmpdir) / "%(title).120B [%(id)s].%(ext)s")
        cmd = [
            yt_dlp_bin,
            "--skip-download",
            "--write-sub",
            "--write-auto-sub",
            "--sub-lang",
            "en,en-US,en-GB",
            "--sub-format",
            "vtt",
            "--playlist-end",
            str(max(1, int(max_videos))),
            "-o",
            out_template,
            youtube_url.strip(),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        vtt_files = sorted(Path(tmpdir).glob("*.vtt"))
        if proc.returncode != 0 and not vtt_files:
            raise RuntimeError(f"yt-dlp failed (exit {proc.returncode}): {sanitize_text(proc.stderr, 200)}")
        if not vtt_files:
            raise RuntimeError("yt-dlp completed but produced no English .vtt caption files.")
        return [parse_transcript_file(p) for p in vtt_files]


def write_secure_json(path: Path, data: Any) -> None:
    """Write JSON output with strict 0o600 file permissions."""
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(out_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Deterministic YouTube golf coach transcript pre-processor and "
            "Supabase /functions/v1/batch-import uploader."
        )
    )
    parser.add_argument("--input-dir", action="append", default=[], help="Directory of .txt/.vtt/.srt/.json transcripts")
    parser.add_argument("--input-file", action="append", default=[], help="Single transcript file (.txt/.vtt/.srt/.json)")
    parser.add_argument("--fetch-video", type=str, default=None, help="Optional live fetch for a YouTube video ID/URL")
    parser.add_argument("--fetch-channel", type=str, default=None, help="Optional live fetch for a YouTube channel/playlist URL")
    parser.add_argument("--max-videos", type=int, default=25, help="Max videos when using --fetch-channel (default: 25)")
    parser.add_argument("--channel-handle", required=True, help="Coach channel handle (e.g. @ExampleCoachChannel)")
    parser.add_argument("--coach-name", required=True, help="Coach display name (e.g. 'Example Coach')")
    parser.add_argument("--target-sec", type=int, default=DEFAULT_TARGET_WINDOW_SEC, help="Target chunk window in seconds (default: 90)")
    parser.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS, help="Target max chars per chunk (default: 1800, cap: 3800)")
    parser.add_argument("--dry-run-json", type=str, default=None, help="Write exact batch payloads to file (0o600) without pushing")
    parser.add_argument("--push-url", type=str, default=None, help="HTTPS /functions/v1/batch-import endpoint URL")
    parser.add_argument("--allow-local-http", action="store_true", help="Allow http://127.0.0.1 or http://localhost for local testing")
    parser.add_argument("--supabase-jwt", type=str, default=None, help="Supabase user JWT (or set SUPABASE_USER_JWT env var)")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if not (args.input_dir or args.input_file or args.fetch_video or args.fetch_channel):
        print(
            "Error: Provide at least one input source (--input-dir, --input-file, --fetch-video, or --fetch-channel).",
            file=sys.stderr,
        )
        return 2

    extra_transcripts: list[ParsedTranscript] = []
    try:
        if args.fetch_video:
            extra_transcripts.append(fetch_video_live(args.fetch_video))
        if args.fetch_channel:
            extra_transcripts.extend(fetch_with_yt_dlp(args.fetch_channel, max_videos=args.max_videos))

        payloads = collect_and_build_payloads(
            input_dirs=[Path(d) for d in args.input_dir],
            input_files=[Path(f) for f in args.input_file],
            channel_handle=args.channel_handle,
            coach_name=args.coach_name,
            target_window_sec=args.target_sec,
            max_chars=args.max_chars,
            extra_transcripts=extra_transcripts,
        )
    except (LiveFetchDependencyError, ValueError, FileNotFoundError, RuntimeError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1

    total_chunks = sum(len(b["chunks"]) for b in payloads)
    unique_videos = len({c["video_id"] for b in payloads for c in b["chunks"]})

    if args.dry_run_json:
        write_secure_json(Path(args.dry_run_json), payloads)
        print(
            f"Wrote {len(payloads)} batch payload(s) ({total_chunks} chunks across {unique_videos} videos) "
            f"to {args.dry_run_json} (mode 0600, zero network calls)."
        )

    if args.push_url:
        raw_jwt = (args.supabase_jwt or os.environ.get("SUPABASE_USER_JWT", "")).strip()
        if not raw_jwt:
            raw_jwt = getpass.getpass("Paste Supabase user JWT and press Enter: ")
        try:
            responses = push_batch_payloads(
                payloads,
                push_url=args.push_url,
                supabase_jwt=raw_jwt,
                allow_local_http=args.allow_local_http,
            )
            upserted = sum(int(r.get("upserted_count", 0)) for r in responses if isinstance(r, dict))
            print(
                f"Pushed {len(payloads)} batch(es) ({total_chunks} chunks, upserted={upserted}) "
                f"for {args.channel_handle}."
            )
        except (BatchPushError, ValueError) as e:
            print(f"PUSH ERROR: {e}", file=sys.stderr)
            return 3
    elif not args.dry_run_json:
        print(
            f"Parsed {total_chunks} deduplicated chunks across {unique_videos} videos "
            f"into {len(payloads)} batch(es). Pass --dry-run-json or --push-url to save/upload."
        )

    print(
        "\nNext step (Coach Model Synthesis): Ask Gemini or Antigravity to call "
        "`search_coaching_history` across these chunks and persist a distilled Coach Model via "
        "`save_coaching_note(entry_type=\"coach_model_synthesis\")`."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
