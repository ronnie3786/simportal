"""Bounded helpers for observing streaming HTTP traffic.

The primary integration point is ``StreamCapture``.  An instance is a callable
that may be installed as a streaming-body callback::

    capture = StreamCapture(content_encoding="gzip", on_sse_record=records.append)
    forwarded_chunk = capture(received_chunk)

The returned object is always the exact ``bytes`` object passed by the caller.
Observation is best effort: parser, decompressor, and observer failures are
reported by ``snapshot()`` and never break body forwarding.
"""

from __future__ import annotations

import json
import re
import urllib.parse
import zlib
from collections.abc import Callable, Iterable, Mapping
from typing import Any


__all__ = [
    "SSELimitError",
    "SSEParser",
    "StreamCapture",
    "is_sensitive_name",
    "redact_headers",
    "redact_json_body",
    "redact_json_value",
    "redact_query",
]


REDACTED = "[REDACTED]"
DEFAULT_PREVIEW_BYTES = 64 * 1024
MAX_DECODED_BYTES_PER_FEED = 256 * 1024


class SSELimitError(ValueError):
    """Raised when an SSE line or in-progress event exceeds its limit."""


class ObservationLimitError(ValueError):
    """Raised internally when compressed observation exceeds a hard limit."""


class SSEParser:
    """Incrementally parse a UTF-8 Server-Sent Events stream.

    ``feed`` returns records completed by this chunk.  It retains only one
    partial line and one in-progress event, both bounded.  Three record shapes
    are emitted:

    * ``{"kind": "event", "event": ..., "data": ..., "id": ...}``
    * ``{"kind": "comment", "comment": ...}``
    * ``{"kind": "retry", "retry": milliseconds}``

    Comments and valid retry fields are emitted as soon as their line ends, so
    heartbeat and reconnect information is visible before the stream ends.
    Events require a blank-line delimiter.  ``finish`` never dispatches a
    partially delimited event.
    """

    def __init__(
        self,
        *,
        max_line_bytes: int = 64 * 1024,
        max_event_bytes: int = 256 * 1024,
        max_records_per_feed: int = 1_024,
    ) -> None:
        if max_line_bytes <= 0 or max_event_bytes <= 0 or max_records_per_feed <= 0:
            raise ValueError("SSE limits must be positive")
        self.max_line_bytes = max_line_bytes
        self.max_event_bytes = max_event_bytes
        self.max_records_per_feed = max_records_per_feed
        self._line = bytearray()
        self._skip_lf = False
        self._first_line = True
        self._failed: SSELimitError | UnicodeDecodeError | None = None
        self._data: list[str] = []
        self._event_type = ""
        self._last_event_id = ""
        self._event_bytes = 0

    def feed(self, chunk: bytes) -> list[dict[str, Any]]:
        """Consume one byte chunk and return records completed by it."""
        if not isinstance(chunk, bytes):
            raise TypeError("SSEParser.feed requires bytes")
        if self._failed is not None:
            raise self._failed

        records: list[dict[str, Any]] = []
        try:
            for byte in chunk:
                if self._skip_lf:
                    self._skip_lf = False
                    if byte == 0x0A:
                        continue
                if byte == 0x0D:
                    records.extend(self._consume_line())
                    self._check_record_limit(records)
                    self._skip_lf = True
                elif byte == 0x0A:
                    records.extend(self._consume_line())
                    self._check_record_limit(records)
                else:
                    if len(self._line) >= self.max_line_bytes:
                        raise SSELimitError(
                            f"SSE line exceeds {self.max_line_bytes} bytes"
                        )
                    self._line.append(byte)
        except (SSELimitError, UnicodeDecodeError) as error:
            self._failed = error
            self._line.clear()
            self._reset_event()
            raise
        return records

    def _check_record_limit(self, records: list[dict[str, Any]]) -> None:
        if len(records) > self.max_records_per_feed:
            raise SSELimitError(
                f"SSE feed exceeds {self.max_records_per_feed} records"
            )

    def finish(self) -> list[dict[str, Any]]:
        """End observation without dispatching a non-blank-delimited event."""
        if self._failed is not None:
            raise self._failed
        self._line.clear()
        self._reset_event()
        return []

    def _consume_line(self) -> list[dict[str, Any]]:
        raw = bytes(self._line)
        self._line.clear()
        encoding = "utf-8-sig" if self._first_line else "utf-8"
        self._first_line = False
        line = raw.decode(encoding, errors="strict")

        if not line:
            return self._dispatch_event()
        if line.startswith(":"):
            comment = line[1:]
            if comment.startswith(" "):
                comment = comment[1:]
            return [{"kind": "comment", "comment": comment}]

        if ":" in line:
            field, value = line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field, value = line, ""

        if field == "data":
            self._reserve_event_bytes(len(raw) + 1)
            self._data.append(value)
        elif field == "event":
            self._reserve_event_bytes(len(raw))
            self._event_type = value
        elif field == "id" and "\x00" not in value:
            self._reserve_event_bytes(len(raw))
            self._last_event_id = value
        elif field == "retry" and value.isascii() and value.isdigit() and len(value) <= 19:
            retry = int(value)
            if retry <= 9_007_199_254_740_991:
                return [{"kind": "retry", "retry": retry}]
            return [{"kind": "retry_limit", "retry_text": value,
                     "reason": "retry exceeds safe integer range"}]
        return []

    def _reserve_event_bytes(self, count: int) -> None:
        if self._event_bytes + count > self.max_event_bytes:
            raise SSELimitError(
                f"SSE event exceeds {self.max_event_bytes} bytes"
            )
        self._event_bytes += count

    def _dispatch_event(self) -> list[dict[str, Any]]:
        if not self._data:
            self._event_type = ""
            self._event_bytes = 0
            return []
        record = {
            "kind": "event",
            "event": self._event_type or "message",
            "data": "\n".join(self._data),
            "id": self._last_event_id,
        }
        self._data.clear()
        self._event_type = ""
        self._event_bytes = 0
        return [record]

    def _reset_event(self) -> None:
        self._data.clear()
        self._event_type = ""
        self._event_bytes = 0


class StreamCapture:
    """A byte-preserving, bounded streaming observation callback.

    Raw byte count is exact even after the preview fills. Preview bytes are
    decoded for ``gzip`` and zlib-wrapped ``deflate`` encodings. Compressed
    input and decoded output limits apply independently to each call, allowing
    a long-lived stream made of safe chunks to remain observable with bounded
    working memory. Unsupported encodings are represented by a bounded raw
    preview and an explicit status. An optional SSE observer receives records
    incrementally. It is never used as an internal accumulator.
    """

    def __init__(
        self,
        *,
        content_encoding: str | None = None,
        max_preview_bytes: int = DEFAULT_PREVIEW_BYTES,
        max_compressed_bytes: int = DEFAULT_PREVIEW_BYTES,
        max_decoded_bytes_per_feed: int = MAX_DECODED_BYTES_PER_FEED,
        parse_sse: bool = False,
        on_sse_record: Callable[[dict[str, Any]], None] | None = None,
        sse_max_line_bytes: int = 64 * 1024,
        sse_max_event_bytes: int = 256 * 1024,
        sse_max_records_per_feed: int = 1_024,
    ) -> None:
        if max_preview_bytes < 0 or max_preview_bytes > DEFAULT_PREVIEW_BYTES:
            raise ValueError("max_preview_bytes must be between 0 and 65536")
        if max_compressed_bytes <= 0 or max_compressed_bytes > DEFAULT_PREVIEW_BYTES:
            raise ValueError("max_compressed_bytes must be between 1 and 65536")
        if (
            max_decoded_bytes_per_feed <= 0
            or max_decoded_bytes_per_feed > MAX_DECODED_BYTES_PER_FEED
        ):
            raise ValueError(
                "max_decoded_bytes_per_feed must be between 1 and 262144"
            )
        self.max_preview_bytes = max_preview_bytes
        self.max_compressed_bytes = max_compressed_bytes
        self.max_decoded_bytes_per_feed = max_decoded_bytes_per_feed
        self.total_bytes = 0
        self.preview_truncated = False
        self.observation_error: str | None = None
        self._preview = bytearray()
        self._decoded_observed = 0
        self._finished = False
        self._on_sse_record = on_sse_record
        self._sse = (
            SSEParser(
                max_line_bytes=sse_max_line_bytes,
                max_event_bytes=sse_max_event_bytes,
                max_records_per_feed=sse_max_records_per_feed,
            )
            if parse_sse or on_sse_record is not None
            else None
        )

        encodings = [
            item.strip().lower()
            for item in (content_encoding or "identity").split(",")
            if item.strip()
        ]
        if not encodings:
            encodings = ["identity"]
        self.content_encoding = ",".join(encodings)
        self._decompressor: zlib.Decompress | None = None
        if len(encodings) != 1:
            self.decode_status = "unsupported"
        elif self.content_encoding == "identity":
            self.decode_status = "identity"
        elif self.content_encoding in ("gzip", "x-gzip"):
            self._decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
            self.decode_status = "decoding"
        elif self.content_encoding == "deflate":
            self._decompressor = zlib.decompressobj(zlib.MAX_WBITS)
            self.decode_status = "decoding"
        else:
            self.decode_status = "unsupported"

    @property
    def preview(self) -> bytes:
        return bytes(self._preview)

    def __call__(self, chunk: bytes) -> bytes:
        """Observe ``chunk`` and return that exact object for forwarding."""
        if not isinstance(chunk, bytes):
            raise TypeError("StreamCapture requires bytes")
        self.total_bytes += len(chunk)
        if self._finished:
            self.observation_error = self.observation_error or "capture already finished"
            return chunk

        try:
            if self.decode_status == "unsupported":
                self._store_preview(chunk)
                return chunk
            observed = self._decode_for_observation(chunk)
            self._observe(observed)
        except Exception as error:  # Observation must never affect forwarding.
            self.decode_status = "error"
            self.observation_error = f"{type(error).__name__}: {error}"
            self._decompressor = None
            self._sse = None
        return chunk

    feed = __call__

    def finish(self) -> None:
        """Finish decompression; never dispatch an unterminated SSE event."""
        if self._finished:
            return
        self._finished = True
        if self._decompressor is not None and self.decode_status == "decoding":
            try:
                tail = self._decompressor.decompress(
                    b"", self.max_decoded_bytes_per_feed + 1
                )
                if (
                    len(tail) > self.max_decoded_bytes_per_feed
                    or self._decompressor.unconsumed_tail
                ):
                    raise ObservationLimitError(
                        "decoded output exceeds per-feed limit during finish"
                    )
                self._observe(tail)
                if not self._decompressor.eof:
                    self.decode_status = "incomplete"
                else:
                    self.decode_status = "ok"
            except Exception as error:
                self.decode_status = "error"
                self.observation_error = f"{type(error).__name__}: {error}"
                self._sse = None
            finally:
                self._decompressor = None
        if self._sse is not None:
            try:
                self._sse.finish()
            except Exception as error:
                self.decode_status = "error"
                self.observation_error = f"{type(error).__name__}: {error}"
                self._sse = None

    def snapshot(self) -> dict[str, Any]:
        """Return immutable observation state suitable for logging."""
        return {
            "total_bytes": self.total_bytes,
            "preview": bytes(self._preview),
            "preview_truncated": self.preview_truncated,
            "content_encoding": self.content_encoding,
            "decode_status": self.decode_status,
            "decoded_bytes_observed": self._decoded_observed,
            "observation_error": self.observation_error,
        }

    def _decode_for_observation(self, chunk: bytes) -> bytes:
        if self._decompressor is None:
            return chunk if self.decode_status == "identity" else b""

        if len(chunk) > self.max_compressed_bytes:
            raise ObservationLimitError(
                f"compressed input exceeds per-feed limit of {self.max_compressed_bytes} bytes"
            )
        decoded = self._decompressor.decompress(
            chunk, self.max_decoded_bytes_per_feed + 1
        )
        if (
            len(decoded) > self.max_decoded_bytes_per_feed
            or self._decompressor.unconsumed_tail
        ):
            raise ObservationLimitError(
                "decoded output exceeds per-feed limit of "
                f"{self.max_decoded_bytes_per_feed} bytes"
            )
        if self._decompressor.unused_data:
            raise ObservationLimitError(
                "compressed stream has trailing or concatenated data"
            )
        return decoded

    def _observe(self, decoded: bytes) -> None:
        if not decoded:
            return
        self._decoded_observed += len(decoded)
        self._store_preview(decoded)

        if self._sse is None:
            return
        records = self._sse.feed(decoded)
        if self._on_sse_record is None:
            return
        for record in records:
            try:
                self._on_sse_record(record)
            except Exception as error:  # Observation must not affect forwarding.
                self.observation_error = f"observer {type(error).__name__}: {error}"

    def _store_preview(self, observed: bytes) -> None:
        remaining = self.max_preview_bytes - len(self._preview)
        self._preview.extend(observed[:remaining])
        if len(observed) > remaining:
            self.preview_truncated = True


_SENSITIVE_EXACT = {
    "authorization",
    "proxyauthorization",
    "cookie",
    "setcookie",
    "apikey",
    "accesskey",
    "password",
    "passwd",
    "secret",
    "token",
}


def is_sensitive_name(name: str) -> bool:
    """Return whether a header, query, or JSON key contains a secret."""
    normalized = re.sub(r"[^a-z0-9]", "", name.casefold())
    if normalized in _SENSITIVE_EXACT:
        return True
    return any(
        marker in normalized
        for marker in (
            "authorization",
            "cookie",
            "apikey",
            "accesskey",
            "token",
            "password",
            "passwd",
            "secret",
        )
    )


def redact_headers(
    headers: Mapping[str, str] | Iterable[tuple[str, str]],
) -> list[tuple[str, str]]:
    """Return header pairs with sensitive values replaced, preserving order."""
    pairs = headers.items() if isinstance(headers, Mapping) else headers
    return [
        (name, REDACTED if is_sensitive_name(name) else value)
        for name, value in pairs
    ]


def redact_query(url: str) -> str:
    """Return ``url`` with sensitive query parameter values replaced."""
    parts = urllib.parse.urlsplit(url)
    pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    redacted = [
        (name, REDACTED if is_sensitive_name(name) else value)
        for name, value in pairs
    ]
    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(redacted), parts.fragment)
    )


def redact_json_value(value: Any) -> Any:
    """Recursively copy a decoded JSON value while replacing sensitive fields."""
    if isinstance(value, dict):
        return {
            key: REDACTED if is_sensitive_name(str(key)) else redact_json_value(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact_json_value(item) for item in value]
    return value


def redact_json_body(body: bytes | str, *, max_bytes: int = DEFAULT_PREVIEW_BYTES) -> Any:
    """Decode and redact a bounded UTF-8 JSON body.

    Invalid JSON and oversized bodies raise ``ValueError`` rather than being
    logged as if they were safely redacted.
    """
    encoded = body.encode("utf-8") if isinstance(body, str) else body
    if not isinstance(encoded, bytes):
        raise TypeError("JSON body must be bytes or str")
    if len(encoded) > max_bytes:
        raise ValueError(f"JSON body exceeds {max_bytes} bytes")
    return redact_json_value(json.loads(encoded.decode("utf-8")))
