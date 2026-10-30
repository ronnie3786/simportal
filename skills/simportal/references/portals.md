<!-- Bundled from docs/portals.md; regenerate with npm run skill:sync in SimPortal. -->

# Durable portal API, protocol v1

SimPortal accepts a **compiled iOS simulator `.app` on the server's Mac**, stages its bytes, then owns an asynchronous create → boot → install → launch → verify operation. HTTP, CLI and MCP share this one engine. It does not compile, download runtimes, select a different global Xcode, change focus, or integrate with another workflow product.

Requires **Node 22.13+**, including its built-in SQLite module. No npm dependencies. Application clients should also read [API models/authentication/SSE](api.md) and the [Companion/application adapter guide](integration.md).

For multiple checkpoints in one feature/session, use the [checkpoint build catalog](builds.md): register an immutable build without booting anything, then preview it later with `portal start --build-id`. Capabilities expose the approved intake directories and current disk admission status.

## Enable artifact handoff

Merge a `lifecycle` section into the server's existing `~/.simportal/config.json` (or `$SIMPORTAL_HOME/config.json`). Preserve the token and other settings:

```json
{
  "lifecycle": {
    "artifactRoots": ["/absolute/path/to/approved/simulator-builds"],
    "concurrency": 1,
    "minFreeBytes": 20000000000
  }
}
```

Coordinate a server restart to load code/configuration changes. Set `DEVELOPER_DIR` **before startup**. The server pins its developer directory; changing a later client's environment does not change that server. Consult `GET /api/capabilities` rather than assuming the CLI's `doctor` describes the running server.

Artifact roots default to **none**. Start requests require the privileged service token, not browser cookies or Tailscale identity alone. Allowlisting a root authorizes copying compiled apps beneath it. Keep secrets and untrusted writable trees outside those roots. This is a trusted, same-host build handoff, not an upload or arbitrary URL-fetch service.

The path must resolve within an allowed root. V1 accepts regular-file app trees, not archives, symlinks inside bundles, FIFOs, or device IPAs. It checks the executable's simulator platform/native architecture and deployment target, the exact available runtime/device type, helper/toolchain, storage limits and free space before simulator effects. Dependencies inside an app are still subject to the actual install/launch checks; this is not a complete app verifier.

Supply immutable build outputs. Bytes are staged when the worker reaches `staging_app`, not at HTTP acceptance time. Editing the source while queued can change which build is staged. Modification detected during copying fails staging. Once copied, SimPortal uses only its private, read-only-file copy. `artifact.digest` identifies that staged tree; `source.revision` is **caller-reported**, not proof of how it was compiled.

## Optional: slim preview simulators

Each preview creates a new simulator, and a stock iOS simulator idles at about 4 GB with roughly 200 background processes. With [simslim](https://github.com/MobAI-App/simslim) (MIT) installed, SimPortal can boot each new preview simulator with about 168 of its background services disabled (Siri, Spotlight, iCloud, widgets, Photos analysis, News and Weather, telemetry). Measured on an iPhone 17 Pro / iOS 26.2 simulator: 4.1 GB idle became 1.35 GB, and CPU used in the 3 minutes after boot went from 96 s to 29 s.

```bash
go install github.com/mobai-app/simslim/cmd/simslim@v0.13.0
```

```json
{
  "lifecycle": {
    "slim": {
      "enabled": true,
      "binary": "/Users/you/go/bin/simslim",
      "profile": "/Users/you/.simportal/simslim-previews.json"
    }
  }
}
```

It's off unless `enabled` is `true`. `binary` and the optional `profile` must be absolute paths, since a launchd service rarely has `~/go/bin` on its `PATH`. A profile keeps services a project needs, for example `{"name": "previews", "except": ["photos"]}` keeps the photo picker working; `simslim profiles` lists the categories. `timeoutMs` defaults to 600000.

Slimming runs inside the `booting` step on the portal's own new simulator only, and its `booting` receipt carries `slim: {applied, profile}`. If simslim fails, the error is recorded in that receipt and the simulator boots stock, so a preview never fails because of it. Nothing else on the Mac changes: no sudo, no SIP change, no edits to Xcode or the shared runtime. `simslim off <udid>` restores one simulator. Slimmed previews lose Siri and speech, push, iCloud, StoreKit, widgets and Live Activities, and Spotlight unless the profile keeps them.

## Start, observe, stop

```sh
simportal capabilities --json

# Generate once and retain this ID plus the complete request payload before submitting.
REQUEST_ID="$(uuidgen)"
simportal portal start \
  --app /absolute/path/to/approved/simulator-builds/Example.app \
  --name "Checkout preview" \
  --type com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
  --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2 \
  --request-id "$REQUEST_ID" \
  --reference feature-123:build-456 --revision reported-revision --json

simportal operation watch <operation-id> --jsonl --timeout 300
simportal operation status <operation-id> --json
simportal portal status <portal-id> --json
simportal portal list --reference feature-123:build-456 --json

# Generate/persist a separate UUID for each logical control action before sending.
simportal operation cancel <operation-id> --request-id '<retained-cancel-request-uuid>' --json
simportal portal stop <portal-id> --mode shutdown --request-id '<retained-stop-request-uuid>' --json
```

Start returns immediately after durable acceptance. A timeout/disconnected observer **does not cancel work**. Watch reconnects with its last sequence; `--timeout` is a bounded observation window, not an operation deadline. Watch exit codes: 0 successful/cancelled terminal observation, 1 failed/interrupted/unknown, 3 observation timeout. Watch prints JSONL with `--jsonl` or `--json`.

Repeat the **same UUID and canonical payload** after a lost response, including a lost cancellation/stop response. Replays return the existing IDs and current status. Changed payload with an existing ID returns 409. IDs are shared across all mutation kinds. Names are not identities; a **new** start ID means a **new** owned simulator. Do not blindly turn an uncertain outcome into another start.

Start requests have no fuzzy selectors, implicit newest-runtime choice, existing-device reuse, alias writes or focus changes. Use exact IDs from capabilities. Returned viewer paths use the exact UDID, not a mutable name or slug. Opening the normal viewer retains its existing viewer behavior and authentication; no scoped embedding grant is implemented.

## HTTP routes

All routes require existing SimPortal authentication and Host validation. Cookie/identity mutations also require the existing same-origin checks. Start additionally requires token authentication. No new CORS exception or token-in-URL flow is added.

| Method | Path | Request / result |
|---|---|---|
| GET | `/api/capabilities` | Protocol/server identity, toolchain/helper digest, runtime/type compatibility, limits and lifecycle support |
| POST | `/api/portals` | Start body below; **202** with portal/operation IDs, snapshots, `statusPath`, `eventsPath` and `replayed` |
| GET | `/api/portals` | `?reference=&limit=25&after=<portal-id>`; `portals` and `nextCursor` (maximum 100 per page) |
| GET | `/api/portals/:id` | `portal`, current `operation`, and separately timestamped `observation` |
| GET | `/api/operations/:id` | `operation` snapshot, ordered steps, receipts, error, sequence and retained resources |
| GET | `/api/operations/:id/events` | SSE; `Last-Event-ID` or `?after=<sequence>` |
| POST | `/api/operations/:id/cancel` | `{ "requestId": "<uuid>" }`; **202**, inspect actual operation status |
| POST | `/api/portals/:id/stop` | `{ "requestId": "<uuid>", "mode": "stream" }` or `"shutdown"`; **202** with a new durable operation |

```json
{
  "requestId": "12345678-1234-4321-8123-123456789abc",
  "name": "Checkout preview",
  "appPath": "/absolute/path/to/approved/simulator-builds/Example.app",
  "deviceType": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
  "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-26-2",
  "source": {
    "reference": "feature-123:build-456",
    "revision": "reported-revision"
  }
}
```

`source` is optional for the direct `appPath` form. Alternatively send `buildId` instead of `appPath` and `source`; it must reference a ready registered build. The saved scope and provenance are inherited and cannot be overridden. See [build registration](builds.md#http-contract).

Unknown fields and malformed IDs fail with 400; missing resources with 404; conflicting IDs or active-operation conflicts with 409; full queue/ledger with 429; ledger failure with 503. Semantic preflight errors such as `artifact_roots_required`, `invalid_app`, `incompatible_runtime`, `deployment_target` or `low_disk` normally appear on the **accepted operation's failed snapshot**, not as a synchronous start error. Do not interpret 202 as successful completion.

Snapshots expose only bounded, public-safe errors. Raw command stderr is not stored in events or the ledger. Diagnose unexpected underlying platform errors locally. Keep credentials out of caller references, revisions and app metadata too.

## Progress and readiness

Operation statuses: `queued`, `running`, `cancel_requested`, `succeeded`, `failed`, `cancelled`, `interrupted`, `outcome_unknown`.

Start steps: `validating`, `staging_app`, `creating_simulator`, `booting`, `installing`, `launching`, `checking_stream`. Steps have `pending`, `running`, `succeeded`, `failed`, `skipped`, or `unknown` states. Intent is persisted before calling an effect; its receipt is persisted before notifying observers.

`progress.fraction` is always `null`. Completed-step counts are milestones, **not measured percentages or ETAs**. Events carry monotonic per-operation sequence, timestamp, step/state/status, bounded detail and elapsed time. Heartbeats keep a connection alive; they are not progress. Snapshot `execution.workerActive` and `execution.acceptingWrites` expose volatile worker/ledger health separately from persisted step state.

`portal.status: ready` is a **historical receipt**, requiring:

- A confirmed boot and install of the exact staged bundle/digest.
- A launch receipt with a positive PID.
- A bounded helper subscription receiving a structurally valid AVC configuration and IDR frame.
- A subsequent process-list observation matching that PID and bundle label in the exact owned simulator.

It does **not** mean a client decoded/displayed a frame, the app reached a particular screen, or the app will remain alive. Client display remains unobserved (`false` in the readiness receipt, `null` in current server observation). UI assertions remain the caller's responsibility. The probe releases its subscription afterward; unwatched devices are not continuously encoded. Current device state, helper readiness, viewer count and last-frame timestamp are separate from the saved ready result. A static screen can legitimately produce no new frames.

SSE emits `progress` events. If a cursor predates retained history or is ahead of the current sequence, `reset` carries a full operation snapshot and current sequence. Slow subscribers are disconnected rather than buffered without bound; reconnect or poll. Terminal streams end. Snapshots and events come from the same committed ledger state. Existing `/api/events` remains the separate, non-durable shelf/focus feed.

## Recovery, cancellation and retained data

SQLite commits the private ledger under `$SIMPORTAL_HOME/portals/`. The build catalog/cleanup uses ledger schema 3 with additive schema-1/schema-2 migrations. The first recorded simulator deletion moves it to schema 4, which older servers refuse to open. Preserve the full stopped ledger/artifacts before downgrading to older code. A separate SQLite exclusive lock allows one server writer for that home, even on different HTTP ports. Kernel locks disappear on process death; no PID guessing or stale lock-file deletion is needed. Corruption/open failures fail closed; never silently reset the ledger.

After restart:

- Untouched queued operations may start automatically.
- Finished operations and request receipts remain replayable.
- An unfinished side-effect intent (create/boot/install/launch/shutdown) becomes `outcome_unknown`.
- Other unfinished work becomes `interrupted`.
- **V1 does not automatically resume interrupted operations or replay a recorded side effect**, even if some earlier receipts are known.

Inspect the retained UDID, uniquely tagged `simulatorName`, steps and app diagnostics before any explicit retry. A create with no saved UDID must be reconciled manually; never adopt/delete a device merely because its display name resembles the request. A new request does not resume the old device. There is no auto-repair or reuse endpoint in v1.

Cancellation is cooperative. Queued cancellation is immediately `cancelled`. Running cancellation waits for the current bounded command/copy/probe to settle, saves its receipt, then skips subsequent steps. It does not kill a command and pretend to roll it back. A command failure/timeout with potentially partial effects stays `outcome_unknown`, even if cancellation was requested. Already-finished operations cannot be retroactively cancelled; use an explicit stop.

`mode: stream` disconnects current viewers and releases the helper; later viewers can reconnect. `mode: shutdown` additionally shuts down only the recorded owned simulator and verifies its observed Shutdown state. Stop is refused while another operation for the portal is active. If the previous result is uncertain, reconcile ongoing effects before issuing stop. Neither stop nor cancellation erases/deletes simulators, uninstalls apps or removes their login data. Closing an inspector/viewer likewise performs no device cleanup.

Artifacts, devices and request receipts are retained. There is no automatic expiry, device deletion or artifact garbage collection. Registered build copies can be explicitly deleted through [Storage and cleanup](builds.md#storage-and-explicit-cleanup); direct per-portal staged copies are not included. A person can explicitly delete a shut-down simulator, including a preview's own device, from **Machines** or [`POST /api/simulators/:udid/delete`](api.md#simulator-overview-and-deletion). The preview then becomes `simulator_deleted`: history and its build remain, a stop is refused, and seeing it again takes a new start. Default bounds:

- One lifecycle worker (configurable 1–4), plus 16 queued operations.
- 256 portals, 256 registered builds and up to 2,048 ordinary mutation receipts, plus 256 cleanup-only receipts. Deleted build tombstones still count toward catalog retention limits.
- 128 events per operation; oldest events roll off with explicit cursor reset. At most 128 simultaneous operation SSE observers; polling remains available.
- 2 GB per staged app, 8 GB total staged artifacts, 20,000 tree entries per app.
- 20 GB minimum free space before validation/create/boot and throughout copying.

These are admission checks, not disk reservations against other host activity. Staging/storage accounting is serialized. Do not lower the free-space limit just to force a test through. Stop the server before a deliberate ledger/artifact backup or archival; preserve the **whole ledger and artifacts together**, never remove the lock database under an active server, and reconcile retained devices before retiring their receipts. Storage exhaustion fails closed instead of silently evicting retry evidence.

## MCP

`get_capabilities`, `get_storage`, `delete_build`, `register_build`, `list_builds`, `get_build`, `start_portal`, `list_portals`, `get_portal`, `get_operation`, `cancel_operation`, `stop_portal`. MCP uses snake_case fields (`request_id`, `app_path`, `device_type`, `portal_id`, `operation_id`) and returns the same JSON contract. Start never waits for the lifecycle to finish. Existing device-control tools remain available.

## Validation

```sh
npm test

# Opt-in real-host test. Use an already-initialized toolchain and installed runtime.
# Creates an isolated server and a tiny scene-based app; never touches the live server.
node scripts/portal-smoke.js \
  --developer-dir /Applications/Xcode.app/Contents/Developer \
  --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2 \
  --type com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro
```

The smoke harness requires at least 20 GB free. It verifies immutable checkpoint registration, CLI retries/watch, the complete lifecycle from a saved build after its intake path is moved, exact app process plus first frame, a screenshot, restart replay, explicit stop, baseline booted devices and new simulator/fixture crash reports. Unlike the production API, this **test harness** explicitly deletes only its own confirmed throwaway device after a settled operation. Uncertain effects are retained for inspection. Evidence and its private client configuration stay outside Git. Inspect the screenshot for app-specific rendering; API readiness alone is not a UI assertion.

Scoped WebView grants, embedding UI, cross-machine transfer, auto-resume/reuse and Companion integration remain separate work.
