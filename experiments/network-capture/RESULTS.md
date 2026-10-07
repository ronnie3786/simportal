# POC validation, October 7, 2026

**Decision: the core SimPortal capture approach is validated.** An unmodified
development app can be intercepted per simulator, HTTPS can be decrypted, and
SSE can be observed live without buffering it until completion. The next gate
before full client integration is the production-app compatibility check on
a second Mac using the [manual guide](README.md).

## Measured checks

| Check | Observed result |
| --- | --- |
| Sample app, unmodified development build | 276 captured requests completed with HTTP 200 over HTTP/2, with no capture request errors in that sample. Payloads stayed private. |
| Capture before initial app launch | Harness started capture, then launched the synthetic app. All four ordinary URLSession startup requests and its WebKit request were captured. |
| Normal app relaunch | The sample app relaunched with a new PID; new successful requests were captured by the same running helper. Prior history remained. |
| Plain SSE on the simulator | All 12 events captured live, before the response closed. Median server-to-observer lag 1.18 ms; maximum 12.14 ms. |
| Gzip SSE on the simulator | All 12 events captured live, before the response closed. Median server-to-observer lag 1.44 ms; maximum 13.11 ms. |
| Client streaming behavior | Plain/gzip data reached the app after approximately 102/99 ms, with chunks spread over 2.8 seconds. Both streams closed successfully after approximately 15 seconds. |
| Request/response data | Synthetic JSON reached the client intact. Known credential fields were absent from recorded metadata/bodies. A 200,012-byte response reached the client while the stored preview stayed capped. |
| True certificate pinning | Exact-leaf pin passed without interception and failed under interception. Other requests still succeeded. The inspector reported the TLS rejection. |
| WebKit | WKWebView request decrypted and attributed to the correct simulator and the WebKit networking process. The initiating app is not guessed for shared helpers. |
| Two simulators, same app | Each produced five completed requests and 24 SSE events, attributed to its own exact UDID/process. |
| Excluded simulator and host control | Both completed requests normally and were absent from capture. The excluded simulator's exact certificate pin still passed. |
| Viewer disconnect/reconnect | Requests made while the viewer was closed remained available when it reopened. |
| Shutdown cleanup | Shutting down A removed all of A's traffic while retaining B's five requests. Shutting down B cleared the remaining traffic and reported simulators_shutdown. |
| Capture helper crash | Helper killed during active SSE. Inspector reported helper_failed and retained history. On relaunch, all five synthetic requests completed directly, including the real pinned request. Existing streams can disconnect when the proxy dies. |
| Safe long compressed streams | 1,200 SSE events across more than 64 KiB decoded data observed in a unit test while preview storage stayed at 64 KiB. |
| Isolation/error paths | Tests cover host/unselected processes, PID reuse, reparenting, changed boots, unreadable identity, inventory failure, stale events, and bounded storage/clients. |
| Frozen adapter, final smoke | Touching the source addon during capture did not reload it. One ready event, five completed requests, 24 live SSE events, no request errors, and the expected pinned TLS rejection. |
| Automated checks | 40 POC tests and 100 existing SimPortal tests passed. Shell syntax, skill-bundle checks, and source secret scan passed. |
| Existing environment | Tests ran alongside Tailscale's enabled network extension. All four originally booted simulators remained booted. Only the two POC simulators were shut down. |

Timing numbers are observations from this local test, not throughput or latency
guarantees. The synthetic client ran on iOS 26.2. The helper used mitmproxy
12.2.3 with mitmproxy-rs/mitmproxy-macos 0.12.11.

## Findings that change the implementation plan

- The fixture at 127.0.0.1 bypassed local capture on this Mac. The same fixture
  worked when bound to the Mac's network-interface address. Localhost backends
  need a separate routing solution or must be shown as an explicit coverage gap.
- Passing only a fixture CA to mitmproxy replaces its normal trusted-root file.
  The POC now combines normal public roots with the fixture CA in a private
  bundle. Upstream certificate validation stays enabled.
- mitmproxy watches addon files for changes. The supervisor now freezes its
  adapter and imports into a private per-run directory so a source update cannot
  replace the active attribution gate.
- Unknown process identity must mean no capture. Attribution errors forward
  traffic untouched; they do not grant permission to decrypt. An unreadable
  process alone is not proof of shutdown and must not erase history.
- Capture belongs to a simulator boot, independent of the viewer or app PID.
  The production manager should own one helper per Mac, attach exact simulator
  boot identities, start before app launch, and report capture failures clearly.

## Remaining scope and manual acceptance

The production app is not installed on the test Mac. Compare the exact same development
build, simulator, and screens with Proxyman using the manual guide. Verify normal
HTTPS, login, WebView-backed screens, and the feature that streams SSE. A real
pin remains a compatibility gate; installing a CA does not remove it.

HTTP/3, WebSocket message inspection, and background URLSession transfers are
not certified by these tests. Shared-helper process attribution is available;
initiating-app attribution for those helpers is not claimed. The production
design needs explicit coverage/unsupported states instead of promising every
connection is visible.

The POC inspector is authenticated and loopback-only. Existing client
authentication, remote transport, the default-on lifecycle integration, and the
slide-out network UI remain the next implementation phase. No production
SimPortal server or client UI was replaced, and no capture SDK was added to
the sample app or any other target app.

Captured payloads, fixture certificates, CA keys, native test binaries, and
runtime evidence remain outside Git. The repository contains only the POC
source, synthetic tests, instructions, and this sanitized result summary.
