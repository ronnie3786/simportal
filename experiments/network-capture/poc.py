#!/usr/bin/env python3
"""Isolated simulator capture harness, deliberately outside the production server."""
import argparse
from collections import deque
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

from identity import simulator_boots, process

HERE = Path(__file__).resolve().parent
DEFAULT_STATE = Path.home() / ".simportal" / "network-poc"


def simctl(*args):
    return subprocess.check_output(["xcrun", "simctl", *args], text=True, timeout=30)


def devices():
    return {d["udid"].upper(): d["state"] for rows in json.loads(simctl("list", "devices", "--json"))["devices"].values() for d in rows}


def private_dir(path):
    path = Path(path).expanduser().resolve()
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


class Store:
    """Bounded RAM-only ring. A detached viewer has no lifecycle authority."""
    def __init__(self, max_bytes=8 * 1024 * 1024, max_records=4096):
        self.items = deque()
        self.bytes = 0
        self.seq = 0
        self.evicted = 0
        self.max_bytes = max_bytes
        self.max_records = max_records
        self.cv = threading.Condition()
        self.closed = False
        self.status = "starting"
        self.active = set()

    def add(self, event):
        with self.cv:
            if self.closed or event.get("udid") and event["udid"] not in self.active:
                return
            self.seq += 1
            record = {**event, "seq": self.seq}
            size = len(json.dumps(record).encode())
            if size > self.max_bytes:
                self.evicted += 1
                return
            self.items.append((record, size))
            self.bytes += size
            while self.bytes > self.max_bytes or len(self.items) > self.max_records:
                _, size = self.items.popleft()
                self.bytes -= size
                self.evicted += 1
            self.cv.notify_all()

    def purge(self, udid):
        with self.cv:
            self.active.discard(udid)
            self.items = deque((x, n) for x, n in self.items if x.get("udid") != udid)
            self.bytes = sum(n for _, n in self.items)
            self.cv.notify_all()

    def snapshot(self, after=0):
        with self.cv:
            return {"status": self.status, "latest": self.seq, "evicted": self.evicted,
                    "bytes": self.bytes, "active": sorted(self.active),
                    "events": [x for x, _ in self.items if x["seq"] > after]}


class InspectorServer(ThreadingHTTPServer):
    """Limit concurrent clients, including slow readers and incomplete headers."""
    daemon_threads = True
    def __init__(self, *args):
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(*args)

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(5)
        return conn, addr

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def handler(store, token):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def do_GET(self):
            if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token):
                self.send_error(401)
                return
            # No browser origin is needed by this POC. Production uses SimPortal auth.
            if self.headers.get("Origin"):
                self.send_error(403)
                return
            from urllib.parse import urlsplit, parse_qs
            parsed = urlsplit(self.path)
            try:
                after = max(0, int(parse_qs(parsed.query).get("after", ["0"])[0]))
            except ValueError:
                self.send_error(400)
                return
            if parsed.path == "/snapshot":
                body = json.dumps(store.snapshot(after)).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif parsed.path == "/events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.connection.settimeout(5)
                try:
                    while not store.closed:
                        snapshot = store.snapshot(after)
                        self.wfile.write(("event: capture\ndata: " + json.dumps(snapshot) + "\n\n").encode())
                        self.wfile.flush()
                        after = snapshot["latest"]
                        with store.cv:
                            store.cv.wait_for(lambda: store.seq > after or store.closed, timeout=2)
                except (OSError, TimeoutError):
                    pass
                self.close_connection = True
            else:
                self.send_error(404)
    return Handler


def run(args):
    os.umask(0o077)
    state = private_dir(args.state)
    # One owner per state directory. Never stomp a running capture's credentials.
    import fcntl
    with open(state / "owner.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # mitmproxy auto-reloads -s scripts on modification. Freeze this run's
        # adapter and imports so a checkout update cannot replace a live gate.
        with tempfile.TemporaryDirectory(prefix="helper-", dir=state) as directory:
            runtime = Path(directory)
            for name in ("addon.py", "identity.py", "streaming.py"):
                shutil.copyfile(HERE / name, runtime / name)
            return run_locked(args, state, runtime)


def run_locked(args, state, runtime):
    udids = {str(uuid.UUID(u)).upper() for u in args.udid}
    current = devices()
    if any(current.get(u) != "Booted" for u in udids):
        raise RuntimeError("Every selected simulator must already be booted")
    boots = simulator_boots(udids)
    if set(boots) != udids:
        raise RuntimeError("Could not resolve the exact launchd_sim boot identity")
    config = state / "capture.json"
    config.write_text(json.dumps({"boots": boots}))
    ca = private_dir(state / "ca")
    # Generate a private CA without starting a proxy or trusting it on the host.
    from mitmproxy.certs import CertStore
    CertStore.from_store(str(ca), "mitmproxy", 2048)
    cert = ca / "mitmproxy-ca-cert.pem"
    for u in sorted(udids):
        simctl("keychain", u, "add-root-cert", str(cert))

    store = Store()
    store.active = set(udids)
    token = secrets.token_urlsafe(32)
    server = InspectorServer(("127.0.0.1", args.port), handler(store, token))
    connection = {"port": server.server_port, "token": token, "pid": os.getpid()}
    (state / "connection.json").write_text(json.dumps(connection))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    read_fd, write_fd = os.pipe()
    env = {**os.environ, "SIMPORTAL_CAPTURE_CONFIG": str(config), "SIMPORTAL_CAPTURE_FD": str(write_fd), "PYTHONUNBUFFERED": "1"}
    # Device bundle paths catch initial app requests before launch/PID discovery.
    spec = ",".join(sorted(udids))
    if args.helpers:
        spec += ",com.apple.WebKit.Networking,nsurlsessiond"
    command = [str(Path(sys.executable).with_name("mitmdump")), "--mode", "local:" + spec,
               "--set", "confdir=" + str(ca), "--set", "flow_detail=0",
               "--set", "termlog_verbosity=warn", "-s", str(runtime / "addon.py")]
    if args.upstream_ca:
        # mitmproxy's option REPLACES its normal CA file. Preserve public roots
        # and add only the operator-specified fixture CA to this private bundle.
        import certifi
        upstream_bundle = state / "upstream-ca-bundle.pem"
        upstream_bundle.write_bytes(Path(certifi.where()).read_bytes() + b"\n" + Path(args.upstream_ca).expanduser().read_bytes())
        command += ["--set", "ssl_verify_upstream_trusted_ca=" + str(upstream_bundle)]
    child = subprocess.Popen(command, env=env, pass_fds=(write_fd,), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    os.close(write_fd)
    ready = threading.Event()
    diagnostics = deque(maxlen=20)

    def drain_events():
        with os.fdopen(read_fd) as stream:
            for line in stream:
                try:
                    event = json.loads(line)
                    if event["kind"] == "ready":
                        store.status = "capturing"
                        ready.set()
                    store.add(event)
                except (ValueError, KeyError):
                    store.add({"kind": "adapter_error", "error": "Invalid helper event"})

    def drain_logs():
        for line in child.stdout:
            diagnostics.append(line[:2048].rstrip())

    threading.Thread(target=drain_events, daemon=True).start()
    threading.Thread(target=drain_logs, daemon=True).start()
    stop = threading.Event()
    for sig in [signal.SIGINT, signal.SIGTERM]:
        signal.signal(sig, lambda *_: stop.set())
    print(json.dumps({"state": str(state), "port": server.server_port, "status": "waiting_for_capture", "simulators": sorted(udids)}), flush=True)
    try:
        started = time.monotonic()
        while not ready.wait(0.2):
            if child.poll() is not None:
                raise RuntimeError("Capture helper failed: " + "\n".join(diagnostics))
            if stop.is_set():
                return
            if time.monotonic() - started > 120:
                raise RuntimeError("Capture setup timed out. Approve Mitmproxy Redirector and its proxy configuration in macOS Settings.")
        print(json.dumps({"status": "capturing", "helpers": args.helpers}), flush=True)
        if args.bundle:
            for u in sorted(udids):
                receipt = simctl("launch", u, args.bundle).strip()
                print(json.dumps({"status": "launched", "udid": u, "receipt": receipt}), flush=True)
        while not stop.wait(1):
            if child.poll() is not None and store.active and store.status != "helper_failed":
                store.status = "helper_failed"
                store.add({"kind": "helper_failed", "exit_code": child.returncode})
                # Retain earlier captures for inspection until simulator shutdown.
            try:
                current = devices()
            except (OSError, subprocess.SubprocessError, ValueError):
                store.status = "inventory_unavailable"
                continue  # A query failure is not evidence of simulator shutdown.
            for u in list(store.active):
                boot = process(boots[u]["pid"])
                changed_boot = boot is not None and boot["start"] != boots[u]["start"]
                if boot is None and current.get(u) != "Shutdown":
                    # An unreadable PID alone is not proof of shutdown. Confirm
                    # a different live boot, or preserve the existing history.
                    try:
                        fresh_boot = simulator_boots({u}).get(u)
                        changed_boot = fresh_boot is not None and fresh_boot != boots[u]
                    except (OSError, subprocess.SubprocessError, ValueError):
                        changed_boot = False
                if current.get(u) == "Shutdown" or changed_boot:
                    store.purge(u)
                    store.add({"kind": "simulator_shutdown", "simulator": u})
                    print(json.dumps({"status": "purged", "udid": u}), flush=True)
            if not store.active:
                store.status = "simulators_shutdown"
                if child.poll() is None:
                    child.terminate()
                # Remain available to prove purge to a later viewer.
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        store.closed = True
        with store.cv:
            store.cv.notify_all()
        server.shutdown()
        server.server_close()
        (state / "connection.json").unlink(missing_ok=True)


def view(args):
    state = Path(args.state).expanduser()
    connection = json.loads((state / "connection.json").read_text())
    route = "/events" if args.follow else "/snapshot"
    request = urllib.request.Request(f"http://127.0.0.1:{connection['port']}{route}", headers={"Authorization": "Bearer " + connection["token"]})
    with urllib.request.urlopen(request, timeout=10) as response:
        if args.follow:
            for line in response:
                print(line.decode().rstrip(), flush=True)
        else:
            print(json.dumps(json.load(response), indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    run_parser = sub.add_parser("run", help="Install a CA only in selected booted simulators and capture until stopped")
    run_parser.add_argument("--udid", action="append", required=True)
    run_parser.add_argument("--bundle", help="Launch this installed app after capture is ready")
    run_parser.add_argument("--helpers", action="store_true", help="Also inspect simulator WebKit/background helpers; OS ancestry gates host traffic")
    run_parser.add_argument("--upstream-ca", help="Additional trusted CA for the local synthetic HTTPS fixture")
    run_parser.add_argument("--port", type=int, default=0)
    view_parser = sub.add_parser("view", help="Read retained traffic; closing this viewer does not stop capture")
    view_parser.add_argument("--follow", action="store_true")
    for p in [run_parser, view_parser]:
        p.add_argument("--state", default=str(DEFAULT_STATE), help="Private state/CA directory outside Git")
    args = parser.parse_args()
    try:
        (run if args.command == "run" else view)(args)
    except KeyboardInterrupt:
        pass
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
