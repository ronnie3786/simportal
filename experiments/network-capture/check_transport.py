#!/usr/bin/env python3
"""Loopback TLS/SSE integration test. OS attribution is mocked, explicitly.

This exercises the real mitmproxy body pipeline without enabling a network
extension. It does not validate simulator attribution or local capture.
"""
import http.client
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
import threading
import time

from fixture import certificates, Handler
from http.server import ThreadingHTTPServer
from mitmproxy.certs import CertStore


def check():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="simportal-transport-") as tmp:
        state = Path(tmp)
        certificates(state)
        fixture = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(state / "server.pem", state / "server.key")
        fixture.socket = tls.wrap_socket(fixture.socket, server_side=True)
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        ca = state / "ca"
        ca.mkdir()
        CertStore.from_store(ca, "mitmproxy", 2048)
        (state / "config.json").write_text('{"boots":{}}')
        # A test-only addon wrapper, not a configurable bypass in production.
        (state / "adapter_test.py").write_text(
            "import sys\n"
            f"sys.path.insert(0, {str(Path(__file__).parent.resolve())!r})\n"
            "import addon\n"
            "addon.allowed = lambda client: {'udid':'synthetic','pid':0,'process':'fixture','attribution':'test-stub'}\n"
            "addons = addon.addons\n")
        read_fd, write_fd = os.pipe()
        events = []
        ready = threading.Event()
        def read_events():
            with os.fdopen(read_fd) as stream:
                for line in stream:
                    event = json.loads(line)
                    events.append(event)
                    if event["kind"] == "ready":
                        ready.set()
        threading.Thread(target=read_events, daemon=True).start()
        # Reserve an ephemeral local port; release immediately before mitmproxy.
        import socket
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = {**os.environ, "SIMPORTAL_CAPTURE_CONFIG": str(state / "config.json"),
               "SIMPORTAL_CAPTURE_FD": str(write_fd), "PYTHONUNBUFFERED": "1"}
        log = open(state / "proxy.log", "w+")
        proxy = subprocess.Popen([str(Path(sys.executable).with_name("mitmdump")),
            "--mode", "regular", "--listen-host", "127.0.0.1", "--listen-port", str(port),
            "--set", "confdir=" + str(ca), "--set", "flow_detail=0",
            "--set", "ssl_verify_upstream_trusted_ca=" + str(state / "root.pem"),
            "-s", str(state / "adapter_test.py")], env=env, pass_fds=(write_fd,), stdout=log, stderr=log)
        os.close(write_fd)
        def connect(path, method="GET", body=None):
            conn = http.client.HTTPSConnection("127.0.0.1", port,
                context=ssl.create_default_context(cafile=str(ca / "mitmproxy-ca-cert.pem")), timeout=20)
            conn.set_tunnel("127.0.0.1", fixture.server_port)
            conn.request(method, path, body=body, headers={"Content-Type":"application/json", "Authorization":"Bearer synthetic-secret"})
            return conn, conn.getresponse()
        try:
            assert ready.wait(15), "proxy did not become ready"
            conn, response = connect("/json?api_key=synthetic-secret", "POST", '{"password":"synthetic-secret","message":"hello"}')
            received = json.loads(response.read())
            assert response.status == 200 and received["echo"]["password"] == "synthetic-secret"
            conn.close()
            for path in ["/sse", "/gzip-sse"]:
                import zlib
                start = time.monotonic()
                conn, response = connect(path)
                observed = b""
                decoder = zlib.decompressobj(31) if path == "/gzip-sse" else None
                while b'"index":2' not in observed:
                    chunk = response.read1(8192)
                    assert chunk, "unexpected stream EOF"
                    observed += decoder.decompress(chunk) if decoder else chunk
                elapsed = time.monotonic() - start
                assert elapsed < 5, f"SSE was buffered: {elapsed} seconds"
                flow = next(e["flow"] for e in events if e.get("kind") == "request" and e["url"].endswith(path))
                deadline = time.monotonic() + 2
                while not any(e.get("kind") == "sse" and e.get("flow") == flow for e in events) and time.monotonic() < deadline:
                    time.sleep(0.02)
                live = [e for e in events if e.get("kind") == "sse" and e.get("flow") == flow and e["record"]["kind"] == "event"]
                assert len(live) >= 2, "no live SSE observer events"
                assert not any(e.get("kind") == "complete" and e.get("flow") == flow for e in events), "stream already ended"
                print(json.dumps({"path":path,"live_events":len(live),"third_event_ms":round(elapsed*1000,1),"before_eof":True}), flush=True)
                conn.close()
            request = next(e for e in events if e.get("kind") == "request" and "api_key" in e["url"])
            assert "synthetic-secret" not in json.dumps(request), "request credential leaked"
            bodies = [e for e in events if e.get("kind") == "body" and e.get("flow") == request["flow"]]
            assert len(bodies) == 2 and "synthetic-secret" not in json.dumps(bodies), "JSON credential leaked"
            print(json.dumps({"https":True,"request_response_redaction":True,"app_bytes_unchanged":True,"os_attribution":"mocked, not tested here"}))
        finally:
            proxy.terminate()
            try:
                proxy.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proxy.kill()
                proxy.wait()
            log.seek(0)
            log.close()
            fixture.shutdown()
            fixture.server_close()


if __name__ == "__main__":
    check()
