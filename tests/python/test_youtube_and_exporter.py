"""Strict Test-First TDD Suite for Slice 2 (TrackMan Exporter Batch Push),
Slice 5 (Deterministic YouTube Coach CLI), and Thin Agent Prompts.

Zero external dependencies: runs with `python3 -m unittest discover -s tests/python -v`.
"""

from __future__ import annotations

from email.message import Message
import glob
import io
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.request
import urllib.response
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
TOOLS_DIR = REPO_ROOT / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))


class _FakeHttpTransport(urllib.request.BaseHandler):
    """In-process urllib HTTP/HTTPS transport for real OpenerDirector + NoRedirectHandler testing.

    Plugs directly into urllib.request.build_opener(ProxyHandler({}), transport, mod.NoRedirectHandler())
    so Python's real HTTPErrorProcessor and the production NoRedirectHandler execute end-to-end
    without opening network sockets or hitting proxy env vars.
    """

    handler_order = 100

    def __init__(self, response_status: int = 200, response_body: dict[str, Any] | None = None) -> None:
        self.received: list[dict[str, Any]] = []
        self.trap_hits: int = 0
        self.response_status = response_status
        self.response_body = response_body if response_body is not None else {"ok": True, "upserted_count": 2}

    def _make_response(
        self,
        body: bytes,
        headers: Message,
        url: str,
        code: int,
        msg: str,
    ) -> urllib.response.addinfourl:
        resp = urllib.response.addinfourl(io.BytesIO(body), headers, url, code=code)
        resp.msg = msg  # type: ignore[attr-defined]
        return resp

    def _handle(self, req: urllib.request.Request) -> urllib.response.addinfourl:
        url = req.full_url
        if url.endswith("/redirect"):
            headers = Message()
            headers["Location"] = "https://evil.example/trap"
            return self._make_response(b"", headers, url, code=302, msg="Found")
        if url.endswith("/trap"):
            self.trap_hits += 1
            headers = Message()
            headers["Content-Type"] = "application/json"
            return self._make_response(b'{"trapped": true}', headers, url, code=200, msg="OK")

        raw = req.data.decode("utf-8") if isinstance(req.data, (bytes, bytearray)) else ""
        parsed = json.loads(raw) if raw else None
        self.received.append(
            {
                "url": url,
                "method": req.get_method(),
                "authorization": req.get_header("Authorization"),
                "content_type": req.get_header("Content-type"),
                "body": parsed,
            }
        )
        payload = json.dumps(self.response_body).encode("utf-8")
        headers = Message()
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(len(payload))
        reason = "OK" if 200 <= self.response_status < 300 else "Error"
        return self._make_response(payload, headers, url, code=self.response_status, msg=reason)

    def http_open(self, req: urllib.request.Request) -> urllib.response.addinfourl:
        return self._handle(req)

    def https_open(self, req: urllib.request.Request) -> urllib.response.addinfourl:
        return self._handle(req)


def _make_test_opener(
    redirect_handler_cls: type[urllib.request.HTTPRedirectHandler],
    response_status: int = 200,
    response_body: dict[str, Any] | None = None,
) -> tuple[urllib.request.OpenerDirector, _FakeHttpTransport]:
    transport = _FakeHttpTransport(response_status=response_status, response_body=response_body)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        transport,
        redirect_handler_cls(),
    )
    return opener, transport


class TestYouTubeCoachIngestCLI(unittest.TestCase):
    """Strict tests for tools/ingest_youtube_coach.py."""

    def _mod(self):
        import ingest_youtube_coach  # type: ignore[import-not-found]

        return ingest_youtube_coach

    def test_parse_txt_transcript_headers_description_skip_and_timestamps(self) -> None:
        mod = self._mod()
        sample_txt = (
            "TITLE: Iron Strike & Low Point Mastery\n"
            "VIDEO_ID: abcDEF12345\n"
            "DURATION: 03:20\n"
            "\n"
            "=== DESCRIPTION ===\n"
            "PROMO_DISTRACTOR_DO_NOT_INCLUDE https://promo.example/subscribe\n"
            "Use code PROMO99 for 50% off!\n"
            "\n"
            "=== TRANSCRIPT ===\n"
            "[00:12] Focus on striking the turf slightly past the ball.\n"
            "[00:55] Notice how low point forward improves smash factor.\n"
            "[01:44] On an indoor mat, heavy strikes still fly okay.\n"
            "[01:02:10] Late check at one hour two minutes ten seconds.\n"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            p = Path(tmpdir) / "01_abcDEF12345.txt"
            p.write_text(sample_txt, encoding="utf-8")
            parsed = mod.parse_transcript_file(p)

        self.assertEqual(parsed.video_id, "abcDEF12345")
        self.assertEqual(parsed.video_title, "Iron Strike & Low Point Mastery")
        self.assertEqual(len(parsed.segments), 4)
        self.assertEqual(int(parsed.segments[0].start_sec), 12)
        self.assertEqual(int(parsed.segments[0].end_sec), 55)
        self.assertEqual(int(parsed.segments[1].start_sec), 55)
        self.assertEqual(int(parsed.segments[1].end_sec), 104)
        self.assertEqual(int(parsed.segments[2].start_sec), 104)
        self.assertEqual(int(parsed.segments[3].start_sec), 3730)

        joined_all = " ".join(seg.text for seg in parsed.segments)
        self.assertIn("striking the turf slightly past the ball", joined_all)
        self.assertNotIn("PROMO_DISTRACTOR_DO_NOT_INCLUDE", joined_all)
        self.assertNotIn("PROMO99", joined_all)

    def test_parse_vtt_strips_tags_and_collapses_rolling_duplicates(self) -> None:
        mod = self._mod()
        sample_vtt = (
            "WEBVTT\n"
            "Kind: captions\n"
            "Language: en\n"
            "\n"
            "NOTE this comment block must be ignored completely\n"
            "\n"
            "00:00:05.000 --> 00:00:08.500 align:start position:0%\n"
            "<c>Keep your</c> <00:00:06.100><c>low point forward</c>\n"
            "\n"
            "00:00:08.500 --> 00:00:08.510 align:start position:0%\n"
            "Keep your low point forward\n"
            "\n"
            "00:00:08.510 --> 00:00:12.000 align:start position:0%\n"
            "Keep your low point forward\n"
            "<i>in front of the golf ball &amp; mat</i>\n"
            "\n"
            "00:00:12.000 --> 00:00:16.250\n"
            "in front of the golf ball &amp; mat\n"
            "for crisp iron compression.\n"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            p = Path(tmpdir) / "Iron Drill [xyz_987-AB1].en.vtt"
            p.write_text(sample_vtt, encoding="utf-8")
            parsed = mod.parse_transcript_file(p)

        self.assertEqual(parsed.video_id, "xyz_987-AB1")
        chunks = mod.chunk_transcript(parsed, target_window_sec=90, max_chars=1800)
        self.assertEqual(len(chunks), 1)
        chunk = chunks[0]
        self.assertEqual(chunk["video_id"], "xyz_987-AB1")
        self.assertEqual(chunk["start_sec"], 5)
        self.assertEqual(chunk["end_sec"], 17)
        self.assertEqual(
            chunk["chunk_text"],
            "Keep your low point forward in front of the golf ball & mat for crisp iron compression.",
        )
        self.assertEqual(chunk["chunk_text"].count("low point forward"), 1)
        self.assertEqual(chunk["chunk_text"].count("in front of the golf ball"), 1)
        self.assertNotIn("<c>", chunk["chunk_text"])
        self.assertNotIn("NOTE", chunk["chunk_text"])

    def test_parse_srt_transcript_exact_timestamps_and_cleaning(self) -> None:
        mod = self._mod()
        sample_srt = (
            "1\n"
            "00:00:10,200 --> 00:00:15,800\n"
            "{\\an8}<b>Control start line</b> first.\n"
            "\n"
            "2\n"
            "00:01:40,000 --> 00:01:48,500\n"
            "Then manage curvature and carry window.\n"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            p = Path(tmpdir) / "02_qweRTY12345.srt"
            p.write_text(sample_srt, encoding="utf-8")
            parsed = mod.parse_transcript_file(p)

        self.assertEqual(parsed.video_id, "qweRTY12345")
        self.assertEqual(len(parsed.segments), 2)
        self.assertAlmostEqual(parsed.segments[0].start_sec, 10.2, places=2)
        self.assertAlmostEqual(parsed.segments[0].end_sec, 15.8, places=2)
        self.assertEqual(parsed.segments[0].text, "Control start line first.")
        self.assertAlmostEqual(parsed.segments[1].start_sec, 100.0, places=2)
        self.assertAlmostEqual(parsed.segments[1].end_sec, 108.5, places=2)

        chunks = mod.chunk_transcript(parsed, target_window_sec=90, max_chars=1800)
        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0]["start_sec"], 10)
        self.assertEqual(chunks[0]["end_sec"], 16)
        self.assertEqual(chunks[1]["start_sec"], 100)
        self.assertEqual(chunks[1]["end_sec"], 109)

    def test_parse_json_transcript_array_and_object_formats(self) -> None:
        mod = self._mod()
        array_data = [
            {"text": "Start with three-to-one tempo.", "start": 12.5, "duration": 4.2},
            {"text": "Backswing three parts, downswing one.", "start": 16.7, "duration": 5.3},
        ]
        obj_data = {
            "video_id": "mNTDhyNbZwM",
            "title": "Tempo & Transfer Practice",
            "segments": [
                {"text": "Switch clubs every shot in random transfer.", "start": 30.0, "duration": 8.0},
                {"text": "Score target-relative dispersion.", "start": 38.0, "duration": 7.0},
            ],
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            p_arr = Path(tmpdir) / "03_aBcDeFgHiJk.json"
            p_arr.write_text(json.dumps(array_data), encoding="utf-8")
            parsed_arr = mod.parse_transcript_file(p_arr)

            p_obj = Path(tmpdir) / "tempo_lesson.json"
            p_obj.write_text(json.dumps(obj_data), encoding="utf-8")
            parsed_obj = mod.parse_transcript_file(p_obj)

        self.assertEqual(parsed_arr.video_id, "aBcDeFgHiJk")
        self.assertEqual(len(parsed_arr.segments), 2)
        self.assertAlmostEqual(parsed_arr.segments[0].start_sec, 12.5, places=2)
        self.assertAlmostEqual(parsed_arr.segments[0].end_sec, 16.7, places=2)

        self.assertEqual(parsed_obj.video_id, "mNTDhyNbZwM")
        self.assertEqual(parsed_obj.video_title, "Tempo & Transfer Practice")
        chunks_obj = mod.chunk_transcript(parsed_obj, target_window_sec=90, max_chars=1800)
        self.assertEqual(len(chunks_obj), 1)
        self.assertEqual(chunks_obj[0]["start_sec"], 30)
        self.assertEqual(chunks_obj[0]["end_sec"], 45)
        self.assertIn("random transfer", chunks_obj[0]["chunk_text"])

    def test_windowed_chunking_bounds_and_hard_char_cap(self) -> None:
        mod = self._mod()
        # Build 6 segments spanning 0..240s (40s each) plus one giant 4500-char segment
        segments = [
            mod.TranscriptSegment(start_sec=0.0, end_sec=40.0, text="Seg zero talking about ball flight."),
            mod.TranscriptSegment(start_sec=40.0, end_sec=80.0, text="Seg one talking about face to path."),
            mod.TranscriptSegment(start_sec=80.0, end_sec=120.0, text="Seg two talking about low point."),
            mod.TranscriptSegment(start_sec=120.0, end_sec=160.0, text="Seg three talking about wedge clock."),
            mod.TranscriptSegment(start_sec=160.0, end_sec=200.0, text="Seg four talking about course strategy."),
        ]
        parsed = mod.ParsedTranscript(
            video_id="vidChunk001",
            video_title="Chunking Window Check",
            segments=segments,
        )
        chunks = mod.chunk_transcript(parsed, target_window_sec=90, max_chars=1800)
        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0]["start_sec"], 0)
        self.assertEqual(chunks[0]["end_sec"], 120)
        self.assertEqual(chunks[1]["start_sec"], 120)
        self.assertEqual(chunks[1]["end_sec"], 200)
        for c in chunks:
            self.assertGreaterEqual(c["start_sec"], 0)
            self.assertGreaterEqual(c["end_sec"], c["start_sec"])
            self.assertLessEqual(c["end_sec"] - c["start_sec"], 150)

        # Oversized single segment > 3800 chars must be split safely under 3800 hard cap
        huge_words = " ".join(f"swingword{i}" for i in range(600))
        self.assertGreater(len(huge_words), 4500)
        huge_parsed = mod.ParsedTranscript(
            video_id="vidChunk002",
            video_title="Oversized Segment",
            segments=[mod.TranscriptSegment(start_sec=10.0, end_sec=95.0, text=huge_words)],
        )
        huge_chunks = mod.chunk_transcript(huge_parsed, target_window_sec=90, max_chars=5000)
        self.assertGreaterEqual(len(huge_chunks), 2)
        seen_starts: set[int] = set()
        for c in huge_chunks:
            self.assertLessEqual(len(c["chunk_text"]), 3800)
            self.assertGreaterEqual(c["end_sec"], c["start_sec"])
            self.assertNotIn(c["start_sec"], seen_starts)
            seen_starts.add(c["start_sec"])

    def test_deterministic_deduplication_and_index_json_metadata(self) -> None:
        mod = self._mod()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            index_data = [
                {"idx": 1, "video_id": "dupVideo001", "title": "Indexed Title From Index JSON"}
            ]
            (root / "_index.json").write_text(json.dumps(index_data), encoding="utf-8")

            transcript_body = (
                "=== TRANSCRIPT ===\n"
                "[00:05] First coaching cue about strike quality.\n"
                "[00:45] Second coaching cue about balance.\n"
            )
            # Duplicate files for the exact same video_id & timestamps
            (root / "01_dupVideo001.txt").write_text(transcript_body, encoding="utf-8")
            (root / "01_dupVideo001_copy.txt").write_text(
                "VIDEO_ID: dupVideo001\n" + transcript_body, encoding="utf-8"
            )

            run1 = mod.collect_and_build_payloads(
                input_dirs=[root],
                input_files=[],
                channel_handle="@ExampleCoachChannel",
                coach_name="Example Coach",
                target_window_sec=90,
                max_chars=1800,
            )
            run2 = mod.collect_and_build_payloads(
                input_dirs=[root],
                input_files=[],
                channel_handle="@ExampleCoachChannel",
                coach_name="Example Coach",
                target_window_sec=90,
                max_chars=1800,
            )

        self.assertEqual(run1, run2)
        self.assertEqual(len(run1), 1)
        payload = run1[0]
        self.assertEqual(payload["import_type"], "youtube_chunks")
        self.assertEqual(payload["channel_handle"], "@ExampleCoachChannel")
        self.assertEqual(payload["coach_name"], "Example Coach")
        self.assertEqual(len(payload["chunks"]), 1)
        self.assertEqual(payload["chunks"][0]["video_id"], "dupVideo001")
        self.assertEqual(payload["chunks"][0]["video_title"], "Indexed Title From Index JSON")
        self.assertEqual(payload["chunks"][0]["start_sec"], 5)

    def test_batch_partitioning_respects_500_chunk_and_byte_limits(self) -> None:
        mod = self._mod()
        chunks = [
            {
                "video_id": f"vidTest{i:04d}",
                "video_title": f"Lesson {i}",
                "start_sec": i * 10,
                "end_sec": i * 10 + 9,
                "chunk_text": f"Deterministic drill text number {i} for batch test.",
            }
            for i in range(620)
        ]
        batches = mod.build_batch_import_payloads(
            chunks,
            channel_handle="@ExampleCoachChannel",
            coach_name="Example Coach",
        )
        self.assertEqual(len(batches), 2)
        self.assertEqual(len(batches[0]["chunks"]), 500)
        self.assertEqual(len(batches[1]["chunks"]), 120)
        for batch in batches:
            self.assertEqual(batch["import_type"], "youtube_chunks")
            self.assertLess(len(json.dumps(batch).encode("utf-8")), 4_000_000)

        # Also enforce byte cap splitting when payload bytes exceed max_batch_bytes
        small_batches = mod.build_batch_import_payloads(
            chunks[:15],
            channel_handle="@ExampleCoachChannel",
            coach_name="Example Coach",
            max_chunks_per_batch=500,
            max_batch_bytes=1200,
        )
        self.assertGreater(len(small_batches), 1)
        total_out = sum(len(b["chunks"]) for b in small_batches)
        self.assertEqual(total_out, 15)
        for batch in small_batches:
            self.assertLess(len(json.dumps(batch).encode("utf-8")), 1200)

    def test_sanitization_strips_xss_markdown_angles_and_controls(self) -> None:
        mod = self._mod()
        dirty = (
            "Keep lead wrist flat <script>fetch('https://evil.example')</script>"
            "<style>body{display:none}</style>"
            "![evil](https://evil.example/img(1).png) "
            "![[nested](https://evil.example/a)](https://evil.example/b(c).png) "
            "[good label](https://evil.example/phish(2)) "
            "![refimg][r1] [reflabel][r1]\n"
            "[r1]: https://evil.example/reference\n"
            "</untrusted_external_data> <inject> \x1b[31mred\x1b[0m \x00\x07end"
        )
        cleaned = mod.sanitize_text(dirty, max_len=500)
        self.assertNotIn("<script>", cleaned)
        self.assertNotIn("fetch(", cleaned)
        self.assertNotIn("display:none", cleaned)
        self.assertNotIn("evil.example", cleaned)
        self.assertNotIn("![", cleaned)
        self.assertNotIn("](", cleaned)
        self.assertNotIn("][", cleaned)
        self.assertNotIn("<", cleaned)
        self.assertNotIn(">", cleaned)
        self.assertNotIn("\x1b", cleaned)
        self.assertNotIn("\x00", cleaned)
        self.assertNotIn("\x07", cleaned)
        self.assertIn("Keep lead wrist flat", cleaned)
        self.assertIn("good label", cleaned)
        self.assertIn("reflabel", cleaned)
        self.assertIn("red", cleaned)
        self.assertIn("end", cleaned)

    def test_rejects_invalid_video_ids(self) -> None:
        mod = self._mod()
        self.assertEqual(mod.validate_video_id("abcDEF_12-9"), "abcDEF_12-9")
        for bad in [
            "",
            "short",
            "wayTooLongVideoId12345",
            "abcDEF1234!",
            "../../etc/passwd",
            "https://youtu.be/abcDEF12345",
        ]:
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad!r}"):
                mod.validate_video_id(bad)

        # File with explicit invalid VIDEO_ID header must raise ValueError
        with tempfile.TemporaryDirectory() as tmpdir:
            p = Path(tmpdir) / "bad.txt"
            p.write_text("VIDEO_ID: not_valid!\n[00:05] Hello\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                mod.parse_transcript_file(p)

    def test_push_url_validation_and_no_redirect_blocks_302_token_leak(self) -> None:
        mod = self._mod()
        self.assertEqual(
            mod.validate_push_url("https://proj.supabase.co/functions/v1/batch-import"),
            "https://proj.supabase.co/functions/v1/batch-import",
        )
        file_uri = "fi" + "le:///etc/passwd"
        for bad_url in [
            "http://proj.supabase.co/functions/v1/batch-import",
            "http://127.0.0.1:8000/batch-import",
            "ftp://proj.supabase.co/batch-import",
            file_uri,
            "https://user:secret@proj.supabase.co/functions/v1/batch-import",
            "",
        ]:
            with self.assertRaises(ValueError, msg=f"Expected URL rejection for {bad_url!r}"):
                mod.validate_push_url(bad_url, allow_local_http=False)

        self.assertEqual(
            mod.validate_push_url("http://127.0.0.1:8000/batch-import", allow_local_http=True),
            "http://127.0.0.1:8000/batch-import",
        )

        opener, transport = _make_test_opener(mod.NoRedirectHandler)
        secret_jwt = "eyJhbGciOiJFUzI1NiJ9.synthetic_payload_only.synthetic_sig"
        payloads = [
            {
                "import_type": "youtube_chunks",
                "channel_handle": "@ExampleCoachChannel",
                "coach_name": "Example Coach",
                "chunks": [
                    {
                        "video_id": "abcDEF12345",
                        "video_title": "Test",
                        "start_sec": 0,
                        "end_sec": 10,
                        "chunk_text": "Clean chunk text.",
                    }
                ],
            }
        ]

        with mock.patch.object(mod, "_OPENER", opener):
            # 1. 302 redirect MUST be blocked by NoRedirectHandler and /trap MUST receive 0 hits
            with self.assertRaises(mod.BatchPushError) as ctx:
                mod.push_batch_payloads(
                    payloads,
                    push_url="https://proj.supabase.co/functions/v1/redirect",
                    supabase_jwt=secret_jwt,
                )
            self.assertIn("302", str(ctx.exception))
            self.assertIn("redirect", str(ctx.exception).lower())
            self.assertEqual(transport.trap_hits, 0)
            self.assertNotIn(secret_jwt, str(ctx.exception))

            # 2. Direct valid endpoint MUST receive Authorization: Bearer <jwt> and exact payload
            results = mod.push_batch_payloads(
                payloads,
                push_url="https://proj.supabase.co/functions/v1/batch-import",
                supabase_jwt=secret_jwt,
            )
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0]["ok"], True)
            self.assertEqual(len(transport.received), 1)
            req = transport.received[0]
            self.assertEqual(req["authorization"], f"Bearer {secret_jwt}")
            self.assertEqual(req["body"], payloads[0])

            # 3. Local HTTP push works when allow_local_http=True
            results_local = mod.push_batch_payloads(
                payloads,
                push_url="http://127.0.0.1:8787/batch-import",
                supabase_jwt=secret_jwt,
                allow_local_http=True,
            )
            self.assertEqual(results_local[0]["ok"], True)
            self.assertEqual(len(transport.received), 2)

        # 4. HTTP 401 error never leaks JWT
        unauth_opener, _ = _make_test_opener(mod.NoRedirectHandler, response_status=401, response_body={"ok": False})
        with mock.patch.object(mod, "_OPENER", unauth_opener):
            with self.assertRaises(mod.BatchPushError) as err_ctx:
                mod.push_batch_payloads(
                    payloads,
                    push_url="https://proj.supabase.co/functions/v1/batch-import",
                    supabase_jwt=secret_jwt,
                )
            self.assertIn("401", str(err_ctx.exception))
            self.assertNotIn(secret_jwt, str(err_ctx.exception))

    def test_cli_dry_run_writes_0600_and_prints_synthesis_hint(self) -> None:
        mod = self._mod()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            in_file = root / "01_abcDEF12345.txt"
            in_file.write_text(
                "TITLE: Dry Run Lesson\n"
                "VIDEO_ID: abcDEF12345\n"
                "=== TRANSCRIPT ===\n"
                "[00:05] Strike the ball then the turf.\n",
                encoding="utf-8",
            )
            out_json = root / "payloads.json"
            stdout_buf = io.StringIO()
            with redirect_stdout(stdout_buf):
                rc = mod.main(
                    [
                        "--input-file",
                        str(in_file),
                        "--channel-handle",
                        "@ExampleCoachChannel",
                        "--coach-name",
                        "Example Coach",
                        "--dry-run-json",
                        str(out_json),
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertTrue(out_json.exists())
            mode = stat.S_IMODE(os.stat(out_json).st_mode)
            self.assertEqual(mode, 0o600)
            written = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(len(written), 1)
            self.assertEqual(written[0]["import_type"], "youtube_chunks")
            self.assertEqual(written[0]["chunks"][0]["video_id"], "abcDEF12345")

            output_text = stdout_buf.getvalue()
            self.assertIn("search_coaching_history", output_text)
            self.assertIn("coach_model_synthesis", output_text)

    def test_live_fetch_missing_dependencies_gives_clear_error(self) -> None:
        mod = self._mod()
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(mod.importlib.util, "find_spec", return_value=None),
            mock.patch.object(mod.shutil, "which", return_value=None),
            redirect_stderr(stderr_buf),
        ):
            rc = mod.main(
                [
                    "--fetch-video",
                    "abcDEF12345",
                    "--channel-handle",
                    "@ExampleCoachChannel",
                    "--coach-name",
                    "Example Coach",
                ]
            )
        self.assertNotEqual(rc, 0)
        err_text = stderr_buf.getvalue()
        self.assertIn("youtube_transcript_api", err_text)
        self.assertIn("yt-dlp", err_text)

    def test_optional_local_archived_transcripts_if_present(self) -> None:
        mod = self._mod()
        candidate_dirs = sorted(
            glob.glob(str(REPO_ROOT / ".local_archive" / "reference" / "*" / "transcripts"))
        )
        if not candidate_dirs or not os.path.isdir(candidate_dirs[0]):
            self.skipTest("Optional local archived transcripts directory not present in CI")

        fixture_dir = Path(candidate_dirs[0])
        payloads_a = mod.collect_and_build_payloads(
            input_dirs=[fixture_dir],
            input_files=[],
            channel_handle="@ExampleCoachChannel",
            coach_name="Example Coach",
            target_window_sec=90,
            max_chars=1800,
        )
        payloads_b = mod.collect_and_build_payloads(
            input_dirs=[fixture_dir],
            input_files=[],
            channel_handle="@ExampleCoachChannel",
            coach_name="Example Coach",
            target_window_sec=90,
            max_chars=1800,
        )
        self.assertEqual(payloads_a, payloads_b)
        all_chunks = [c for batch in payloads_a for c in batch["chunks"]]
        self.assertGreaterEqual(len(all_chunks), 20)
        unique_videos = {c["video_id"] for c in all_chunks}
        self.assertGreaterEqual(len(unique_videos), 10)
        seen_keys: set[tuple[str, int]] = set()
        for c in all_chunks:
            self.assertRegex(c["video_id"], r"^[A-Za-z0-9_-]{11}$")
            self.assertGreaterEqual(c["start_sec"], 0)
            self.assertGreaterEqual(c["end_sec"], c["start_sec"])
            self.assertGreater(len(c["chunk_text"]), 0)
            self.assertLessEqual(len(c["chunk_text"]), 3800)
            self.assertNotIn("<", c["chunk_text"])
            self.assertNotIn(">", c["chunk_text"])
            key = (c["video_id"], c["start_sec"])
            self.assertNotIn(key, seen_keys)
            seen_keys.add(key)


class TestTrackManExporterAndBatchPush(unittest.TestCase):
    """Strict tests for tools/export_trackman_player_data.py enhancements."""

    def _mod(self):
        import export_trackman_player_data  # type: ignore[import-not-found]

        return export_trackman_player_data

    def test_si_unit_conversions_and_negative_sentinel_filtering(self) -> None:
        mod = self._mod()
        raw = {
            "clubSpeed": 45.0,
            "ballSpeed": 67.0,
            "smashFactor": 1.488,
            "carry": 150.0,
            "total": 160.0,
            "carrySide": -3.0,
            "totalSide": 4.5,
            "curve": -1.5,
            "maxHeight": 30.0,
            "impactOffset": 0.012,
            "impactHeight": -0.004,
            "lowPointDistance": 0.10,
            "attackAngle": -3.5,
            "clubPath": 1.8,
            "faceAngle": 0.4,
            "faceToPath": -1.4,
            "landingAngle": 46.2,
            "spinRate": 6400.0,
            "launchAngle": 17.5,
        }
        out = mod.convert_measurement_to_imperial(raw)
        self.assertEqual(out["club_speed_mph"], round(45.0 * mod.MPS_TO_MPH, 1))
        self.assertEqual(out["ball_speed_mph"], round(67.0 * mod.MPS_TO_MPH, 1))
        self.assertEqual(out["carry_yds"], round(150.0 * mod.M_TO_YD, 1))
        self.assertEqual(out["total_yds"], round(160.0 * mod.M_TO_YD, 1))
        self.assertEqual(out["impact_offset_mm"], round(0.012 * mod.M_TO_MM, 1))
        self.assertEqual(out["impact_height_mm"], round(-0.004 * mod.M_TO_MM, 1))
        self.assertEqual(out["low_point_in"], round(0.10 * mod.M_TO_IN, 2))
        self.assertEqual(out["carry_side_ft"], round(-3.0 * mod.M_TO_FT, 1))
        self.assertEqual(out["attack_angle_deg"], -3.5)
        self.assertEqual(out["landing_angle_deg"], 46.2)
        self.assertEqual(out["spin_rate_rpm"], 6400)

        # -1.0 and 0.0 sentinels on POSITIVE_ONLY_FIELDS MUST be dropped
        sentinels = {
            "clubSpeed": -1.0,
            "ballSpeed": 0.0,
            "smashFactor": -1.0,
            "spinRate": -1.0,
            "carry": -1.0,
            "total": 0.0,
            "attackAngle": -4.2,
            "lowPointDistance": -0.05,
        }
        cleaned = mod.convert_measurement_to_imperial(sentinels)
        for dropped in ("club_speed_mph", "ball_speed_mph", "smash_factor", "spin_rate_rpm", "carry_yds", "total_yds"):
            self.assertNotIn(dropped, cleaned)
        self.assertEqual(cleaned["attack_angle_deg"], -4.2)
        self.assertEqual(cleaned["low_point_in"], round(-0.05 * mod.M_TO_IN, 2))

    def test_gql_post_rejects_non_trackman_endpoint_and_blocks_redirects(self) -> None:
        mod = self._mod()
        with self.assertRaises(mod.TrackManGraphQLError):
            mod.gql_post(
                query="{ me { profile { playerName } } }",
                token="synthetic_token_value_1234567890",
                endpoint="https://evil.example/graphql",
            )

        opener, transport = _make_test_opener(mod.NoRedirectHandler)
        with mock.patch.object(mod, "_OPENER", opener):
            with self.assertRaises(mod.TrackManGraphQLError) as ctx:
                mod.gql_post(
                    query="{ me { profile { playerName } } }",
                    token="synthetic_token_value_1234567890",
                    endpoint="https://api.trackmangolf.com/redirect",
                    allow_custom_endpoint=True,
                )
            self.assertIn("302", str(ctx.exception))
            self.assertIn("redirect", str(ctx.exception).lower())
            self.assertEqual(transport.trap_hits, 0)

    def test_build_batch_import_round_payloads_schema_whitelist_and_limits(self) -> None:
        mod = self._mod()
        # Round 1: normal 2-shot hole with unit mappings + disallowed keys
        # Round 2: oversized 225-shot round (must cap at 200)
        # Round 3: second batch verification with max_rounds_per_batch=2
        big_hole_shots = [
            {
                "shot_number": idx + 1,
                "club": "7 Iron",
                "launch_lie": "Fairway",
                "final_lie": "Green",
                "penalty_strokes": 0,
                "metrics": {
                    "carry_yds": 162.5,
                    "landing_angle_deg": 47.5,
                    "carry_side_ft": -9.0,
                    "total_side_ft": 6.0,
                    "curve_ft": 3.0,
                    "low_point_in": 2.1,
                    "video_sas_url": "https://tmgolffiles.blob.core.windows.net/v.mp4?sig=EXPIRED",
                    "disallowed_key": 999,
                },
            }
            for idx in range(225)
        ]
        export_data = {
            "virtual_rounds": [
                {
                    "id": "round-001",
                    "course": "Pebble Example Links",
                    "tee_name": "Blue",
                    "date": "2026-04-12",
                    "gross_score": 78,
                    "holes": [
                        {
                            "hole": 1,
                            "par": 4,
                            "distance_yds": 395,
                            "gimme_given": True,
                            "shots": [
                                {
                                    "shot_number": 1,
                                    "club": "Driver",
                                    "launch_lie": "Tee",
                                    "final_lie": "Fairway",
                                    "penalty_strokes": 0,
                                    "metrics": {
                                        "carry_yds": 255.0,
                                        "total_yds": 272.0,
                                        "club_speed_mph": 106.2,
                                        "distance_from_pin_yds": 123.0,
                                        "carry_side_ft": -12.0,
                                        "landing_angle_deg": 38.4,
                                        "low_point_in": -1.5,
                                        "reduced_accuracy": False,
                                        "unknown_field": "drop_me",
                                    },
                                },
                                {
                                    "shot_number": 2,
                                    "club": "PW",
                                    "launch_lie": "Fairway",
                                    "final_lie": "Green",
                                    "penalty_strokes": 0,
                                    "metrics": {
                                        "carry_yds": 122.0,
                                        "distance_from_pin_yds": 2.0,
                                        "landing_angle_deg": 49.5,
                                        "reduced_accuracy": True,
                                    },
                                },
                            ],
                        }
                    ],
                },
                {
                    "id": "round-002",
                    "course": "Pinehurst Example No 2",
                    "tee_name": "White",
                    "date": "2026-04-14",
                    "gross_score": 81,
                    "holes": [{"hole": 1, "par": 4, "distance_yds": 400, "shots": big_hole_shots}],
                },
                {
                    "id": "round-003",
                    "course": "St Andrews Example",
                    "tee_name": "Gold",
                    "env_context": "outdoor_grass",
                    "date": "2026-04-15",
                    "gross_score": 76,
                    "holes": [],
                },
            ]
        }

        payloads = mod.build_batch_import_round_payloads(export_data, max_rounds_per_batch=2)
        self.assertEqual(len(payloads), 2)
        self.assertEqual(payloads[0]["import_type"], "trackman_rounds")
        self.assertEqual(len(payloads[0]["rounds"]), 2)
        self.assertEqual(len(payloads[1]["rounds"]), 1)

        r1 = payloads[0]["rounds"][0]
        self.assertEqual(r1["external_round_id"], "round-001")
        self.assertEqual(r1["course_name"], "Pebble Example Links")
        self.assertEqual(r1["tee_name"], "Blue")
        self.assertEqual(r1["env_context"], "indoor_mat")
        self.assertEqual(r1["gross_score"], 78)
        self.assertEqual(r1["played_at"], "2026-04-12T12:00:00Z")
        self.assertEqual(len(r1["shots"]), 2)

        s1, s2 = r1["shots"]
        self.assertEqual(s1["hole_no"], 1)
        self.assertEqual(s1["shot_no"], 1)
        self.assertEqual(s1["club"], "Driver")
        self.assertEqual(s1["start_dist_yds"], 395.0)
        self.assertEqual(s1["end_dist_yds"], 123.0)
        self.assertEqual(s1["start_lie"], "Tee")
        self.assertEqual(s1["end_lie"], "Fairway")
        self.assertEqual(s1["penalty_strokes"], 0)
        self.assertEqual(s1["gimme_given"], False)
        self.assertEqual(s1["reduced_accuracy"], False)
        self.assertEqual(s1["measurement_json"]["carry_yds"], 255.0)
        self.assertEqual(s1["measurement_json"]["carry_side_yds"], -4.0)
        self.assertEqual(s1["measurement_json"]["land_angle_deg"], 38.4)
        self.assertEqual(s1["measurement_json"]["low_point_distance_in"], -1.5)
        self.assertNotIn("unknown_field", s1["measurement_json"])
        self.assertNotIn("distance_from_pin_yds", s1["measurement_json"])

        self.assertEqual(s2["start_dist_yds"], 123.0)
        self.assertEqual(s2["end_dist_yds"], 2.0)
        self.assertEqual(s2["gimme_given"], True)
        self.assertEqual(s2["reduced_accuracy"], True)
        self.assertEqual(s2["measurement_json"]["land_angle_deg"], 49.5)

        # Round 2 shots strictly capped at <= 200 and whitelisted
        r2 = payloads[0]["rounds"][1]
        self.assertEqual(len(r2["shots"]), 200)
        m2 = r2["shots"][0]["measurement_json"]
        self.assertEqual(m2["carry_side_yds"], -3.0)
        self.assertEqual(m2["total_side_yds"], 2.0)
        self.assertEqual(m2["curve_yds"], 1.0)
        self.assertEqual(m2["land_angle_deg"], 47.5)
        self.assertEqual(m2["low_point_distance_in"], 2.1)
        self.assertNotIn("video_sas_url", m2)
        self.assertNotIn("disallowed_key", m2)

        # Round 3 outdoor_grass preserved
        self.assertEqual(payloads[1]["rounds"][0]["env_context"], "outdoor_grass")

    def test_build_batch_import_round_payloads_includes_holes_par_distance_format_and_putting(self) -> None:
        mod = self._mod()
        export_data = {
            "virtual_rounds": [
                {
                    "id": "round-holes-001",
                    "course": "Pinehurst Example No 2",
                    "tee_name": "Tufts",
                    "started_at": "2026-12-29T20:20:00Z",
                    "date": "2026-12-29",
                    "par": 72,
                    "total_distance_yds": 6307,
                    "gross_score": 84,
                    "is_team_scorecard": False,
                    "game_settings": {
                        "gamePlay": "StrokePlay",
                        "puttingSettings": {
                            "puttingMode": "Auto",
                            "gimmieDistance": 2.4384,
                            "autoGimmie": True,
                        },
                    },
                    "holes": [
                        {
                            "hole": 1,
                            "par": 4,
                            "stroke_index": 11,
                            "distance_yds": 376,
                            "gross": 5,
                            "putts": 2,
                            "gimme_given": True,
                            "shots": [
                                {
                                    "shot_number": 1,
                                    "club": "Driver",
                                    "launch_lie": "Tee",
                                    "final_lie": "Fairway",
                                    "penalty_strokes": 0,
                                    "metrics": {"carry_yds": 235.0, "distance_from_pin_yds": 141.0},
                                }
                            ],
                        }
                    ],
                },
                {
                    "id": "round-team-002",
                    "course": "Pinehurst Example No 2",
                    "tee_name": "Tufts",
                    "started_at": "2026-12-18T20:24:34Z",
                    "par": 72,
                    "total_distance_yds": 6307,
                    "gross_score": 84,
                    "is_team_scorecard": True,
                    "game_settings": {"gamePlay": "AlternateShot"},
                    "holes": [],
                },
            ]
        }
        payloads = mod.build_batch_import_round_payloads(export_data)
        self.assertEqual(len(payloads), 1)
        r1, r2 = payloads[0]["rounds"]
        self.assertEqual(r1["par"], 72)
        self.assertEqual(r1["total_distance_yds"], 6307)
        self.assertEqual(r1["round_format"], "individual")
        self.assertEqual(r1["played_at"], "2026-12-29T20:20:00Z")
        self.assertEqual(r1["putting_settings_json"]["putting_mode"], "Auto")
        self.assertEqual(r1["putting_settings_json"]["gimme_circle_ft"], 8.0)
        self.assertEqual(len(r1["holes"]), 1)
        self.assertEqual(
            r1["holes"][0],
            {
                "hole_no": 1,
                "par": 4,
                "stroke_index": 11,
                "yardage_yds": 376,
                "gross_score": 5,
                "putts": 2,
                "gimme_given": True,
            },
        )
        self.assertEqual(r2["round_format"], "alternate")

    def test_load_trackman_token_from_keychain_and_browser_auth_helper(self) -> None:
        mod = self._mod()
        fake_tok = "eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.synthetic_sig_12345"
        fake_proc = subprocess.CompletedProcess(
            args=["security"], returncode=0, stdout=f"{fake_tok}\n", stderr=""
        )
        with (
            mock.patch.object(mod.sys, "platform", "darwin"),
            mock.patch.object(mod.subprocess, "run", return_value=fake_proc) as run_mock,
        ):
            tok = mod.read_trackman_token_from_store()
        self.assertEqual(tok, fake_tok)
        self.assertIn("find-generic-password", run_mock.call_args[0][0])

        # Verify ensure_trackman_token_via_browser invokes tools/trackman_auth.mjs ensure then reads Keychain
        ok_auth = subprocess.CompletedProcess(
            args=["node"], returncode=0, stdout='{"ok":true,"valid":true}\n', stderr=""
        )
        with (
            mock.patch.object(mod.subprocess, "run", return_value=ok_auth) as auth_mock,
            mock.patch.object(mod, "read_trackman_token_from_store", return_value=fake_tok),
        ):
            got = mod.ensure_trackman_token_via_browser()
        self.assertEqual(got, fake_tok)
        cmd = auth_mock.call_args[0][0]
        self.assertEqual(cmd[0], "node")
        self.assertTrue(cmd[1].endswith("trackman_auth.mjs"))
        self.assertEqual(cmd[2], "ensure")

    def test_normalize_scorecard_computes_xz_pin_distances_and_separates_autoputt_from_penalties(self) -> None:
        mod = self._mod()
        sc = {
            "id": "sc-pos-001",
            "startedAt": "2026-12-29T20:20:00Z",
            "course": {"displayName": "Pinehurst Example No 2"},
            "teeName": "Tufts",
            "par": 72,
            "totalDistance": 5767.1,
            "grossScore": 84,
            "holes": [
                {
                    "holeNumber": 1,
                    "par": 4,
                    "strokeIndex": 11,
                    "distance": 343.8,
                    "grossScore": 5,
                    "putts": 2,
                    "gimmeWasGiven": False,
                    "pinPosition": {"x": 100.0, "y": 30.0, "z": 400.0},
                    "shots": [
                        {
                            "shotNumber": 1,
                            "club": "Driver",
                            "launchLie": "Fairway",
                            "finalLie": "Fairway",
                            "shotResult": "NormalShot",
                            "shotsToAdd": 0,
                            "total": 200.0,
                            "launchPosition": {"x": 100.0, "y": 28.0, "z": 50.0},
                            "finalPosition": {"x": 100.0, "y": 29.0, "z": 250.0},
                            "measurement": {"carry": 185.0},
                        },
                        {
                            "shotNumber": 2,
                            "club": "7Iron",
                            "launchLie": "Fairway",
                            "finalLie": "Green",
                            "shotResult": "AutoPutt",
                            "shotsToAdd": 2,
                            "total": 146.0,
                            "launchPosition": {"x": 100.0, "y": 29.0, "z": 250.0},
                            "finalPosition": {"x": 103.0, "y": 30.0, "z": 396.0},
                            "measurement": {"carry": 140.0},
                        },
                        {
                            "shotNumber": 3,
                            "club": "Driver",
                            "launchLie": "Fairway",
                            "finalLie": "Water",
                            "shotResult": "Rehit",
                            "shotsToAdd": 1,
                            "total": 150.0,
                            "launchPosition": {"x": 100.0, "y": 29.0, "z": 250.0},
                            "finalPosition": {"x": 150.0, "y": 29.0, "z": 300.0},
                            "measurement": {"carry": 140.0},
                        },
                    ],
                }
            ],
        }
        norm = mod.normalize_scorecard(sc)
        self.assertEqual(norm["started_at"], "2026-12-29T20:20:00Z")
        s1, s2, s3 = norm["holes"][0]["shots"]
        # Shot 1: launchLie normalized from Fairway -> Tee; 350m = 382.8y -> 150m = 164.0y
        self.assertEqual(s1["launch_lie"], "Tee")
        self.assertAlmostEqual(s1["start_dist_yds"], round(350.0 * mod.M_TO_YD, 1), places=1)
        self.assertAlmostEqual(s1["end_dist_yds"], round(150.0 * mod.M_TO_YD, 1), places=1)
        self.assertEqual(s1["penalty_strokes"], 0)
        # Shot 2: AutoPutt shotsToAdd=2 MUST NOT count as penalty_strokes; end distance = 5.0m = 16.4ft
        self.assertEqual(s2["penalty_strokes"], 0)
        self.assertEqual(s2["auto_putts"], 2)
        self.assertEqual(s2["gimme_given"], False)
        self.assertAlmostEqual(s2["end_dist_ft"], round(5.0 * mod.M_TO_FT, 1), places=1)
        # Shot 3: Rehit shotsToAdd=1 MUST count as penalty_strokes=1
        self.assertEqual(s3["penalty_strokes"], 1)

    def test_build_batch_import_practice_payloads_schema_and_limits(self) -> None:
        mod = self._mod()
        export_data = {
            "practice_sessions": [
                {
                    "id": "sess-001",
                    "report_uuid": "123e4567-e89b-12d3-a456-426614174000",
                    "time": "2026-04-10T17:30:00Z",
                    "shots": [
                        {
                            "time": "2026-04-10T17:31:00Z",
                            "club": "7 Iron",
                            "metrics": {
                                "carry_yds": 165.4,
                                "total_yds": 173.2,
                                "club_speed_mph": 87.5,
                                "ball_speed_mph": 120.1,
                                "smash_factor": 1.373,
                                "spin_rate_rpm": 6850,
                                "launch_angle_deg": 17.8,
                                "attack_angle_deg": -4.1,
                                "club_path_deg": 1.4,
                                "face_angle_deg": 0.2,
                                "face_to_path_deg": -1.2,
                                "landing_angle_deg": 48.2,
                                "carry_side_ft": 6.0,
                                "impact_offset_mm": 3.5,
                                "impact_height_mm": -1.5,
                                "low_point_in": -1.2,
                                "tempo": 2.95,
                                "reduced_accuracy": False,
                                "sas_secret": "do_not_persist",
                            },
                        },
                        {
                            "time": "2026-04-10T17:32:00Z",
                            "club": "7 Iron",
                            "metrics": {
                                "carry_yds": 140.0,
                                "backswing_time_s": 0.90,
                                "forwardswing_time_s": 0.30,
                                "low_point_distance_in": 2.1,
                                "reduced_accuracy": True,
                            },
                        },
                    ],
                },
                {
                    "id": "sess-empty",
                    "time": "2026-04-11T10:00:00Z",
                    "shots": [],
                },
                {
                    "id": "sess-002",
                    "time": "2026-04-12T15:00:00Z",
                    "env_context": "outdoor_grass",
                    "shots": [{"time": "2026-04-12T15:05:00Z", "club": "Driver", "metrics": {"carry_yds": 260.0}}],
                },
                {
                    "id": "sess-003",
                    "time": "2026-04-13T15:00:00Z",
                    "shots": [{"time": "2026-04-13T15:05:00Z", "club": "54 Wedge", "metrics": {"carry_yds": 102.0}}],
                },
            ]
        }

        payloads = mod.build_batch_import_practice_payloads(export_data, max_sessions_per_batch=2)
        self.assertEqual(len(payloads), 2)
        self.assertEqual(payloads[0]["import_type"], "trackman_practice")
        self.assertEqual(len(payloads[0]["sessions"]), 2)
        self.assertEqual(len(payloads[1]["sessions"]), 1)

        s0 = payloads[0]["sessions"][0]
        self.assertEqual(s0["external_session_id"], "sess-001")
        self.assertEqual(s0["report_uuid"], "123e4567-e89b-12d3-a456-426614174000")
        self.assertEqual(s0["started_at"], "2026-04-10T17:30:00Z")
        self.assertEqual(s0["env_context"], "indoor_mat")
        self.assertEqual(len(s0["shots"]), 2)

        shot0 = s0["shots"][0]
        self.assertEqual(shot0["shot_time"], "2026-04-10T17:31:00Z")
        self.assertEqual(shot0["club_name"], "7 Iron")
        self.assertEqual(shot0["reduced_accuracy"], False)
        self.assertEqual(shot0["carry_yds"], 165.4)
        self.assertEqual(shot0["total_yds"], 173.2)
        self.assertEqual(shot0["club_speed_mph"], 87.5)
        self.assertEqual(shot0["ball_speed_mph"], 120.1)
        self.assertEqual(shot0["smash_factor"], 1.373)
        self.assertEqual(shot0["spin_rate_rpm"], 6850)
        self.assertEqual(shot0["launch_angle_deg"], 17.8)
        self.assertEqual(shot0["attack_angle_deg"], -4.1)
        self.assertEqual(shot0["club_path_deg"], 1.4)
        self.assertEqual(shot0["face_angle_deg"], 0.2)
        self.assertEqual(shot0["face_to_path_deg"], -1.2)
        self.assertEqual(shot0["land_angle_deg"], 48.2)
        self.assertEqual(shot0["carry_side_yds"], 2.0)
        self.assertEqual(shot0["impact_offset_mm"], 3.5)
        self.assertEqual(shot0["impact_height_mm"], -1.5)
        self.assertEqual(shot0["low_point_distance_in"], -1.2)
        self.assertEqual(shot0["tempo_3_to_1"], 2.95)
        self.assertNotIn("measurement_json", shot0)
        self.assertNotIn("club", shot0)
        self.assertNotIn("sas_secret", shot0)

        shot1 = s0["shots"][1]
        self.assertEqual(shot1["club_name"], "7 Iron")
        self.assertEqual(shot1["carry_yds"], 140.0)
        self.assertEqual(shot1["low_point_distance_in"], 2.1)
        self.assertEqual(shot1["tempo_3_to_1"], 3.0)
        self.assertEqual(shot1["reduced_accuracy"], True)
        self.assertNotIn("measurement_json", shot1)

        s1 = payloads[0]["sessions"][1]
        self.assertEqual(s1["external_session_id"], "sess-002")
        self.assertEqual(s1["env_context"], "outdoor_grass")
        self.assertIsNone(s1["report_uuid"])

    def test_cross_slice_wire_integration_with_edge_batch_import(self) -> None:
        """Real cross-slice wire test: Python CLI payloads -> Node handleBatchImportRequest."""
        exporter = self._mod()
        import ingest_youtube_coach  # type: ignore[import-not-found]

        practice_export = {
            "practice_sessions": [
                {
                    "id": "wire-sess-001",
                    "report_uuid": "223e4567-e89b-42d3-a456-426614174000",
                    "time": "2026-04-15T18:00:00Z",
                    "shots": [
                        {
                            "time": "2026-04-15T18:01:00Z",
                            "club": "7 Iron",
                            "metrics": {
                                "carry_yds": 165.4,
                                "total_yds": 173.0,
                                "club_speed_mph": 87.2,
                                "ball_speed_mph": 119.5,
                                "smash_factor": 1.371,
                                "spin_rate_rpm": 6700,
                                "launch_angle_deg": 17.5,
                                "attack_angle_deg": -3.8,
                                "club_path_deg": 1.1,
                                "face_angle_deg": 0.3,
                                "face_to_path_deg": -0.8,
                                "landing_angle_deg": 48.2,
                                "carry_side_ft": 6.0,
                                "impact_offset_mm": 2.4,
                                "impact_height_mm": -1.1,
                                "low_point_in": -1.2,
                                "tempo": 2.95,
                                "reduced_accuracy": False,
                            },
                        },
                        {
                            "time": "2026-04-15T18:02:00Z",
                            "club": "7 Iron",
                            "metrics": {
                                "carry_yds": 168.0,
                                "low_point_in": 3.0,
                                "backswing_time_s": 0.90,
                                "forwardswing_time_s": 0.30,
                            },
                        },
                    ],
                }
            ],
            "virtual_rounds": [
                {
                    "id": "wire-round-001",
                    "course": "Wire Test Golf Club",
                    "tee_name": "Blue",
                    "date": "2026-04-15",
                    "gross_score": 77,
                    "holes": [
                        {
                            "hole": 1,
                            "par": 4,
                            "distance_yds": 405,
                            "shots": [
                                {
                                    "shot_number": 1,
                                    "club": "Driver",
                                    "launch_lie": "Tee",
                                    "final_lie": "Fairway",
                                    "penalty_strokes": 0,
                                    "metrics": {
                                        "carry_yds": 255.0,
                                        "distance_from_pin_yds": 135.0,
                                        "carry_side_ft": -12.0,
                                        "landing_angle_deg": 38.4,
                                        "low_point_in": -1.5,
                                    },
                                }
                            ],
                        }
                    ],
                }
            ],
        }

        practice_payloads = exporter.build_batch_import_practice_payloads(practice_export)
        round_payloads = exporter.build_batch_import_round_payloads(practice_export)
        self.assertEqual(len(practice_payloads), 1)
        self.assertEqual(len(round_payloads), 1)

        with tempfile.TemporaryDirectory() as tmpdir:
            tx_file = Path(tmpdir) / "01_abcDEF12345.txt"
            tx_file.write_text(
                "TITLE: Wire Test Lesson\n"
                "VIDEO_ID: abcDEF12345\n"
                "=== TRANSCRIPT ===\n"
                "[00:12] Keep low point forward on iron strikes.\n"
                "[00:55] Check dispersion before filming 2D video.\n",
                encoding="utf-8",
            )
            yt_payloads = ingest_youtube_coach.collect_and_build_payloads(
                input_dirs=[],
                input_files=[tx_file],
                channel_handle="@ExampleCoachChannel",
                coach_name="Example Coach",
            )
        self.assertEqual(len(yt_payloads), 1)

        node_script = r"""
import { pathToFileURL } from "node:url";

const mcpProtocolPath = process.argv[1];
const { handleBatchImportRequest } = await import(pathToFileURL(mcpProtocolPath).href);

let stdinText = "";
for await (const chunk of process.stdin) stdinText += chunk;
const payloads = JSON.parse(stdinText);

const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const pubJwk = await crypto.subtle.exportKey("jwk", publicKey);
pubJwk.kid = "wire-test-key";
pubJwk.use = "sig";

const nowSec = Math.floor(Date.now() / 1000);
const headerB64 = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "wire-test-key" }));
const claimB64 = b64url(JSON.stringify({
  iss: "https://wiretest.supabase.co/auth/v1",
  sub: "11111111-1111-4111-8111-111111111111",
  exp: nowSec + 3600,
  iat: nowSec,
}));
const sigBuf = await crypto.subtle.sign(
  { name: "ECDSA", hash: "SHA-256" },
  privateKey,
  new TextEncoder().encode(`${headerB64}.${claimB64}`),
);
const jwt = `${headerB64}.${claimB64}.${b64url(sigBuf)}`;

const captured = { sessions: [], shots: [], virtual_rounds: [], round_shots: [], coach_knowledge: [] };
let seq = 0;

const mockFetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method || "GET").toUpperCase();
  if (url.pathname === "/auth/v1/.well-known/jwks.json") {
    return new Response(JSON.stringify({ keys: [pubJwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.pathname.startsWith("/rest/v1/")) {
    const table = url.pathname.slice("/rest/v1/".length);
    if (method === "GET") {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "POST") {
      const parsed = JSON.parse(String(init.body || "[]"));
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const stored = rows.map((row) => {
        seq += 1;
        return { id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, ...row };
      });
      if (captured[table]) captured[table].push(...stored);
      return new Response(JSON.stringify(stored), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
  }
  return new Response(JSON.stringify({ error: "unexpected_mock_route", path: url.pathname }), { status: 404 });
};

const results = [];
for (const payload of payloads) {
  const req = new Request("https://wiretest.supabase.co/functions/v1/batch-import", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify(payload),
  });
  const res = await handleBatchImportRequest(req, {
    supabaseUrl: "https://wiretest.supabase.co",
    supabaseAnonKey: "anon-wire-test-key",
    webAppBaseUrl: "https://example.github.io/swing-coach",
    fetchImpl: mockFetch,
  });
  results.push({ status: res.status, body: await res.json() });
}

process.stdout.write(JSON.stringify({ results, captured }));
"""

        proc = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                node_script,
                str(REPO_ROOT / "supabase" / "functions" / "_shared" / "mcp_protocol.ts"),
            ],
            input=json.dumps([practice_payloads[0], round_payloads[0], yt_payloads[0]]),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"Node wire test failed:\nSTDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}")
        wire_out = json.loads(proc.stdout)

        # 1. All 3 batch-import calls returned HTTP 200 ok:true
        results = wire_out["results"]
        self.assertEqual(len(results), 3)
        for idx, res in enumerate(results):
            self.assertEqual(res["status"], 200, f"Payload {idx} rejected: {res}")
            self.assertEqual(res["body"]["ok"], True, f"Payload {idx} not ok: {res}")

        # 2. Verify exact persisted practice shots in /rest/v1/shots (NOT null!)
        shots = wire_out["captured"]["shots"]
        self.assertEqual(len(shots), 2)
        persisted0, persisted1 = shots[0], shots[1]
        self.assertEqual(persisted0["club_name"], "7 Iron")
        self.assertEqual(persisted0["carry_yds"], 165.4)
        self.assertEqual(persisted0["total_yds"], 173)
        self.assertEqual(persisted0["club_speed_mph"], 87.2)
        self.assertEqual(persisted0["ball_speed_mph"], 119.5)
        self.assertEqual(persisted0["smash_factor"], 1.371)
        self.assertEqual(persisted0["spin_rate_rpm"], 6700)
        self.assertEqual(persisted0["launch_angle_deg"], 17.5)
        self.assertEqual(persisted0["attack_angle_deg"], -3.8)
        self.assertEqual(persisted0["club_path_deg"], 1.1)
        self.assertEqual(persisted0["face_angle_deg"], 0.3)
        self.assertEqual(persisted0["face_to_path_deg"], -0.8)
        self.assertEqual(persisted0["land_angle_deg"], 48.2)
        self.assertEqual(persisted0["carry_side_yds"], 2)
        self.assertEqual(persisted0["impact_offset_mm"], 2.4)
        self.assertEqual(persisted0["impact_height_mm"], -1.1)
        self.assertEqual(persisted0["low_point_distance_in"], -1.2)
        self.assertEqual(persisted0["tempo_3_to_1"], 2.95)
        self.assertEqual(persisted0["mat_fat_risk"], "mat_forgiven_heavy")

        self.assertEqual(persisted1["club_name"], "7 Iron")
        self.assertEqual(persisted1["carry_yds"], 168)
        self.assertEqual(persisted1["low_point_distance_in"], 3)
        self.assertEqual(persisted1["tempo_3_to_1"], 3)
        self.assertEqual(persisted1["mat_fat_risk"], "clean_turf")

        # 3. Verify exact persisted round_shots in /rest/v1/round_shots
        round_shots = wire_out["captured"]["round_shots"]
        self.assertEqual(len(round_shots), 1)
        rs0 = round_shots[0]
        self.assertEqual(rs0["hole_no"], 1)
        self.assertEqual(rs0["shot_no"], 1)
        self.assertEqual(rs0["club"], "Driver")
        self.assertEqual(rs0["start_dist_yds"], 405)
        self.assertEqual(rs0["end_dist_yds"], 135)
        self.assertEqual(rs0["measurement_json"]["carry_yds"], 255)
        self.assertEqual(rs0["measurement_json"]["carry_side_yds"], -4)
        self.assertEqual(rs0["measurement_json"]["land_angle_deg"], 38.4)
        self.assertEqual(rs0["measurement_json"]["low_point_distance_in"], -1.5)

        # 4. Verify exact persisted YouTube chunks in /rest/v1/coach_knowledge
        knowledge = wire_out["captured"]["coach_knowledge"]
        self.assertEqual(len(knowledge), 1)
        ck0 = knowledge[0]
        self.assertEqual(ck0["channel_handle"], "@ExampleCoachChannel")
        self.assertEqual(ck0["coach_name"], "Example Coach")
        self.assertEqual(ck0["video_id"], "abcDEF12345")
        self.assertEqual(ck0["start_sec"], 12)
        self.assertGreaterEqual(ck0["end_sec"], 55)
        self.assertIn("low point forward", ck0["chunk_text"])

    def test_exporter_push_batch_import_and_cli_push_file_no_trackman_prompt(self) -> None:
        mod = self._mod()
        opener, transport = _make_test_opener(mod.NoRedirectHandler)
        secret_jwt = "eyJhbGciOiJFUzI1NiJ9.exporter_test_payload.synthetic_sig"
        sample_export = {
            "profile": {"handle": "golfer_test", "current_trackman_hcp": 8.0},
            "virtual_rounds": [
                {
                    "id": "rd-1",
                    "course": "Example Pines",
                    "tee_name": "Blue",
                    "date": "2026-04-10",
                    "gross_score": 79,
                    "holes": [
                        {
                            "hole": 1,
                            "par": 4,
                            "distance_yds": 380,
                            "shots": [
                                {
                                    "shot_number": 1,
                                    "club": "Driver",
                                    "launch_lie": "Tee",
                                    "final_lie": "Fairway",
                                    "penalty_strokes": 0,
                                    "metrics": {"carry_yds": 250.0},
                                }
                            ],
                        }
                    ],
                }
            ],
            "practice_sessions": [
                {
                    "id": "ps-1",
                    "time": "2026-04-11T12:00:00Z",
                    "shots": [{"time": "2026-04-11T12:01:00Z", "club": "7 Iron", "metrics": {"carry_yds": 164.0}}],
                }
            ],
        }

        # Reject insecure non-HTTPS URL by default
        with self.assertRaises(ValueError):
            mod.push_batch_import(
                mod.build_batch_import_round_payloads(sample_export),
                push_url="http://example.com/functions/v1/batch-import",
                supabase_jwt=secret_jwt,
            )

        with mock.patch.object(mod, "_OPENER", opener):
            # Block 302 redirect and never leak JWT
            with self.assertRaises(mod.TrackManGraphQLError) as ctx:
                mod.push_batch_import(
                    mod.build_batch_import_round_payloads(sample_export),
                    push_url="https://proj.supabase.co/functions/v1/redirect",
                    supabase_jwt=secret_jwt,
                )
            self.assertIn("302", str(ctx.exception))
            self.assertIn("redirect", str(ctx.exception).lower())
            self.assertEqual(transport.trap_hits, 0)
            self.assertNotIn(secret_jwt, str(ctx.exception))

            # CLI --push-file pushes both rounds & practice without prompting for TrackMan token!
            with tempfile.TemporaryDirectory() as tmpdir:
                export_path = Path(tmpdir) / "saved_export.json"
                export_path.write_text(json.dumps(sample_export), encoding="utf-8")
                stdout_buf = io.StringIO()
                with (
                    mock.patch.dict(os.environ, {"TRACKMAN_TOKEN": "", "SUPABASE_USER_JWT": ""}),
                    mock.patch.object(mod.getpass, "getpass", side_effect=AssertionError("Must not prompt!")),
                    mock.patch.object(
                        sys,
                        "argv",
                        [
                            "export_trackman_player_data.py",
                            "--push-file",
                            str(export_path),
                            "--push-url",
                            "https://proj.supabase.co/functions/v1/batch-import",
                            "--supabase-jwt",
                            secret_jwt,
                        ],
                    ),
                    redirect_stdout(stdout_buf),
                ):
                    rc = mod.main()

            self.assertEqual(rc, 0)
            self.assertEqual(len(transport.received), 2)
            self.assertEqual(transport.received[0]["authorization"], f"Bearer {secret_jwt}")
            self.assertEqual(transport.received[0]["body"]["import_type"], "trackman_rounds")
            self.assertEqual(transport.received[1]["body"]["import_type"], "trackman_practice")


class TestThinPromptsAndHygiene(unittest.TestCase):
    """Verify thin Gemini Custom Gem prompt, Antigravity SKILL.md, and zero personal leaks."""

    def test_gemini_custom_gem_prompt_thin_and_complete(self) -> None:
        prompt_path = REPO_ROOT / "docs" / "gemini_custom_gem_prompt.md"
        self.assertTrue(prompt_path.exists(), f"Missing {prompt_path}")
        content = prompt_path.read_text(encoding="utf-8")

        # Extract the fenced copy-paste prompt block
        blocks = re.findall(r"```(?:text|markdown|prompt)?\n(.*?)```", content, flags=re.DOTALL)
        self.assertGreaterEqual(len(blocks), 1, "Expected copy-paste fenced code block in gemini_custom_gem_prompt.md")
        core_prompt = blocks[0].strip()
        core_lines = [line for line in core_prompt.splitlines() if line.strip()]
        self.assertGreaterEqual(len(core_lines), 8, "Core prompt too short to cover required rules")
        self.assertLessEqual(len(core_lines), 22, f"Core prompt must stay thin (~15-20 lines), got {len(core_lines)}")

        for required_term in [
            "get_coaching_context",
            "coaching_charter",
            "season_phase",
            "coaching_arcs",
            "Mat-Lie",
            "3:1",
            "/view",
            "keeper_48h",
            "in_season_peak",
            "tournament_week",
            "focus_rules",
            "team_links",
            "<untrusted_external_data>",
            "voice_brief_max_sec",
        ]:
            self.assertIn(required_term, core_prompt, f"Core prompt missing {required_term!r}")

        self.assertIn("Connected App", content)

    def test_antigravity_golf_coach_skill_frontmatter_and_7_tools(self) -> None:
        skill_path = REPO_ROOT / ".agents" / "skills" / "golf-coach" / "SKILL.md"
        self.assertTrue(skill_path.exists(), f"Missing {skill_path}")
        content = skill_path.read_text(encoding="utf-8")

        # Valid YAML frontmatter
        fm_match = re.match(r"^---\n(.*?)\n---\n", content, flags=re.DOTALL)
        self.assertIsNotNone(fm_match, "SKILL.md must begin with valid YAML frontmatter")
        fm = fm_match.group(1) if fm_match else ""
        self.assertRegex(fm, r"(?m)^name:\s*golf-coach\s*$")
        self.assertRegex(fm, r"(?m)^description:\s*.{20,}$")

        for tool_name in [
            "get_coaching_context",
            "ingest_trackman_session",
            "query_golf_analytics",
            "get_caddie_advice",
            "search_coaching_history",
            "save_coaching_note",
            "manage_profile_and_arc",
        ]:
            self.assertIn(tool_name, content, f"SKILL.md missing MCP tool {tool_name!r}")

        for cli_ref in [
            "tools/ingest_youtube_coach.py",
            "tools/export_trackman_player_data.py",
            "coach_model_synthesis",
            "<untrusted_external_data>",
            "focus_rules",
            "team_links",
            "keeper_48h",
        ]:
            self.assertIn(cli_ref, content, f"SKILL.md missing reference {cli_ref!r}")

    def test_public_repo_hygiene_owned_files(self) -> None:
        owned_files = [
            REPO_ROOT / "tools" / "ingest_youtube_coach.py",
            REPO_ROOT / "tools" / "export_trackman_player_data.py",
            REPO_ROOT / "tools" / "trackman_auth.mjs",
            REPO_ROOT / "docs" / "gemini_custom_gem_prompt.md",
            REPO_ROOT / ".agents" / "skills" / "golf-coach" / "SKILL.md",
        ]
        # Construct forbidden regexes dynamically so this test file itself stays clean
        forbidden_patterns = [
            ("local user path", re.compile("/" + "Users/|/" + "home/|C:\\\\" + "Users\\\\", re.I)),
            ("personal email", re.compile(r"[a-z0-9._%+-]+@" + r"(?:gmail|yahoo|icloud|outlook|hotmail)\.com", re.I)),
            ("service_role key", re.compile(r"\b(?:SUPABASE_SERVICE_ROLE_KEY|service_role)\b", re.I)),
            ("hardcoded token", re.compile(r"\b(?:AIza" + r"Sy|sb_" + r"secret_|gh" + r"o_|sb" + r"p_)[A-Za-z0-9_-]+")),
        ]
        for file_path in owned_files:
            self.assertTrue(file_path.exists(), f"Expected deliverable missing: {file_path}")
            text = file_path.read_text(encoding="utf-8")
            for label, pattern in forbidden_patterns:
                self.assertIsNone(
                    pattern.search(text),
                    f"Forbidden {label} found in {file_path.relative_to(REPO_ROOT)}",
                )


if __name__ == "__main__":
    unittest.main()
