<!-- Bundled from docs/api.md; regenerate with npm run skill:sync in SimPortal. -->

# SimPortal API reference

This is the wire contract for application clients. Start with the [integration guide](integration.md), then use this reference alongside [builds](builds.md), [lifecycle/recovery](portals.md), [network capture](network.md), and the [device-control route table](agents.md#http-api). The [portable agent skill](agent-skill.md) bundles all of these documents.

## Connection and authentication

The host runs Node 22.13+ and the native helper on macOS with Xcode. The default local origin is `http://127.0.0.1:4280`; configured ports can differ. Remote clients use the operator-configured private HTTPS origin, normally through Tailscale Serve. The CLI and stdio MCP server connect to their **local** SimPortal configuration; neither is a remote HTTP/MCP endpoint selector. A remote application uses HTTP against the selected server, or runs CLI/MCP on that host through its existing authorized execution transport.

- Send `Authorization: Bearer <service-token>` on authenticated native/backend requests. `X-Simportal-Token` is also accepted. Keep the token in a private credential store and put it in headers in memory, not URLs, logs, source, agent transcripts or shell arguments. CLI/MCP read their host's private configuration automatically.
- Service tokens have broad control authority, not feature-, device- or build-scoped permissions. Scope metadata and `serverId` are identifiers, not credentials. Never distribute a service token to an untrusted webpage, iframe or project.
- Browser authentication uses an HttpOnly, SameSite cookie or configured Tailscale identity. Merely being on a tailnet is not automatic authorization. Cookie/identity writes retain same-origin checks. Host validation applies even to public routes. There is no general CORS allowance.
- **Both** `POST /api/builds` and `POST /api/portals` require token authentication, including a portal started with `buildId`. A browser cookie or Tailscale identity alone is insufficient. Other protected routes, including confirmed cleanup, accept normal browser authentication.
- `POST /api/login` takes `{ "token": "..." }` and sets a browser session cookie. Use only a trusted first-party login flow over the intended origin. A native HTTP session and a WebView do not automatically share authentication. Do not manufacture cookie values or assume a header on the first navigation authenticates later subresources/WebSockets.
- No integration should use the legacy static-page `?token=` login convenience: URLs can escape into history, logs and shared links. Returned viewer links do not contain credentials.
- Never forward credentials across a redirect or to a changed origin. A changed `serverId` requires reconciliation even if the origin stayed the same. A matching ID is not a replacement for TLS/authentication.

### General endpoints

| Method | Path | Result / behavior |
|---|---|---|
| GET | `/api/health` | Public `{ok:true,name:"simportal",version}`. Process health only, not toolchain/readiness proof |
| GET | `/api/session` | Public `{authenticated,via,user,host,tailnetUrl,localUrl,version,cliPath?}`; `cliPath` only when authenticated |
| POST | `/api/login` | Public token exchange; `{ok:true}` and session cookie |
| POST | `/api/logout` | Authenticated `{ok:true}`; expires the browser cookie, does not revoke the service token |
| GET | `/api/capabilities` | Authenticated capability snapshot below |
| GET | `/api/network/status` | Owner-level network-capture readiness, capabilities and bounds |
| GET | `/api/devices/:udid/network` | One exact UDID's retained capture page |
| POST | `/api/devices/:udid/network/retry` | Recheck local capture readiness for one exact UDID; never downloads dependencies |

Use `Content-Type: application/json` for JSON mutations. Ordinary request bodies are bounded to 2 MiB; the legacy raw zip install has its own larger bound. JSON responses are `no-store`. Unknown request fields are rejected on durable mutations; do not send Companion-only metadata to those endpoints.

## Discovery and compatibility

`GET /api/capabilities` returns:

| Field | Meaning |
|---|---|
| `protocolVersion` | Currently `1`; independent of package version and ledger schema |
| `serverId` | Persisted UUID for this server ledger; namespace all retained IDs with it |
| `buildCatalog` | `version:1`, `enabled`, `registrationCreatesSimulator:false`, `scopeFilters`, `provenance:"caller_reported"`, `handoff` |
| `buildCatalog.handoff` | `artifactRoots` absolute server-host paths, `layout`, `format:"ios-simulator-app-directory"` |
| `buildCleanup` | `version:1`, `path:"/api/storage"`, `uiPath:"/storage"`, `ageDays:14`, `automaticDeletion:false`, `scope:"registered_staged_copies_only"`, `retainsHistory:true` |
| `simulatorCleanup` | `version:1`, `path:"/api/simulators"`, `uiPath:"/machines"`, `fleetPath:"/api/fleet"`, `staleDays:7`, `automaticDeletion:false`, `scope:"shut_down_devices_in_default_set"`, `confirmation:"expected_last_used_at"` |
| `networkCapture` | `schemaVersion:1`, `available:true`, configured `enabled`, status/device paths, setup command, HTTPS/SSE/HTTP2 capabilities, coverage and memory/page limits. Availability describes this server version, not current helper readiness |
| `lifecycle` | `enabled`, `sameHostArtifacts:true`, `artifactRootsConfigured`, `freshDeviceOnly:true`, `autoResume:"queued_only"`, `scopedViewerGrants:false`, `readiness`, `limits` |
| `storage` | Disk snapshot below, or null when unavailable from the adapter |
| `toolchain` | `developerDir`, `xcode`, `coreSimulator`, `helperDigest`, `architecture`; can be null with `toolchainError` |
| `deviceTypes` | Objects with exact `id`, `name`, `family` and available type metadata |
| `runtimes` | Available installed runtimes with `id`, `name`, `version`, `platform`, `supportedDeviceTypes` (exact type IDs), plus runtime metadata |

Check `protocolVersion` and each needed feature's version/enablement independently. A network/auth failure is **unavailable**, not proof of an older server. Fail closed for unsupported versions or unknown result states; accept additive response fields. Use identifiers exactly as returned. Do not derive an installed runtime ID from an Xcode marketing version. Durable previews currently validate an **iOS** runtime compatible with the chosen type and app deployment target.

Disk snapshots have `totalBytes`, `usedOrReservedBytes`, `freeBytes`, `minFreeBytes`, `admissionAllowed`, `observedAt`. Values are bytes, not rounded GB. `admissionAllowed` is a momentary free-space check, not a reservation or guarantee that all queue/artifact limits will pass. The default floor is 20,000,000,000 bytes; read the configured value. Do not lower it to force admission.

## Network capture

Network data uses the existing authentication and same-origin protections, with an additional owner boundary for tailnet identities. Service-token and authenticated first-party browser sessions qualify. A tailnet identity must match this Mac's owner. Every response includes `schemaVersion:1` and the current durable `serverId`; validate both on every page.

`GET /api/network/status` returns:

```json
{
  "schemaVersion": 1,
  "serverId": "<uuid>",
  "enabled": true,
  "state": "capturing",
  "capabilities": { "https": true, "sse": true, "http2": true },
  "limits": {
    "maxBytesPerDevice": 8388608,
    "maxEventsPerDevice": 4096,
    "maxBytesOverall": 67108864,
    "maxEventsOverall": 32768,
    "maxBatchEvents": 256,
    "maxResponseBytes": 2097152
  }
}
```

Possible states are `disabled`, `setup_required`, `approval_required`, `starting`, `capturing`, `helper_failed`, `shutdown`, and `unavailable`. Unknown states are not success. Non-capturing responses can include a bounded reason code. `setup_required` and `approval_required` include `setupCommand:"simportal network setup"`. Status never returns private filesystem paths, helper output, credentials, or raw errors.

`GET /api/devices/:udid/network?after=<integer>&epoch=<uuid>&limit=<1..256>` requires a complete exact UDID. It does not resolve names, aliases, prefixes, slugs, `@focus`, or `@booted`.

```text
{
  schemaVersion: 1,
  serverId: UUID,
  udid: exact uppercase UUID,
  epoch: UUID,
  state: NetworkState,
  reason?: bounded_code,
  setupCommand?: "simportal network setup",
  latest: integer,
  next: integer,
  reset: boolean,
  hasMore: boolean,
  evicted: integer,
  events: CaptureEvent[]
}
```

Start with `after=0` and omit `epoch` to read retained history. Continue with the returned `epoch` and `next`. Events have strictly increasing `seq` values and an exact matching `udid`. `next` is the last returned sequence, or `latest` when no event is returned. `hasMore` means another bounded page exists. Pages contain at most 256 events and 2 MiB.

`reset:true` means the supplied epoch no longer identifies this boot, the cursor is older than retained history, the cursor is ahead of `latest`, or the simulator shut down. After reset, consume the returned retained page as the new baseline and keep its epoch/cursor. Shutdown purges all events, changes the epoch, and always returns `state:"shutdown"`, `events:[]`, and `reset:true`. Viewer disconnect has no effect on capture history.

Capture events keep the POC's snake_case inner fields. Common fields are `kind`, numeric finite `time`, `seq`, `flow`, `udid`, `pid`, `process`, `method`, `url`, `headers`, `status`, `direction`, `preview`, `http_version`, and `elapsed_ms`; event kinds add only the fields relevant to them. Accept additive fields and kinds. Secret-like headers, queries, and JSON values are redacted, bodies/previews are bounded, and binary bodies are omitted.

`POST /api/devices/:udid/network/retry` uses the same exact-UDID and owner rules. It rechecks local readiness and returns a small device status. It performs no dependency download. Automatic inventory reconciliation and helper backoff normally recover without this call.

See [capture lifecycle, setup, and coverage limits](network.md). Certificate pinning remains effective, and loopback traffic is outside validated local-capture coverage.

## Durable endpoint index

Every accepted mutation below returns **202**, including an exact replay whose operation is already terminal. There is no `Idempotency-Key` header contract: use the JSON `requestId` UUID and retain the complete payload before sending.

| Method | Path | Request / response |
|---|---|---|
| POST | `/api/builds` | [Registration body](builds.md#http-contract); mutation envelope with `build` |
| GET | `/api/builds` | Exact `projectId`, `featureId`, `sessionId`, `checkpointId`; `limit`, `after`; `{builds,nextCursor}` |
| GET | `/api/builds/:id` | `{build,operation,portals,nextPortalCursor}` |
| POST | `/api/builds/:id/delete` | `{requestId,expectedDigest,confirm:true}`; mutation envelope with `build` |
| POST | `/api/portals` | [Start body](portals.md#http-routes); mutation envelope with `portal` |
| GET | `/api/portals` | Exact `buildId` and/or `reference`; `limit`, `after`; `{portals,nextCursor}` |
| GET | `/api/portals/:id` | `{portal,operation,observation}` |
| GET | `/api/operations/:id` | `{operation}` |
| GET | `/api/operations/:id/events` | SSE, not a JSON envelope; see below |
| POST | `/api/operations/:id/cancel` | `{requestId}`; mutation envelope for the **existing** operation |
| POST | `/api/portals/:id/stop` | `{requestId,mode:"stream"}` or `"shutdown"`; envelope for a **new** operation |
| GET | `/api/storage` | Storage overview below |
| GET | `/api/simulators` | [Simulator overview](#simulator-overview-and-deletion) for this host |
| POST | `/api/simulators/:udid/delete` | `{requestId,expectedLastUsedAt,confirm:true}`; mutation envelope with `simulator`, or `portal` for a preview's own device |
| GET | `/api/fleet` | [Machines](#machines-on-the-tailnet): `{self,machines,discovery}` |
| GET | `/api/fleet/:machine/simulators` | That machine's simulator overview; `self` means this host |
| POST | `/api/fleet/:machine/simulators/:udid/delete` | Same body and envelope as the local route, relayed to that machine |
| GET | `/api/fleet/:machine/operations/:id` | `{operation}` from that machine |

List pages default to 25, maximum 100. Preserve the exact filter set when following `nextCursor` in `after`. Null means exhausted. Build queries reject unknown filters; portal queries only read the documented filters, so clients must validate their own spelling. A build detail's associated portals are only its first page: continue via `/api/portals?buildId=<id>&after=<nextPortalCursor>`. Lists are retained history, including failed/deleted builds, not a selection or a newest-first promise.

### Request constraints

String length limits use JavaScript UTF-16 code units. Omit optional request fields rather than substituting null unless null is explicitly allowed (such as cleanup's `expectedDigest`). Nonblank strings are validated but not generally trimmed.

- `requestId` and `buildId`: UUID-shaped strings; generated request/build IDs are normalized to lowercase. Keep returned resource IDs unchanged for lookups.
- `name`: nonblank, maximum 100 characters; no control characters.
- `appPath`: absolute server-host path ending in `.app`, maximum 4096 characters. It must resolve under an approved root and pass regular-file-tree validation. No archive, IPA, URL or cross-machine path translation in durable handoff.
- `scope`: required `projectId`, `featureId`, `sessionId`, `checkpointId`, each 1–128 characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`. `checkpointLabel` is optional, nonblank, maximum 160; defaults to checkpoint ID.
- Registered `source`: optional `revision`, `configuration`, `target` (nonblank strings, maximum 256), `workingTree` (`clean`, `dirty`, `unknown`; default `unknown`). These remain caller-reported.
- Start: required `requestId`, `name`, exact `deviceType` and `runtime` (nonblank, maximum 200), and **either** `buildId` **or** `appPath` with optional `source:{reference,revision}` (strings, maximum 256). `buildId` plus either `appPath` or `source` is rejected.
- Delete: review current `artifact.digest` and send it unchanged as `expectedDigest`; use JSON null only for an unstaged build without a digest. `confirm` must be boolean true. A candidate's age is not confirmation.
- Simulator delete: the exact UDID in the path (normalized to uppercase), and the reviewed row's `lastUsedAt` sent unchanged as `expectedLastUsedAt` (JSON null when it was null). `confirm` must be boolean true. Staleness is not confirmation.

### Mutation envelope

```text
{
  replayed: boolean,
  portalId: UUID | null,
  buildId: UUID | null,
  operationId: UUID,
  operation: Operation,
  portal?: Portal,            // portal operations, including deleting a preview's own device
  build?: Build,              // registration / cleanup
  simulator?: SimulatorRecord, // deleting a device SimPortal did not create
  statusPath: "/api/operations/<operation-id>",
  eventsPath: "/api/operations/<operation-id>/events"
}
```

There is no outer `ok` field for lifecycle/catalog results. Replayed responses contain the retained operation's **current** snapshot. A registered-build portal envelope has a non-null `buildId` but contains `portal`, not a separate `build` snapshot. Cancellation adds a retry receipt but does not create a new operation; the operation retains its original `requestId`/`kind`.

### Operation

| Fields | Types / interpretation |
|---|---|
| `id`, `serverId`, `requestId` | UUID strings |
| `portalId`, `buildId` | UUID or null |
| `udid` | Present on `delete_simulator` operations: the exact device |
| `kind` | `register_build`, `start`, `stop`, `delete_build`, `delete_simulator` |
| `status` | `queued`, `running`, `cancel_requested`, `succeeded`, `failed`, `cancelled`, `interrupted`, `outcome_unknown` |
| `step` | Current/last step name or null, not necessarily an in-flight step |
| `createdAt`, `updatedAt`, `cancelRequestedAt` | ISO timestamps; cancellation timestamp can be null |
| `sequence` | Monotonic per-operation integer |
| `steps` | Ordered `{name,state,startedAt?,completedAt?,receipt?}` objects; receipt shape depends on step |
| `error` | Null or `{code,message}`; bounded lifecycle error, not raw subprocess stderr |
| `progress` | `{fraction:null,completedSteps,totalSteps}`; counts are milestones, not percentages |
| `execution` | `{workerActive,acceptingWrites}`; volatile health, not durable completion |
| `resources` | `{owned,udid,simulatorName,buildId,artifactDigest}`; nullable identifiers/evidence |

Step states: `pending`, `running`, `succeeded`, `failed`, `skipped`, `unknown`. Step sequences:

- Register: `validating_build`, `staging_build`.
- Start: `validating`, `staging_app`, `creating_simulator`, `booting`, `installing`, `launching`, `checking_stream`. For registered builds, `staging_app` reuses the registered receipt/bytes rather than copying them again.
- Stop: `releasing_stream`, then `shutting_down` only for shutdown mode.
- Delete: `deleting_build`.
- Delete simulator: `deleting_simulator`.

Terminal operations are `succeeded`, `failed`, `cancelled`, `interrupted`, `outcome_unknown`. Terminal does not mean successful or effect-free. Unknown future states must never be promoted to success. Decode step receipts as extensible objects rather than requiring every step to share one shape. Intent precedes effects; receipt precedes progress publication.

### Build

A build has `id`, `serverId`, `name`, immutable `scope`, `source` (including `provenance:"caller_reported"`), `createdAt`, `updatedAt`, `status`, `operationId`, nullable `artifact` and `toolchain`.

Status can be `queued`, a registration step, `ready`, `failed`, `cancel_requested`, `cancelled`, `interrupted`, `outcome_unknown`, `delete_queued`, `deleting_build`, or `deleted`. After cleanup acceptance, `registrationOperationId` preserves the initial registration while `operationId` follows cleanup. A successful deletion adds `deletionReceipt:{checkedAt,removed,observedBytesBefore,simulatorDataRetained,intakeRetained,physicalBytesReclaimed:null}` and retains the original artifact metadata. Artifact presence alone does not mean its bytes still exist.

Artifact fields: `bundleId`, app `version` and `build` strings, `platform:"iPhoneSimulator"`, `architectures`, `minimumOS`, `digest`, `digestFormat:"simportal-app-tree-v1"`, `bytes`, `entries`, nullable `sourceRevision`, `provenance`, `stagedAt`. `digest` is `sha256:<hex>` over the server's app-tree format, not a zip-file digest or proof of a source revision.

### Portal and current observation

A portal has `id`, `serverId`, `name`, uniquely tagged `simulatorName`, nullable `buildId`/`scope`, reported `source`, `createdAt`, `updatedAt`, `status`, `operationId`, `startOperationId`, nullable `udid`, `artifact`, `device`, `toolchain`, `viewerPath`, `readyReceipt`, and `owned:true`.

- `device` is the selected `{type,runtime}`, not a current inventory observation. Registered artifacts additionally identify `registeredBuildId` on the portal's artifact.
- Portal status can be `queued`, a start/stop step, `ready`, `stopping`, `stream_released`, `stopped`, `delete_queued`, `deleting_simulator`, `simulator_deleted`, or an operation failure/cancellation/interruption state. `operationId` changes for a stop and for a deletion of the preview's device; `startOperationId` does not. `simulator_deleted` is final: its device and app data are gone, `udid` is kept as history, and a stop is refused with `simulator_deleted`. A refused deletion attempt restores the previous status and `operationId`; `simulatorDeletionOperationId` names the latest attempt either way.
- HTTP projections add `links:{path,local,tailnet}` or null. `tailnet` can be null. Portal `viewerPath` is `/d/<exact-udid>`. Prefer it to legacy device links that use mutable slugs.
- `readyReceipt` includes `checkedAt`, `kind:"encoded_h264_keyframe"`, `observedAt`, `width`, `height`, `clientDisplayed:false`, `appProcess:{pid,observedAt}`. It is historical boot/install/launch/frame/process evidence, not an assertion about a particular app screen or current health.
- Detail responses separately return `observation:{observedAt,deviceState,inventoryError,helperReady,viewerCount,lastFrameAt,clientDisplayed:null}`. Missing data can be null. Frame times and observation times are ISO timestamps. A static screen need not produce fresh frames continuously.

`GET /api/builds/:id` and portal lists do not attach that live observation to every portal. Fetch selected portal detail when current state matters.

### Storage overview

```text
{
  serverId, disk: DiskSnapshot, cleanupAgeDays: 14,
  builds: [Build & {
    size: {bytes,entries,present} | null, sizeError: string | null,
    olderThanTwoWeeks, cleanupEligible, cleanupCandidate,
    blockers: string[], previewIds: UUID[]
  }],
  managedBytes, sizesComplete, deletedRecords,
  scope: "registered_staged_copies_only", physicalReclaimGuaranteed: false
}
```

The overview omits deleted copies but reports their record count. `managedBytes` is the sum of known logical sizes; check `sizesComplete`. A missing owned directory can have `size:{bytes:0,entries:0,present:false}`; that is not a successful registration. Eligibility is advisory and rechecked on cleanup. Active/uncertain operations and booted/streaming previews protect bytes. Cleanup works below the staging floor and retains history, intake output and devices/data.

### Simulator overview and deletion

`GET /api/simulators` lists every device in this host's default CoreSimulator set, including unavailable ones, from a fresh `simctl` listing:

```text
{
  machine: {id, name, tailnetUrl, version}, serverId, observedAt,
  staleDays: 7, automaticDeletion: false, disk: DiskSnapshot | null,
  totals: {count, bytes, bootedCount, staleCount, staleBytes, sizesComplete},
  simulators: [{
    udid, name, state, available, availabilityError, deviceType, runtime, family,
    dataBytes, logBytes, createdAt, lastUsedAt, lastActivityAt, idleDays,
    pinned, aliases, focused, streaming, viewers,
    owner: {kind:"simportal_preview", portalId, name, status, buildId, scope} | null,
    deletion: {operationId, status, error} | null,
    stale, staleReason: "unused" | "unavailable" | null,
    deletable, blockers: string[]
  }]
}
```

- `machine.id` is this host's tailnet name, or `local` without Tailscale. `name` is the tailnet host name when known.
- `dataBytes` is CoreSimulator's reported data size and can be null; physical reclaim can differ. `createdAt` is the device directory's birth time. `lastUsedAt` is CoreSimulator's last boot (`lastUsedAt`, or `lastBootedAt` through Xcode 26). `lastActivityAt` is the latest of that, SimPortal's own use of the device, and the last time SimPortal saw it running (it looks every five minutes), falling back to `createdAt`.
- **Stale** means shut down, not protected, not pinned, aliased or focused, and with no activity for `staleDays`. `staleReason` is `unavailable` when its runtime is also missing, else `unused`. It is a suggestion; nothing expires automatically.
- `blockers` explain why `deletable` is false: not `Shutdown`, an active stream, a preview operation in progress, or a deletion already running. They are rechecked at acceptance and again immediately before the effect.

`POST /api/simulators/:udid/delete` is a durable, confirmed, uncancellable operation (`kind:"delete_simulator"`, one `deleting_simulator` step). Acceptance refuses a missing device (`not_found`), a device whose `lastUsedAt` no longer matches the reviewed value (`simulator_changed`), and a protected device (`simulator_in_use`). The effect runs `simctl delete` for that one UDID and then confirms from a fresh listing that it is gone; a device still listed is `deletion_unconfirmed`. A device already gone when the step runs succeeds with `alreadyAbsent:true`. Success removes aliases, pins, recents and focus that named the device. It never deletes saved builds, intake output, Xcode caches or runtimes. A restart during the effect is `outcome_unknown` and is never replayed; if the device is still listed, a new separately confirmed request may be made.

For a device a preview created, the operation is the portal's (see portal statuses above). For any other device, `simulator` is a retained record `{udid, serverId, name, createdAt, updatedAt, status, operationId, observed, previousOperationIds, simulatorDeletedAt?, simulatorDeletionReceipt?}`. The deletion receipt is `{checkedAt, udid, removed, alreadyAbsent, observedBytesBefore}`. The first recorded simulator deletion moves the ledger to schema 4, which older servers refuse to open.

### Machines on the tailnet

`GET /api/fleet` returns `{self, machines, discovery}`. `self` is this host's `machine` object. Each entry in `machines` is another Mac running SimPortal: `{id, name, url, version, configured, online, lastSeenAt}`, where `id` is its tailnet host name and `url` its private HTTPS origin. Machines seen in the last 30 days stay listed with `online:false`. `?refresh=1` repeats discovery, which is otherwise cached for five minutes.

Discovery reads `tailscale status`, keeps online macOS peers owned by this Mac's owner (tagged devices carry no identity), and probes the public `/api/health` route on `fleet.ports` plus `tailscale.httpsPort`, 8530 and 8531. `fleet.peers` adds explicit `https://host:port` origins and `fleet.discover:false` turns probing off. `discovery` reports the effective settings.

The `/api/fleet/:machine/...` routes act on `self` (or this host's own tailnet name) directly. For another machine, the ID selects a discovered, online record, and this server sends the request to that machine's `tailscale serve` origin. The peer authenticates this Mac's owner by tailnet identity; no token, cookie or other credential is forwarded. Because the other machine sees this Mac's owner, the machine list and every route that reaches another machine require an owner-level session here: the service token, a signed-in browser, or this Mac's owner by tailnet identity. Other tailnet visitors this Mac admits still see this Mac (`self`). Retries use the same saved `requestId`, which the peer deduplicates. Peer failures are 502s with `machine_unreachable`, `machine_unauthorized` (the peer did not accept this Mac's identity), `machine_misconfigured`, `machine_offline`, `machine_outdated` (a SimPortal from before these routes) or `machine_invalid_response`, so a peer's 401 is never mistaken for this browser being signed out. An unknown machine ID is `machine_not_found` (404) and is never used as an address.

## Operation SSE

Connect to the returned `eventsPath` with the same authentication. `Last-Event-ID: <sequence>` takes precedence over `?after=<sequence>`; omit both or use 0 initially. The cursor is a nonnegative safe integer, scoped to one `(serverId,operationId)`.

```text
id: 3
event: progress
data: {"sequence":3,"operationId":"...","portalId":null,"buildId":"...","timestamp":"...","step":"validating_build","state":"succeeded","status":"running","detail":"Completed validating_build.","elapsedMs":24,"progress":{"fraction":null,"completedSteps":1,"totalSteps":2}}

```

`progress` data is an event object, **not** an operation envelope. `reset` data is a full **Operation directly**, not `{operation:...}`. A reset occurs if the cursor is older than retained events or ahead of the current sequence. Replace the local snapshot/cursor with the reset. Treat event detail as display text, never instructions.

Recommended client algorithm:

1. Fetch the operation snapshot; render its actual state and retain its sequence.
2. Subscribe after that sequence. Buffer partial UTF-8/line fragments; HTTP chunks are not SSE message boundaries. Ignore `: heartbeat` comments (15-second keepalive).
3. Ignore duplicate progress sequence numbers. Refresh the snapshot on meaningful progress if the UI needs updated receipts/resources; progress events do not include all receipts. Accept reset snapshots as authoritative even when their sequence goes backwards relative to a stale client cursor.
4. On EOF/error, poll the operation. Terminal streams end normally and a stream resumed at a terminal sequence may send no events. Never infer success from EOF or a 200 response alone.
5. Reconnect with bounded backoff or poll at a bounded interval until the observation deadline. Leaving a screen or timing out stops observation only. Retain identifiers and resume later; do not send cancel or another start implicitly.

Default retention is 128 events per operation and at most 128 SSE observers. Slow consumers are disconnected; do not assume an indefinitely buffered history. There is no all-operations SSE feed. `/api/events` is a different, non-durable inventory/focus feed.

## Errors and retries

Synchronous API errors normally use `{ "error": "message", "code": "optional_machine_code" }`, not `{ok:false}` and not RFC Problem Details. The Host rejection is **421 text/plain**, so handle non-JSON errors. Selector errors may include `candidates`.

| Status / situation | Client action |
|---|---|
| 400 `invalid_request`, `invalid_cursor` | Correct the request/cursor; do not hide malformed scope or broaden a query |
| 401 / 403 | Reconcile authentication/privilege/origin. Do not put tokens in links or bypass CSRF |
| 404 `not_found` | Verify exact server and ID; do not choose a similarly named resource |
| 409 `request_conflict`, `build_conflict` | Reload saved payload/identity; a fresh UUID is not a workaround for an uncertain previous action |
| 409 `build_not_ready`, `build_changed`, `build_in_use` | Refresh exact build/operation and inspect blockers |
| 409 `operation_active`, `operation_terminal`, `device_unknown`, `not_cancellable` | Respect the operation state and retained-device evidence |
| 409 `simulator_changed`, `simulator_in_use`, `simulator_deleted` | Refresh the simulator overview and review again; a deleted preview device cannot be stopped or reused |
| 403 `owner_required`; 404 `machine_not_found`; 502 `machine_*` | Act on another Mac only as this Mac's owner; rediscover machines; open that Mac's SimPortal when its identity check fails |
| 429 `queue_full`, `ledger_full`, `too_many_observers` | Bounded wait with same request/payload, poll instead of subscribing, or operator-directed retention maintenance. No silent eviction |
| 503 `ledger_unavailable` | Stop mutations and reconcile the host; never delete locks or reset the ledger |
| Lost mutation response | Resend the identical method/path/body with the same `requestId`; no new logical operation |
| Failed/unknown accepted operation | Inspect `operation.error`, steps and resources. Preflight errors such as `low_disk`, `artifact_roots_required`, `invalid_app`, `deployment_target`, `artifact_changed` can arrive here after 202 |

There is no request-ID lookup endpoint. The retained payload enables exact replay if no operation ID was received. Retries deduplicate durable mutations only. Legacy device actions, including install/create/type/tap, are not idempotent just because a caller supplies an extra request ID.

## Viewer and device controls

Use the [device-control HTTP/CLI/MCP reference](agents.md) for screenshots, input, apps, links and inventory. Use exact UDIDs for concurrent work. `PUT /api/focus`, legacy boot, CLI `use`, MCP selection and opening the normal `/d/…` viewer can change shared focus. The `/watch` viewer follows that global focus. Neither is a feature identity boundary.

For initial application integration, open the returned credential-free viewer URL in an authenticated browser. A remote phone must not use `links.local`, which points at the phone's own loopback. Use the configured remote origin plus validated `links.path` when a suitable returned absolute link is unavailable. Never connect a returned absolute URL to a credential without validating it against the selected server origin.

There is no accessibility-tree query, full-device snapshot/restore or app-specific UI assertion endpoint; screenshot-driven checks stay in the caller's workflow.

A WebView is a separate authentication integration, not an embeddable scoped grant. There is no `embed`, `readOnly`, token-exchange grant or `postMessage` contract. Browser navigation to `/d/:udid` is interactive and normally claims focus on first stream attachment. For custom stream implementations see [viewer protocol](viewer-protocol.md); `observe:true` is a focus preference, **not** enforced read-only authorization.
