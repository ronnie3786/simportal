# POC validation status, October 7, 2026

**Decision: transport is feasible; hold the integration decision until the
macOS local-capture and real-app checks finish.** The installed network
extension is waiting for user approval, so no simulator interception or BetBot
compatibility result is claimed yet.

| Check | Observed result |
| --- | --- |
| Existing SimPortal tests | 100 passed. |
| POC streaming, scope, lifecycle and inspector tests | 38 passed, including resource-warning checks. |
| Actual HTTPS through mitmproxy | Passed with upstream verification enabled. Synthetic JSON request and response reached the client intact; logged credential fields were redacted. |
| Actual plain SSE through mitmproxy | Third event arrived at the client in 523 ms; inspector events existed before the response ended. |
| Actual gzip SSE through mitmproxy | Third event arrived at the client in 525 ms; inspector events existed before the response ended. |
| Long compressed SSE | 1,200 events across more than 64 KiB decoded data observed in a unit test while preview storage stayed capped at 64 KiB. |
| Simulator baseline without interception | iOS 26.2 synthetic client completed JSON, SSE, gzip SSE, 200,012-byte response, and genuinely pinned HTTPS successfully. First SSE data arrived in 38 ms (plain) and 43 ms (gzip), with chunks spread over approximately 2.8 seconds. |
| Unknown/host/other-simulator processes | Unit tests reject attribution; PID reuse, reparenting, and changed simulator boots are fenced. Live extension check pending. |
| Viewer close/reopen | Replay and retained RAM traffic passed harness tests; real app check pending. |
| Shutdown/quick reboot | Exact-device purge and stale-event rejection passed harness tests. Inventory failure does not purge. Live simulator check pending. |
| CA setup and initial app launch | Code targets the exact selected boot and launches only after helper readiness. Live interception check pending. |
| BetBot | Existing 2.0.1 (76) development build installed in an isolated test simulator, without modifying the app. Capture check pending. |
| True pinning under interception | Negative test prepared; direct pinned request baseline passed. Interception result pending. |
| WebKit/background helpers, two simultaneous simulators | Prepared for live testing; not yet verified. Initiating-app attribution for shared helpers is not claimed. |
| Helper crash and recovery | Status/retention behavior implemented; actual connectivity recovery is unverified. |
| Remote First Mate transport and UI | Deferred to integration, per scope. POC inspector is authenticated and loopback-only. |
| HTTP/2, HTTP/3, WebSocket coverage | Not measured yet. Do not infer support from successful HTTP/1.1 tests. |

The live transport tests use a loopback explicit proxy and an explicitly mocked
OS identity. They exercise the real mitmproxy TLS/HTTP streaming pipeline but
do not stand in for macOS local capture, simulator isolation, or real-app
compatibility. Run them with the installed environment's Python:

```sh
python experiments/network-capture/check_transport.py
```

No target-app capture SDK was added, no host CA trust was changed, and no
production SimPortal server or First Mate UI was replaced. The synthetic
client, local certificates, and private runtime state stay outside Git.

## Remaining acceptance checks

1. Approve Mitmproxy Redirector's macOS network extension and proxy
   configuration, then run the simulator probe with capture enabled.
2. Confirm unchanged JSON/large response bytes, live plain/gzip SSE events,
   and a clean pinned-request failure while other requests still work.
3. Run the same synthetic app on two simulators. Confirm exact UDID/process
   attribution, a host-traffic negative control, and WebKit behavior.
4. Capture BetBot startup and real HTTPS API calls using the unmodified build.
5. Close/reopen the inspector, relaunch the app, shut down only a test
   simulator, and verify retention/purge against actual runtime behavior.
6. Stop and crash the exact capture helper in controlled tests, then verify
   new app requests recover and capture health never falsely reports success.
7. Follow the [manual guide](README.md) on the other Mac with the company app
   and compare its HTTPS/SSE behavior with Proxyman.

Only after those results should the default-on capture manager and slide-out
First Mate network UI be implemented.
