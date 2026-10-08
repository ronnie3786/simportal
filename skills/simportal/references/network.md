<!-- Bundled from docs/network.md; regenerate with npm run skill:sync in SimPortal. -->

# Simulator network capture

SimPortal can capture HTTP and HTTPS traffic from every booted iOS Simulator without changing the target app. It uses mitmproxy local capture, a private SimPortal CA trusted only inside each enrolled simulator, and OS process ancestry to attribute every retained event to one exact simulator boot.

Capture is enabled by default. If its optional pinned runtime is absent, simulator streaming and control continue normally and the network status is `setup_required`. Install it explicitly on the simulator Mac:

The checked-in capture runtime is currently supported and verified on Apple silicon Macs. SimPortal's other features retain their existing macOS support.

```sh
simportal network setup
simportal start
simportal network status --json
```

Setup creates a private Python 3.12 environment under SimPortal's private home. The complete dependency graph is version-locked and hash-checked, including `mitmproxy==12.2.3`, `mitmproxy-rs==0.12.11`, and `mitmproxy-macos==0.12.11`; startup validates the installed graph against that lock. Setup uses `uv` when available, including uv's managed Python 3.12, and otherwise requires `python3.12` on PATH. It also creates SimPortal's private interception CA. It does not add that CA to the macOS trust store and does not change the host HTTP proxy. macOS may ask the operator to approve Mitmproxy Redirector in **Login Items & Extensions**. Status remains `approval_required` until the local-capture helper can start.

No HTTP read route installs packages, prompts for approval, or changes trust. To turn capture off, set `"networkCapture":{"enabled":false}` in `~/.simportal/config.json` and restart SimPortal.

Private development CAs can be added without weakening public-root verification by listing PEM files in the operator's private config, for example `"networkCapture":{"upstreamCAFiles":["/private/path/fixture-root.pem"]}`. SimPortal builds a private bundle containing certifi's normal public roots plus those files. Paths and certificate contents are never returned by the API. The default list is empty; duplicate paths and inputs beyond the bounded count, per-file size, or 8 MiB aggregate limit are rejected.

## Lifecycle and isolation

The SimPortal server owns one helper process for the Mac, independent of browsers and viewers. Closing a viewer does not stop capture or clear history. The server uses exact `simctl spawn <UDID> launchctl managerpid` results plus libproc PID, start time, and executable-path fencing, then caches each identity only while that exact process remains live:

1. A newly booted simulator receives a new capture epoch.
2. SimPortal adds its private CA to that exact simulator keychain and adds the fenced boot identity to the helper's allowlist.
3. The helper routes local connections but decrypts and records only processes whose live ancestry reaches an enrolled, unchanged simulator boot. An unknown identity, PID reuse, unreadable process, host process, or excluded simulator is forwarded without decryption or logging.
4. A confirmed shutdown or changed boot identity purges that UDID's events and changes its epoch. Other simulators and their streams continue.

The helper and boot resolver source are copied into one private per-run directory before launch, so a source update cannot split their attribution semantics. An exclusive helper lock prevents overlapping redirectors. A parent-liveness pipe shuts the helper down if the server disappears; normal shutdown first publishes an empty allowlist, then signals only a child whose PID and process start still match. A crash produces `helper_failed`, retains existing history until each simulator shuts down, and retries with bounded exponential backoff. Existing connections can disconnect when the OS redirector helper exits. New connections go direct until recovery.

Before SimPortal launches an app through its API or durable preview workflow, it waits a bounded time for capture enrollment. The launch still proceeds if setup, extension approval, trust, identity, or helper readiness is unavailable. The launch response reports the observed `networkCapture` state; it never claims capture succeeded merely because the app launched.

## Coverage and security boundaries

- HTTPS decryption requires the target connection to use the simulator keychain's normal trust evaluation. Certificate-pinned requests remain pinned and can fail under interception. SimPortal reports the TLS rejection as a capture event and does not bypass pinning.
- Plain and gzip Server-Sent Events are observed incrementally while bytes continue to the app. A long-running stream is not buffered until completion.
- Requests to `127.0.0.1` and `localhost` bypass local capture on the validated macOS configuration. Bind a development service to an appropriate interface when inspection is required.
- HTTP/2 requests are captured. HTTP/3 and WebSocket message bodies are not certified capture surfaces.
- WebKit and background networking processes are attributed to the exact simulator through OS ancestry. SimPortal does not guess which app initiated traffic in a shared helper.
- Credential-like headers, query fields, and JSON keys are redacted. Binary bodies are omitted. Text previews are bounded. Capture remains sensitive operator data and the API is restricted to service-token, browser-session, or owner-level tailnet authentication.

Each device retains at most 8 MiB and 4,096 events in RAM. The helper and server also apply overall bounds of 64 MiB and 32,768 events. API pages contain at most 256 events and 2 MiB. Eviction advances the cursor gap and causes `reset:true`; it does not grow memory or block application traffic.

## API use

Check `GET /api/capabilities`, then `GET /api/network/status`. Both are authenticated. Every status and device response includes the durable `serverId`; a client should validate it on every response.

Read one exact simulator only:

```text
GET /api/devices/<exact-udid>/network?after=0&limit=256
GET /api/devices/<exact-udid>/network?after=<next>&epoch=<epoch>&limit=256
```

Names, slugs, aliases, prefixes, and focus selectors are refused on this route. Keep the returned `epoch` and `next`. `reset:true` means the requested epoch is stale, the cursor fell behind eviction, the cursor is ahead of the retained sequence, or the simulator shut down. On shutdown the response always has a new epoch, `events:[]`, and `reset:true`.

`POST /api/devices/<exact-udid>/network/retry` rechecks inventory, CA trust, and helper recovery without downloading anything. Normal automatic reconciliation should make it unnecessary.

See the exact response fields and state enumeration in the [API reference](api.md#network-capture).
