from __future__ import annotations

import io
import json
import os
from pathlib import Path
import socketserver
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest import mock


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import identity  # noqa: E402
import poc  # noqa: E402


UDID_A = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"
UDID_B = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB"


class StoreTests(unittest.TestCase):
    def test_record_and_serialized_byte_caps_evict_oldest_records(self) -> None:
        by_record = poc.Store(max_bytes=10_000, max_records=2)
        for value in ("one", "two", "three"):
            by_record.add({"kind": "sample", "value": value})
        record_snapshot = by_record.snapshot()
        self.assertEqual(
            [event["value"] for event in record_snapshot["events"]],
            ["two", "three"],
        )
        self.assertEqual(record_snapshot["evicted"], 1)
        self.assertLessEqual(len(record_snapshot["events"]), 2)

        by_bytes = poc.Store(max_bytes=150, max_records=100)
        for index in range(10):
            by_bytes.add({"kind": "sample", "value": "x" * 40, "index": index})
        byte_snapshot = by_bytes.snapshot()
        self.assertLessEqual(byte_snapshot["bytes"], 150)
        self.assertGreater(byte_snapshot["evicted"], 0)
        self.assertEqual(
            byte_snapshot["bytes"],
            sum(len(json.dumps(event).encode()) for event in byte_snapshot["events"]),
        )

    def test_oversized_record_is_rejected_without_exceeding_ram_budget(self) -> None:
        store = poc.Store(max_bytes=64, max_records=100)
        store.add({"kind": "oversized", "value": "x" * 1_000})
        snapshot = store.snapshot()
        self.assertEqual(snapshot["events"], [])
        self.assertEqual(snapshot["bytes"], 0)
        self.assertEqual(snapshot["evicted"], 1)

    def test_exact_device_purge_preserves_other_devices_and_global_events(self) -> None:
        store = poc.Store()
        store.active = {UDID_A, UDID_B}
        store.add({"kind": "request", "udid": UDID_A, "value": "a"})
        store.add({"kind": "request", "udid": UDID_B, "value": "b"})
        store.add({"kind": "ready", "value": "global"})

        store.purge(UDID_A)
        snapshot = store.snapshot()

        self.assertEqual(snapshot["active"], [UDID_B])
        self.assertEqual(
            [(event["kind"], event.get("udid")) for event in snapshot["events"]],
            [("request", UDID_B), ("ready", None)],
        )
        self.assertEqual(
            snapshot["bytes"],
            sum(len(json.dumps(event).encode()) for event in snapshot["events"]),
        )

    def test_event_arriving_after_device_purge_is_rejected(self) -> None:
        store = poc.Store()
        store.active = {UDID_A}
        store.add({"kind": "request", "udid": UDID_A})
        store.purge(UDID_A)
        sequence_after_purge = store.seq

        store.add({"kind": "response", "udid": UDID_A})

        self.assertEqual(store.seq, sequence_after_purge)
        self.assertEqual(store.snapshot()["events"], [])


class HTTPHarnessTests(unittest.TestCase):
    class FakeSocket:
        def __init__(self, request: bytes, *, disconnect_after_body=False):
            self.request = io.BytesIO(request)
            self.response = bytearray()
            self.disconnect_after_body = disconnect_after_body
            self.send_count = 0

        def makefile(self, mode, buffering=None):
            if "r" in mode:
                return self.request
            raise AssertionError(f"unexpected makefile mode {mode}")

        def sendall(self, data):
            self.send_count += 1
            self.response.extend(data)
            if self.disconnect_after_body and self.send_count >= 2:
                raise OSError("synthetic viewer disconnect")

        def settimeout(self, timeout):
            pass

    class FakeServer:
        server_name = "127.0.0.1"
        server_port = 0

    def setUp(self) -> None:
        self.store = poc.Store(max_bytes=32_768, max_records=32)
        self.store.active = {UDID_A}
        self.token = "synthetic-test-token"

    def request(
        self,
        path: str,
        headers: dict[str, str] | None = None,
        *,
        disconnect_after_body: bool = False,
    ) -> tuple[int, dict[str, str], bytes]:
        lines = [f"GET {path} HTTP/1.1", "Host: 127.0.0.1"]
        lines.extend(f"{name}: {value}" for name, value in (headers or {}).items())
        request = ("\r\n".join(lines) + "\r\n\r\n").encode()
        socket = self.FakeSocket(
            request, disconnect_after_body=disconnect_after_body
        )
        poc.handler(self.store, self.token)(
            socket, ("127.0.0.1", 12345), self.FakeServer()
        )
        head, separator, body = bytes(socket.response).partition(b"\r\n\r\n")
        self.assertEqual(separator, b"\r\n\r\n")
        head_lines = head.decode().split("\r\n")
        status = int(head_lines[0].split()[1])
        response_headers = {
            name.strip(): value.strip()
            for name, value in (line.split(":", 1) for line in head_lines[1:])
        }
        return status, response_headers, body

    def authorized(self, **extra: str) -> dict[str, str]:
        return {"Authorization": "Bearer " + self.token, **extra}

    def read_sse_snapshot(self, body: bytes) -> dict:
        stream = io.BytesIO(body)
        self.assertEqual(stream.readline(), b"event: capture\n")
        data_line = stream.readline()
        self.assertTrue(data_line.startswith(b"data: "))
        self.assertEqual(stream.readline(), b"\n")
        return json.loads(data_line.removeprefix(b"data: "))

    def test_http_requires_bearer_token_and_rejects_browser_origin(self) -> None:
        status, _, _ = self.request("/snapshot")
        self.assertEqual(status, 401)

        status, _, _ = self.request(
            "/snapshot", self.authorized(Origin="https://attacker.invalid")
        )
        self.assertEqual(status, 403)

        status, headers, _ = self.request("/snapshot", self.authorized())
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_disconnect_does_not_stop_capture_and_reconnect_replays_after_cursor(self) -> None:
        self.store.add({"kind": "request", "udid": UDID_A, "value": "first"})
        status, _, first_body = self.request(
            "/events?after=0",
            self.authorized(),
            disconnect_after_body=True,
        )
        self.assertEqual(status, 200)
        first = self.read_sse_snapshot(first_body)
        self.assertEqual([event["value"] for event in first["events"]], ["first"])

        self.assertFalse(self.store.closed)
        self.store.add({"kind": "response", "udid": UDID_A, "value": "second"})

        status, _, second_body = self.request(
            f"/events?after={first['latest']}",
            self.authorized(),
            disconnect_after_body=True,
        )
        self.assertEqual(status, 200)
        second = self.read_sse_snapshot(second_body)
        self.assertEqual([event["value"] for event in second["events"]], ["second"])


class InspectorServerTests(unittest.TestCase):
    class FakeRequest:
        def __init__(self):
            self.closed = False
            self.timeout = None

        def close(self):
            self.closed = True

        def settimeout(self, timeout):
            self.timeout = timeout

    def server_without_socket(self):
        server = object.__new__(poc.InspectorServer)
        server.slots = poc.threading.BoundedSemaphore(8)
        return server

    def test_ninth_concurrent_inspector_is_rejected(self) -> None:
        server = self.server_without_socket()
        requests = [self.FakeRequest() for _ in range(9)]
        with mock.patch.object(socketserver.ThreadingMixIn, "process_request") as start:
            for request in requests:
                server.process_request(request, ("127.0.0.1", 12345))

        self.assertEqual(start.call_count, 8)
        self.assertTrue(requests[-1].closed)
        self.assertFalse(any(request.closed for request in requests[:8]))

    def test_inspector_sets_timeout_and_releases_completed_slot(self) -> None:
        server = self.server_without_socket()
        connection = self.FakeRequest()
        with mock.patch.object(
            socketserver.TCPServer,
            "get_request",
            return_value=(connection, ("127.0.0.1", 12345)),
        ):
            returned, _ = server.get_request()
        self.assertIs(returned, connection)
        self.assertEqual(connection.timeout, 5)

        self.assertTrue(server.slots.acquire(blocking=False))
        with mock.patch.object(socketserver.ThreadingMixIn, "process_request_thread"):
            server.process_request_thread(connection, ("127.0.0.1", 12345))
        acquired = 0
        while server.slots.acquire(blocking=False):
            acquired += 1
        self.assertEqual(acquired, 8)


class IdentityTests(unittest.TestCase):
    @staticmethod
    def proc(pid: int, ppid: int, start: list[int], path: str) -> dict:
        return {"pid": pid, "ppid": ppid, "start": start, "path": path}

    def test_selected_simulator_descendant_is_attributed(self) -> None:
        processes = {
            10: self.proc(10, 20, [1, 10], "/App/MyApp"),
            20: self.proc(20, 100, [1, 20], "/System/WebKit.Networking"),
            100: self.proc(100, 1, [1, 100], "/System/launchd_sim"),
        }
        boots = {UDID_A: {"pid": 100, "start": [1, 100]}}

        with mock.patch.object(identity, "process", side_effect=processes.get):
            result = identity.identify(10, boots)

        self.assertEqual(
            result,
            {
                "udid": UDID_A,
                "pid": 10,
                "process": "MyApp",
                "process_start": [1, 10],
                "boot_pid": 100,
                "boot_start": [1, 100],
                "attribution": "simulator-process",
            },
        )

    def test_host_and_other_simulator_helpers_are_not_attributed(self) -> None:
        boots = {UDID_A: {"pid": 100, "start": [1, 100]}}
        host = {
            30: self.proc(30, 1, [1, 30], "/usr/libexec/nsurlsessiond"),
        }
        other_simulator = {
            40: self.proc(40, 200, [1, 40], "/System/WebKit.Networking"),
            200: self.proc(200, 1, [1, 200], "/System/launchd_sim"),
        }

        with mock.patch.object(identity, "process", side_effect=host.get):
            self.assertIsNone(identity.identify(30, boots))
        with mock.patch.object(identity, "process", side_effect=other_simulator.get):
            self.assertIsNone(identity.identify(40, boots))

    def test_source_pid_reuse_is_rejected_by_final_start_time_fence(self) -> None:
        source_calls = 0
        processes = {
            100: self.proc(100, 1, [1, 100], "/System/launchd_sim"),
        }

        def process(pid: int):
            nonlocal source_calls
            if pid == 10:
                source_calls += 1
                start = [1, 10] if source_calls == 1 else [2, 10]
                return self.proc(10, 100, start, "/App/MyApp")
            return processes.get(pid)

        with mock.patch.object(identity, "process", side_effect=process):
            self.assertIsNone(
                identity.identify(10, {UDID_A: {"pid": 100, "start": [1, 100]}})
            )

    def test_source_reparented_during_walk_is_rejected(self) -> None:
        source_calls = 0

        def process(pid: int):
            nonlocal source_calls
            if pid == 10:
                source_calls += 1
                parent = 20 if source_calls == 1 else 1
                return self.proc(10, parent, [1, 10], "/usr/libexec/nsurlsessiond")
            if pid == 20:
                return self.proc(20, 100, [1, 20], "/System/transient-parent")
            if pid == 100:
                return self.proc(100, 1, [1, 100], "/System/launchd_sim")
            return None

        with mock.patch.object(identity, "process", side_effect=process):
            self.assertIsNone(
                identity.identify(10, {UDID_A: {"pid": 100, "start": [1, 100]}})
            )

    def test_reused_boot_pid_with_changed_start_time_is_rejected(self) -> None:
        processes = {
            10: self.proc(10, 100, [1, 10], "/App/MyApp"),
            100: self.proc(100, 1, [2, 100], "/System/launchd_sim"),
        }
        with mock.patch.object(identity, "process", side_effect=processes.get):
            self.assertIsNone(
                identity.identify(10, {UDID_A: {"pid": 100, "start": [1, 100]}})
            )

    def test_boot_discovery_uses_exact_simctl_manager_and_runtime_path(self) -> None:
        def manager(command, **_kwargs):
            self.assertEqual(command[:3], ["xcrun", "simctl", "spawn"])
            return "100\n"

        def process(pid: int):
            return self.proc(pid, 1, [1, pid], "/sbin/launchd_sim")

        with (
            mock.patch.object(identity.subprocess, "check_output", side_effect=manager),
            mock.patch.object(identity, "process", side_effect=process),
        ):
            boots = identity.simulator_boots({UDID_A})

        self.assertEqual(boots, {UDID_A: {"pid": 100, "start": [1, 100], "path": "/sbin/launchd_sim"}})

    def test_boot_discovery_reuses_exact_live_manager_fence(self) -> None:
        cached = {UDID_A: {"pid": 100, "start": [1, 100], "path": "/sbin/launchd_sim"}}
        with (
            mock.patch.object(identity.subprocess, "check_output") as query,
            mock.patch.object(identity, "process", return_value=self.proc(100, 1, [1, 100], "/sbin/launchd_sim")),
        ):
            self.assertEqual(identity.simulator_boots({UDID_A}, cached), cached)
        query.assert_not_called()

    def test_boot_discovery_rejects_host_process_named_launchd_sim(self) -> None:
        with (
            mock.patch.object(identity.subprocess, "check_output", return_value="300\n"),
            mock.patch.object(identity, "process", return_value=self.proc(300, 1, [1, 300], "/tmp/fake/launchd_sim")),
        ):
            self.assertEqual(identity.simulator_boots({UDID_A}), {})


class InventoryFailureTests(unittest.TestCase):
    class FakeChild:
        def __init__(self, *args, **kwargs):
            self.returncode = None
            self.stdout: list[str] = []
            write_fd = kwargs["pass_fds"][0]
            os.write(write_fd, b'{"kind":"ready"}\n')

        def poll(self):
            return self.returncode

        def terminate(self):
            self.returncode = -15

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            self.returncode = -9

    class FakeServer:
        server_port = 32123
        daemon_threads = True

        def __init__(self, *args, **kwargs):
            pass

        def serve_forever(self):
            pass

        def shutdown(self):
            pass

        def server_close(self):
            pass

    def run_mocked(
        self,
        store: poc.Store,
        udids: list[str],
        inventory_step,
        process_step=None,
    ) -> None:
        calls = 0
        signal_callbacks = []
        owner_locks = []
        real_open = open

        def devices():
            nonlocal calls
            calls += 1
            if calls == 1:
                return {udid: "Booted" for udid in udids}
            return inventory_step(signal_callbacks[0])

        def tracking_open(*args, **kwargs):
            opened = real_open(*args, **kwargs)
            owner_locks.append(opened)
            return opened

        args = SimpleNamespace(
            state=None,
            udid=udids,
            port=0,
            upstream_ca=None,
            helpers=False,
            bundle=None,
        )
        boots = {
            udid: {"pid": 100 + index, "start": [1, 100 + index]}
            for index, udid in enumerate(udids)
        }

        def process(pid):
            boot = next((value for value in boots.values() if value["pid"] == pid), None)
            if process_step is not None:
                return process_step(pid, boot)
            if boot is None:
                return None
            return {
                "pid": pid,
                "ppid": 1,
                "start": boot["start"],
                "path": "/System/launchd_sim",
            }

        with tempfile.TemporaryDirectory() as directory:
            args.state = directory
            with (
                mock.patch.object(poc, "Store", return_value=store),
                mock.patch.object(poc, "devices", side_effect=devices),
                mock.patch.object(
                    poc,
                    "simulator_boots",
                    return_value=boots,
                ),
                mock.patch.object(poc, "process", side_effect=process),
                mock.patch.object(poc, "simctl", return_value=""),
                mock.patch.object(poc.subprocess, "Popen", self.FakeChild),
                mock.patch.object(poc, "InspectorServer", self.FakeServer),
                mock.patch.object(
                    poc.signal,
                    "signal",
                    side_effect=lambda _signal, callback: signal_callbacks.append(callback),
                ),
                mock.patch("mitmproxy.certs.CertStore.from_store"),
                mock.patch("builtins.open", side_effect=tracking_open),
                mock.patch("builtins.print"),
            ):
                poc.run(args)
            for opened in owner_locks:
                opened.close()

    def test_inventory_error_changes_status_without_purging_selected_device(self) -> None:
        store = poc.Store()

        def unavailable(stop_capture):
            stop_capture()
            raise OSError("synthetic inventory failure")

        self.run_mocked(store, [UDID_A], unavailable)

        self.assertEqual(store.status, "inventory_unavailable")
        self.assertEqual(store.active, {UDID_A})

    def test_unreadable_process_is_not_evidence_of_shutdown(self) -> None:
        store = poc.Store()
        store.active = {UDID_A}
        store.add({"kind": "request", "udid": UDID_A, "value": "keep"})
        def still_booted(stop_capture):
            stop_capture()
            return {UDID_A: "Booted"}
        self.run_mocked(store, [UDID_A], still_booted, process_step=lambda *_: None)
        self.assertEqual(store.active, {UDID_A})
        self.assertTrue(any(e.get("value") == "keep" for e in store.snapshot()["events"]))

    def test_identity_lookup_exception_declines_capture(self) -> None:
        with mock.patch.object(identity, "process", side_effect=OSError("metadata unavailable")):
            self.assertIsNone(identity.identify(123, {UDID_A: {"pid": 100, "start": [1, 100]}}))

    def test_only_exact_shutdown_device_is_purged(self) -> None:
        store = poc.Store()
        store.active = {UDID_A, UDID_B}
        store.add({"kind": "request", "udid": UDID_A, "value": "a"})
        store.add({"kind": "request", "udid": UDID_B, "value": "b"})

        def one_shutdown(stop_capture):
            stop_capture()
            return {UDID_A: "Shutdown", UDID_B: "Booted"}

        self.run_mocked(store, [UDID_A, UDID_B], one_shutdown)

        snapshot = store.snapshot()
        self.assertEqual(store.active, {UDID_B})
        self.assertFalse(
            any(event.get("udid") == UDID_A for event in snapshot["events"])
        )
        self.assertTrue(
            any(event.get("udid") == UDID_B for event in snapshot["events"])
        )
        self.assertTrue(
            any(
                event.get("kind") == "simulator_shutdown"
                and event.get("simulator") == UDID_A
                for event in snapshot["events"]
            )
        )

    def test_reboot_between_inventory_polls_purges_original_boot(self) -> None:
        store = poc.Store()
        store.active = {UDID_A}
        store.add({"kind": "request", "udid": UDID_A, "value": "old boot"})

        def still_booted(stop_capture):
            stop_capture()
            return {UDID_A: "Booted"}

        def rebooted_process(pid, boot):
            return {
                "pid": pid,
                "ppid": 1,
                "start": [2, pid],
                "path": "/System/launchd_sim",
            }

        self.run_mocked(
            store,
            [UDID_A],
            still_booted,
            process_step=rebooted_process,
        )

        snapshot = store.snapshot()
        self.assertEqual(store.active, set())
        self.assertFalse(
            any(event.get("udid") == UDID_A for event in snapshot["events"])
        )
        self.assertTrue(
            any(
                event.get("kind") == "simulator_shutdown"
                and event.get("simulator") == UDID_A
                for event in snapshot["events"]
            )
        )


if __name__ == "__main__":
    unittest.main()
