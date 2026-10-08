"""Experimental mitmproxy 12.2.3 adapter. No app instrumentation required."""
import json
from importlib.metadata import version as package_version
import os
import queue
import signal
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(__file__))
from identity import identify
from streaming import StreamCapture, redact_headers, redact_query, redact_json_body
from watchdog import acquire_helper_lock, start_parent_watchdog
from mitmproxy import ctx
from mitmproxy import version
from mitmproxy.proxy.server import LiveConnectionHandler
from mitmproxy.proxy.layers import TCPLayer, UDPLayer

if version.VERSION != "12.2.3":
    raise RuntimeError("This experiment requires mitmproxy 12.2.3; run setup.sh")
for package in ("mitmproxy-rs", "mitmproxy-macos"):
    if package_version(package) != "0.12.11":
        raise RuntimeError(f"This experiment requires {package} 0.12.11; run setup.sh")

CONFIG_PATH = os.environ["SIMPORTAL_CAPTURE_CONFIG"]
EVENT_FD = int(os.environ["SIMPORTAL_CAPTURE_FD"])
os.set_inheritable(EVENT_FD, False)
PARENT_FD = int(os.environ["SIMPORTAL_PARENT_FD"])
HELPER_LOCK = acquire_helper_lock(os.environ["SIMPORTAL_CAPTURE_HELPER_LOCK"])
PARENT_WATCHDOG = start_parent_watchdog(PARENT_FD)
OUTBOX = queue.Queue(maxsize=128)
IDENTITIES = {}
DROPPED = 0
CONFIG = {"boots": {}}
CONFIG_MTIME_NS = None


def current_boots():
    """Reload the supervisor's atomically replaced exact-boot allowlist."""
    global CONFIG, CONFIG_MTIME_NS
    try:
        stat = os.stat(CONFIG_PATH)
        if stat.st_mtime_ns != CONFIG_MTIME_NS:
            with open(CONFIG_PATH) as config_file:
                candidate = json.load(config_file)
            boots = candidate.get("boots")
            if not isinstance(boots, dict):
                raise ValueError("boots must be an object")
            CONFIG = {"boots": boots}
            CONFIG_MTIME_NS = stat.st_mtime_ns
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        # The supervisor uses atomic rename. If metadata is momentarily
        # unavailable, retain the last verified allowlist rather than widening it.
        pass
    return CONFIG["boots"]


def emit(kind, **fields):
    global DROPPED
    record = {"kind": kind, "time": time.time(), **fields}
    if DROPPED:
        record["dropped_before"] = DROPPED
    encoded = json.dumps(record, ensure_ascii=True) + "\n"
    if len(encoded) > 128 * 1024:
        record = {k: v for k, v in record.items() if k in ("time", "flow", "udid", "dropped_before")}
        encoded = json.dumps({**record, "kind": "capture_limit", "record_kind": kind,
                              "reason": "event exceeds 128 KiB"}) + "\n"
    try:
        OUTBOX.put_nowait(encoded)
        DROPPED = 0
    except queue.Full:
        DROPPED += 1


def writer():
    with os.fdopen(EVENT_FD, "w", buffering=1) as stream:
        while True:
            item = OUTBOX.get()
            try:
                stream.write(item)
            except (BrokenPipeError, OSError):
                return


threading.Thread(target=writer, daemon=True).start()

# mitmproxy-rs supplies authenticated OS process metadata on its transport, but
# mitmproxy does not expose it in HTTPFlow. Pin the version and fail at startup
# if this small internal adapter no longer matches. Never infer an app from a URL.
original_init = LiveConnectionHandler.__init__


def connection_init(self, reader, transport, options, mode):
    original_init(self, reader, transport, options, mode)
    identity = identify(transport.get_extra_info("pid"), current_boots())
    if identity and len(IDENTITIES) < 2048:
        IDENTITIES[self.client.id] = identity


LiveConnectionHandler.__init__ = connection_init


def allowed(client):
    identity = IDENTITIES.get(client.id)
    if not identity:
        return None
    now = identify(identity["pid"], current_boots())
    return identity if now == identity else None


class Capture:
    def __init__(self):
        self.streams = {}

    def running(self):
        emit("ready", version="12.2.3", capture="local", scope=list(current_boots()))

    def next_layer(self, nextlayer):
        # Gate BEFORE TLS and HTTP parsing, including host/shared WebKit helpers.
        # Unknown/reused PIDs are forwarded untouched and never logged.
        if not allowed(nextlayer.context.client):
            cls = TCPLayer if nextlayer.context.client.transport_protocol == "tcp" else UDPLayer
            nextlayer.layer = cls(nextlayer.context, ignore=True)

    def tls_clienthello(self, data):
        if not allowed(data.context.client):
            data.ignore_connection = True

    def client_disconnected(self, client):
        IDENTITIES.pop(client.id, None)
        for key in [k for k, v in self.streams.items() if v[2] == client.id]:
            self.streams.pop(key, None)

    def requestheaders(self, flow):
        identity = allowed(flow.client_conn)
        if not identity:
            return
        flow.metadata["simportal"] = identity
        emit("request", flow=flow.id, **identity, method=flow.request.method,
             url=redact_query(flow.request.pretty_url), http_version=flow.request.http_version,
             headers=redact_headers(flow.request.headers.items(multi=True)))
        self.tee(flow, flow.request, "request")

    def responseheaders(self, flow):
        if "simportal" not in flow.metadata:
            return
        emit("response", flow=flow.id, **flow.metadata["simportal"],
             status=flow.response.status_code, http_version=flow.response.http_version,
             headers=redact_headers(flow.response.headers.items(multi=True)),
             elapsed_ms=round((time.time() - flow.request.timestamp_start) * 1000, 2))
        self.tee(flow, flow.response, "response")

    def tee(self, flow, message, direction):
        content_type = message.headers.get("content-type", "").lower()
        if len(self.streams) >= 128:
            message.stream = True
            emit("capture_limit", flow=flow.id, **flow.metadata["simportal"], direction=direction)
            return
        def sse(record):
            record = dict(record)
            if record.get("kind") == "event":
                try:
                    record["data"] = redact_json_body(record["data"])
                except (ValueError, TypeError):
                    pass
            emit("sse", flow=flow.id, **flow.metadata["simportal"], record=record)
        stream = StreamCapture(max_preview_bytes=65536,
            content_encoding=message.headers.get("content-encoding"),
            parse_sse="text/event-stream" in content_type,
            on_sse_record=sse if "text/event-stream" in content_type else None)
        self.streams[(flow.id, direction)] = (stream, content_type, flow.client_conn.id)
        reported_error = None
        reported_limit = False
        def forward(chunk):
            nonlocal reported_error, reported_limit
            result = stream(chunk)
            if stream.observation_error and stream.observation_error != reported_error:
                reported_error = stream.observation_error
                emit("observation_error", flow=flow.id, **flow.metadata["simportal"],
                     direction=direction, error=reported_error)
            if stream.preview_truncated and not reported_limit:
                reported_limit = True
                emit("preview_limit", flow=flow.id, **flow.metadata["simportal"], direction=direction)
            return result
        message.stream = forward

    def body(self, flow, direction):
        entry = self.streams.pop((flow.id, direction), None)
        if not entry:
            return
        stream, content_type, _ = entry
        stream.finish()
        result = stream.snapshot()
        preview = result.pop("preview")
        if "json" in content_type:
            if result["preview_truncated"]:
                result["preview"] = "[JSON exceeds preview limit; body omitted]"
            else:
                try:
                    result["preview"] = redact_json_body(preview)
                except (ValueError, TypeError):
                    result["preview"] = "[unparseable JSON omitted]"
        elif content_type.startswith("text/"):
            result["preview"] = preview.decode("utf-8", "replace")
        else:
            result["preview"] = "[binary body omitted]"
        emit("body", flow=flow.id, **flow.metadata["simportal"], direction=direction, **result)

    def request(self, flow):
        self.body(flow, "request")

    def response(self, flow):
        self.body(flow, "response")
        if "simportal" in flow.metadata:
            emit("complete", flow=flow.id, **flow.metadata["simportal"],
                 elapsed_ms=round((time.time() - flow.request.timestamp_start) * 1000, 2))

    def error(self, flow):
        if "simportal" in flow.metadata:
            self.body(flow, "request")
            self.body(flow, "response")
            emit("error", flow=flow.id, **flow.metadata["simportal"], error=str(flow.error))

    def tls_failed_client(self, data):
        identity = allowed(data.context.client)
        if identity:
            emit("tls_error", **identity, server=data.context.client.sni,
                 error="Client rejected TLS: check CA trust or certificate pinning")


addons = [Capture()]
