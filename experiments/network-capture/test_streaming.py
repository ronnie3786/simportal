from __future__ import annotations

import gzip
import importlib.util
import json
from pathlib import Path
import unittest
import zlib


MODULE_PATH = Path(__file__).with_name("streaming.py")
SPEC = importlib.util.spec_from_file_location("network_capture_streaming", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
streaming = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(streaming)


class StreamCaptureTests(unittest.TestCase):
    def test_retry_above_safe_integer_is_observed_without_unsafe_number(self) -> None:
        parser = streaming.SSEParser()
        records = parser.feed(b"retry:9999999999999999999\n")

        self.assertEqual(records, [{
            "kind": "retry_limit",
            "retry_text": "9999999999999999999",
            "reason": "retry exceeds safe integer range",
        }])

    def test_returns_exact_original_byte_objects_and_counts_full_body(self) -> None:
        capture = streaming.StreamCapture(max_preview_bytes=4)
        first = bytes(bytearray(b"abc"))
        second = bytes(bytearray(b"defgh"))

        self.assertIs(capture(first), first)
        self.assertIs(capture.feed(second), second)
        self.assertEqual(capture.total_bytes, 8)
        self.assertEqual(capture.preview, b"abcd")
        self.assertTrue(capture.preview_truncated)

    def test_observer_failure_never_changes_forwarded_chunk(self) -> None:
        def fail(_: dict[str, object]) -> None:
            raise RuntimeError("synthetic observer failure")

        capture = streaming.StreamCapture(parse_sse=True, on_sse_record=fail)
        chunk = b"data: still forwarded\n\n"

        self.assertIs(capture(chunk), chunk)
        self.assertIn("synthetic observer failure", capture.snapshot()["observation_error"])

    def test_parser_or_decoder_failure_never_changes_forwarded_chunk(self) -> None:
        invalid_utf8 = streaming.StreamCapture(parse_sse=True)
        utf8_chunk = b"data: \xff\n"
        self.assertIs(invalid_utf8(utf8_chunk), utf8_chunk)
        self.assertEqual(invalid_utf8.decode_status, "error")

        invalid_gzip = streaming.StreamCapture(content_encoding="gzip")
        gzip_chunk = b"this is not gzip"
        self.assertIs(invalid_gzip(gzip_chunk), gzip_chunk)
        self.assertEqual(invalid_gzip.decode_status, "error")

    def test_gzip_and_deflate_are_decompressed_only_for_preview(self) -> None:
        body = b'{"message":"hello"}\n'
        for encoding, compressed in (
            ("gzip", gzip.compress(body)),
            ("deflate", zlib.compress(body)),
        ):
            with self.subTest(encoding=encoding):
                capture = streaming.StreamCapture(content_encoding=encoding)
                forwarded = []
                for index in range(0, len(compressed), 3):
                    chunk = compressed[index : index + 3]
                    forwarded.append(capture(chunk))
                capture.finish()

                self.assertEqual(b"".join(forwarded), compressed)
                self.assertEqual(capture.preview, body)
                self.assertEqual(capture.decode_status, "ok")
                self.assertFalse(capture.preview_truncated)

    def test_incomplete_compressed_stream_is_reported_without_unbounded_flush(self) -> None:
        compressed = gzip.compress(b"partial")
        capture = streaming.StreamCapture(content_encoding="gzip")
        capture(compressed[:-8])
        capture.finish()

        self.assertEqual(capture.preview, b"partial")
        self.assertEqual(capture.decode_status, "incomplete")

    def test_preview_cap_does_not_stop_safe_decompression(self) -> None:
        compressed = gzip.compress(b"A" * 100_000)
        capture = streaming.StreamCapture(
            content_encoding="gzip",
            max_preview_bytes=64,
            max_compressed_bytes=1_024,
        )

        self.assertIs(capture(compressed), compressed)
        capture.finish()

        self.assertEqual(capture.total_bytes, len(compressed))
        self.assertEqual(capture.preview, b"A" * 64)
        self.assertTrue(capture.preview_truncated)
        self.assertEqual(capture.decode_status, "ok")
        self.assertEqual(capture.snapshot()["decoded_bytes_observed"], 100_000)

    def test_decompression_expansion_excess_fails_only_observation(self) -> None:
        compressed = gzip.compress(b"A" * 100_000)
        capture = streaming.StreamCapture(
            content_encoding="gzip",
            max_decoded_bytes_per_feed=1_024,
        )

        self.assertIs(capture(compressed), compressed)
        self.assertEqual(capture.decode_status, "error")
        self.assertIn("decoded output exceeds per-feed limit", capture.observation_error)

    def test_compressed_input_and_unsupported_encodings_are_explicit(self) -> None:
        payload = gzip.compress(bytes(range(256)) * 8)
        capture = streaming.StreamCapture(
            content_encoding="gzip",
            max_compressed_bytes=8,
        )
        self.assertIs(capture(payload), payload)
        self.assertEqual(capture.decode_status, "error")
        self.assertIn("compressed input exceeds per-feed limit", capture.observation_error)

        unsupported = streaming.StreamCapture(
            content_encoding="br", max_preview_bytes=3
        )
        unsupported(b"abcdef")
        self.assertEqual(unsupported.preview, b"abc")
        self.assertEqual(unsupported.decode_status, "unsupported")
        self.assertTrue(unsupported.preview_truncated)

        stacked = streaming.StreamCapture(content_encoding="gzip, br")
        stacked(payload)
        self.assertEqual(stacked.content_encoding, "gzip,br")
        self.assertEqual(stacked.decode_status, "unsupported")

    def test_sse_records_arrive_before_compressed_stream_finishes(self) -> None:
        records: list[dict[str, object]] = []
        capture = streaming.StreamCapture(
            content_encoding="gzip", parse_sse=True, on_sse_record=records.append
        )
        compressor = zlib.compressobj(wbits=16 + zlib.MAX_WBITS)
        first = compressor.compress(b"data: live\n\n") + compressor.flush(zlib.Z_SYNC_FLUSH)
        tail = compressor.compress(b"data: later\n\n") + compressor.flush(zlib.Z_FINISH)

        capture(first)
        self.assertEqual([record["data"] for record in records], ["live"])
        capture(tail)
        capture.finish()
        self.assertEqual([record["data"] for record in records], ["live", "later"])

    def test_compressed_sse_continues_after_preview_fills(self) -> None:
        records: list[dict[str, object]] = []
        capture = streaming.StreamCapture(
            content_encoding="gzip", parse_sse=True, on_sse_record=records.append
        )
        compressor = zlib.compressobj(wbits=16 + zlib.MAX_WBITS)
        forwarded: list[bytes] = []
        wire_bytes = 0

        for index in range(1_200):
            event = f"data: {index:04d}-".encode() + b"x" * 64 + b"\n\n"
            wire_bytes += len(event)
            chunk = compressor.compress(event) + compressor.flush(zlib.Z_SYNC_FLUSH)
            self.assertLess(len(chunk), capture.max_compressed_bytes)
            forwarded.append(capture(chunk))

        final_chunk = compressor.flush(zlib.Z_FINISH)
        forwarded.append(capture(final_chunk))
        capture.finish()

        self.assertGreater(wire_bytes, 64 * 1024)
        self.assertEqual(len(records), 1_200)
        self.assertEqual(records[0]["data"], "0000-" + "x" * 64)
        self.assertEqual(records[-1]["data"], "1199-" + "x" * 64)
        self.assertEqual(len(capture.preview), 64 * 1024)
        self.assertTrue(capture.preview_truncated)
        self.assertEqual(capture.decode_status, "ok")
        self.assertEqual(capture.snapshot()["decoded_bytes_observed"], wire_bytes)
        self.assertEqual(capture.total_bytes, sum(map(len, forwarded)))

    def test_finish_after_sse_parse_error_never_raises(self) -> None:
        capture = streaming.StreamCapture(parse_sse=True, sse_max_line_bytes=4)
        chunk = b"data: too long"
        self.assertIs(capture(chunk), chunk)
        self.assertEqual(capture.decode_status, "error")
        capture.finish()


class SSEParserTests(unittest.TestCase):
    def test_split_utf8_bom_crlf_cr_lf_and_multiline_data(self) -> None:
        parser = streaming.SSEParser()
        wire = (
            b"\xef\xbb\xbfevent: greeting\r\n"
            + "data: olá".encode()
            + b"\rdata: world\nid: 7\r\n\r\n"
        )
        records: list[dict[str, object]] = []
        for byte in wire:
            records.extend(parser.feed(bytes([byte])))

        self.assertEqual(
            records,
            [
                {
                    "kind": "event",
                    "event": "greeting",
                    "data": "olá\nworld",
                    "id": "7",
                }
            ],
        )

    def test_comments_retry_and_ids_are_observed_incrementally(self) -> None:
        parser = streaming.SSEParser()
        records = parser.feed(
            b": keepalive\nretry: 1500\nid: valid\n\n"
            b"id: rejected\x00value\ndata: next\n\n"
        )

        self.assertEqual(records[0], {"kind": "comment", "comment": "keepalive"})
        self.assertEqual(records[1], {"kind": "retry", "retry": 1500})
        self.assertEqual(
            records[2],
            {"kind": "event", "event": "message", "data": "next", "id": "valid"},
        )

    def test_pathological_retry_integer_is_ignored_without_throwing(self) -> None:
        parser = streaming.SSEParser()
        self.assertEqual(parser.feed(b"retry: " + b"9" * 5_000 + b"\n"), [])

    def test_event_is_not_dispatched_at_eof_without_blank_line(self) -> None:
        parser = streaming.SSEParser()
        self.assertEqual(parser.feed(b"data: incomplete\n"), [])
        self.assertEqual(parser.finish(), [])

    def test_neverending_line_fails_at_limit_and_stays_failed(self) -> None:
        parser = streaming.SSEParser(max_line_bytes=8)
        self.assertEqual(parser.feed(b"12345678"), [])
        with self.assertRaisesRegex(streaming.SSELimitError, "line exceeds 8"):
            parser.feed(b"9")
        with self.assertRaises(streaming.SSELimitError):
            parser.feed(b"\n\n")

    def test_in_progress_event_memory_is_bounded_without_valid_dispatch(self) -> None:
        parser = streaming.SSEParser(max_line_bytes=20, max_event_bytes=12)
        self.assertEqual(parser.feed(b"data: 1234\n"), [])
        with self.assertRaisesRegex(streaming.SSELimitError, "event exceeds 12"):
            parser.feed(b"data: 5678\n\n")

    def test_feed_returns_only_current_chunk_records(self) -> None:
        parser = streaming.SSEParser()
        self.assertEqual(parser.feed(b"data: one\n\n"), [
            {"kind": "event", "event": "message", "data": "one", "id": ""}
        ])
        self.assertEqual(parser.feed(b""), [])
        self.assertEqual(parser.feed(b"data: two\n\n"), [
            {"kind": "event", "event": "message", "data": "two", "id": ""}
        ])

    def test_records_returned_by_one_feed_are_bounded(self) -> None:
        parser = streaming.SSEParser(max_records_per_feed=2)
        with self.assertRaisesRegex(streaming.SSELimitError, "exceeds 2 records"):
            parser.feed(b": one\n: two\n: three\n")


class RedactionTests(unittest.TestCase):
    def test_headers_and_query_redact_common_secret_names(self) -> None:
        self.assertEqual(
            streaming.redact_headers(
                [
                    ("Authorization", "Bearer private"),
                    ("Set-Cookie", "sid=private"),
                    ("X-API-Key", "private"),
                    ("Content-Type", "application/json"),
                ]
            ),
            [
                ("Authorization", streaming.REDACTED),
                ("Set-Cookie", streaming.REDACTED),
                ("X-API-Key", streaming.REDACTED),
                ("Content-Type", "application/json"),
            ],
        )
        redacted_url = streaming.redact_query(
            "https://example.test/path?access_token=private&visible=yes&password=pw"
        )
        query = dict(urllib_parse_query(redacted_url))
        self.assertEqual(query["access_token"], streaming.REDACTED)
        self.assertEqual(query["password"], streaming.REDACTED)
        self.assertEqual(query["visible"], "yes")

    def test_nested_json_is_redacted_and_size_is_bounded(self) -> None:
        body = json.dumps(
            {
                "username": "visible",
                "password": "private",
                "nested": [
                    {
                        "clientSecret": "private",
                        "passwordConfirmation": "private",
                        "okay": 3,
                    }
                ],
            }
        ).encode()
        self.assertEqual(
            streaming.redact_json_body(body),
            {
                "username": "visible",
                "password": streaming.REDACTED,
                "nested": [
                    {
                        "clientSecret": streaming.REDACTED,
                        "passwordConfirmation": streaming.REDACTED,
                        "okay": 3,
                    }
                ],
            },
        )
        with self.assertRaisesRegex(ValueError, "exceeds 4 bytes"):
            streaming.redact_json_body(body, max_bytes=4)


def urllib_parse_query(url: str) -> list[tuple[str, str]]:
    # Kept local so the module's public imports are the only implementation API used.
    import urllib.parse

    return urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query)


if __name__ == "__main__":
    unittest.main()
