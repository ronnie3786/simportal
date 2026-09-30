<!-- Bundled from docs/integration.md; regenerate with npm run skill:sync in SimPortal. -->

# Integrating SimPortal into an application

Use this contract for a companion app or another project that needs saved simulator builds and on-demand live previews. This describes the **implemented SimPortal service** and a **proposed client adapter**. It does not claim that a Companion picker, build hook, scoped viewer or credential bridge is already implemented.

Read the [API reference](api.md) for authentication, response models, SSE and errors; [builds](builds.md) for immutable artifacts; [portals](portals.md) for lifecycle recovery. An agent working in any project can use the [self-contained skill](agent-skill.md).

## Ownership boundary

| Component | Owns |
|---|---|
| Calling project / build workflow | Compilation, exact project/feature/session context, source verification, allowed build output, human approvals |
| SimPortal on the build Mac | Allowed-root intake, private immutable copy, durable operation/receipts, owned simulator, install/launch/frame check, viewer/API |
| Integrating application's service | Connection and credentials, feature/build association, saved request outbox, selected build/portal, reconnect state |
| Native/browser UI | Display, explicit build selection, observation and user control; not the lifetime of the operation |

The build path belongs to the SimPortal host, not the machine displaying the UI. Neither a phone, another Mac's filesystem path, nor a Companion attachment automatically materializes a build on that host. V1 provides no durable upload/transfer endpoint. An authorized caller must build/materialize the app on that host before registration, or report the mismatch without guessing.

For a companion app, bind to the durable feature conversation, not a terminal pane or whichever agent session happens to be current. Producing-session IDs remain historical provenance across session rotation. The Companion service still owns its workflow and verification verdicts. SimPortal scope strings never authorize a host application action, satisfy a gate, or prove session ownership.

## Suggested adapter record (client-owned, not an API payload)

```json
{
  "connectionId": "configured-mac-connection",
  "serverId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "projectId": "project-a",
  "featureId": "feature-a",
  "buildId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "producingSessionId": "producing-session-a",
  "checkpointId": "before-refactor",
  "registrationOperationId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "selectedPortalId": null
}
```

The connection holds an operator-configured origin and a reference to private credentials, not a token embedded in this record. Retain one association per build; keep an explicit selected build instead of making it the latest file or current session. A separate portal association stores `(serverId,buildId,portalId,startOperationId,latestOperationId,udid,viewerPath)` and timestamped observed health. One build can have several previews.

Namespace storage by the selected connection and `serverId`. If the endpoint reports a different `serverId`, stop automatic mutation and reconcile; a rebuilt server may have an empty/different ledger. Never automatically migrate old IDs onto it. Store caller/workflow IDs verbatim when valid. If an ID contains unsupported characters, use a retained collision-resistant mapping; do not silently truncate or strip characters and merge identities.

Client outbox entries should persist **before** sending:

```text
connection + serverId
HTTP method + relative path + exact JSON body (including requestId)
logical action + exact feature/build/portal association
operationId once known + last SSE sequence + observed result
```

Protect the outbox as private application data; paths and reported metadata can be sensitive. It must not contain credentials. Store the already-generated UUID/payload, not a recipe that generates a fresh UUID on retry.

## End-to-end sequence

### 1. Connect and discover

Authenticate a backend/native HTTP client, then `GET /api/capabilities`. Pin the origin and `serverId`. Require protocol 1 and the needed version-1 features, `enabled:true`, configured roots, and a usable toolchain. Display unavailable/unsupported separately. Read storage admission; do not compile or stage to the managed host below the configured floor.

For a later preview, offer only exact installed iOS runtime/type pairs in the capability snapshot: the runtime's `supportedDeviceTypes` must contain the chosen type ID. Registration itself does not choose a runtime or boot anything.

### 2. Compile in the existing project workflow

Validate actual project/feature/session/checkpoint ownership in the caller. Allocate a fresh build UUID and a fresh registration request UUID. Use a new intake directory under a discovered approved root, conventionally:

```text
<approved-root>/<project-id>/<feature-id>/<build-id>/Example.app
```

Use the project's own build instructions, permissions, configuration and toolchain. This guide intentionally supplies no universal `xcodebuild` command: schemes, signing/build settings and output selection belong to that project. Preserve earlier outputs and materialize a simulator `.app` with no symlink tree. Never hand off an app that is still being written. Source revision/configuration/working-tree fields describe the producer's report, not a server verification verdict.

### 3. Register and attach

Persist the outbox entry, then `POST /api/builds` using the [registration JSON](builds.md#http-contract). Save returned IDs even if the UI closes. Observe the operation until `succeeded`, then re-read the build and require `ready`.

Before attaching the result to the feature, verify returned `serverId`, `build.id`, and all scope IDs against the outbox. Show and retain the observed digest/app metadata separately from reported source metadata. A manifest on disk, a successful compile, a 202 response or a partially completed registration is not a ready registered build.

On a lost response, replay the exact outbox request. If the operation is `interrupted` or `outcome_unknown`, retain evidence and report the reconciliation requirement; do not generate a replacement build silently.

### 4. Present checkpoint history

List with **both** exact `projectId` and `featureId`, following every page. Optionally filter by producing session/checkpoint when the user requests it. Do not hide old-session builds merely because the coordinator rotated. Show checkpoint label, name, source report, app version, creation time, availability and retained digest. Include deleted/failed history without presenting it as launchable.

Use explicit selection. Preserve a user's selection across refresh; if it disappears or becomes unavailable, say so rather than choosing a different build. Registration and listing never launch a simulator in the background.

### 5. Preview an exact selected build

Check the selected build is still ready and belongs to the selected scope/server. Persist a new start request:

```json
{
  "requestId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  "name": "Before refactor preview",
  "buildId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "deviceType": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
  "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-26-2"
}
```

The IDs above are examples; runtime/type choices must come from the selected server, and each logical action needs fresh UUIDs. Send `POST /api/portals`. Never add `appPath` or `source` to this form. Poll or consume SSE using [the documented algorithm](api.md#operation-sse). Render milestones without made-up percentages.

Retain the portal, exact UDID and start operation. A new logical start always means a fresh owned simulator. To open an existing preview, select a retained associated portal and inspect its current observation. There is no resume/reuse endpoint: opening a stopped viewer does not mean a lifecycle restart succeeded. Do not issue another start merely because a UI reopened. A portal in `simulator_deleted` lost its device to an explicit deletion: show it as ended, keep its history and build, and offer a new start rather than a stop.

### 6. Open and verify

After success, fetch portal detail and validate its associations. Prefer the exact-UDID `viewerPath`/`links`. Choose the origin reachable from the UI machine. Keep service credentials out of the link. The first implementation should open the normal authenticated browser viewer.

Do not auto-open an interactive viewer in every background inspector: opening `/d/…` can claim shared focus. `/watch` intentionally follows shared focus and must not be stored as a feature-specific preview. An embedded viewer needs a separately designed authentication/focus boundary; v1 has no scoped grants. `observe:true` on a custom WebSocket is not a read-only security boundary.

`ready` proves historical launch, encoded frame and exact app-process observation. If the feature requires a particular screen or behavior, take a screenshot from the retained UDID and run that project's UI checks. Keep that evidence and any Companion verification verdict separate from SimPortal readiness.

### 7. Cancel, stop and clean up explicitly

- Leaving a view stops observation, not the server operation or simulator.
- Cancel uses a new persisted request UUID for the existing operation. `cancel_requested` is not `cancelled`; effects settle and existing resources remain. Confirmed build deletion cannot be cancelled.
- Stop uses a new persisted request UUID and explicit mode. `stream` releases current viewers/helper but allows reconnect; `shutdown` also shuts down the recorded owned device, preserving its data. Do not shut down another workflow's device to make cleanup eligible.
- Show `GET /api/storage` and separate the 14+ day candidates. Review scope, build ID, digest, size and blockers before an explicitly authorized `POST /api/builds/:id/delete`. Replaying a lost response uses the same request/digest. A new cleanup after an uncertain result requires fresh inspection and confirmation.
- Deletion removes only the managed build copy. It does not delete intake, device data, runtimes or Xcode caches; logical size is not guaranteed physical space recovery. Keep tombstones and feature history.
- Deleting a simulator is a person's decision, made on **Machines** or through `POST /api/simulators/:udid/delete` with the reviewed `lastUsedAt`. An application must not delete devices on its own, including its own idle previews: shutting them down is the resource policy, and deletion stays explicit.

## Companion implementation checklist

This is a proposed next workstream, not shipped Companion behavior:

- [ ] Connection configuration with origin, secure token reference and pinned `serverId`; no assumption that UI, Companion backend and build host are the same machine.
- [ ] Service-owned adapter/outbox, bounded observation, exact request replay and restart recovery independent of native view lifetime.
- [ ] Build completion hook using the project's actual materialized output and validated feature/producing-session/checkpoint context. No directory watcher that guesses associations.
- [ ] Additive retained associations, exact scoped/paginated checkpoint picker and explicit selected build/portal.
- [ ] Progress UI distinguishes queued, working, ready, failed, cancelled, unknown and currently unavailable. Unknown schema/status values stay non-success.
- [ ] Open-in-browser first; separately review WebView authentication, shared focus and control permissions before embedding.
- [ ] Explicit stop/cleanup controls; no automatic device teardown when closing an inspector or finishing a feature.
- [ ] Companion workflow verification/human gates remain authoritative. Record preview evidence, not an invented workflow pass.

When implementing against a host application, discover its installed capabilities and actual API/model conventions first. SimPortal JSON is camelCase; other applications may use snake_case. This document does not prescribe unadvertised Companion endpoints or bypass its typed workflow tools.

## Adapter acceptance tests

Use an isolated fixture server and synthetic apps for routine client tests; real-host lifecycle testing is opt-in with an owned throwaway device and sufficient disk headroom.

1. Auth failure, unsupported version, missing toolchain/root and low disk remain explicit blockers; no fallback host, token-in-URL or floor reduction.
2. Duplicate submission and lost 202 reuse IDs and return one operation/build/device. Changed payload with the same ID conflicts.
3. Several builds per checkpoint/session remain distinct; session rotation, same display names and cross-feature/server IDs never reattribute or select a build.
4. More than one page of builds/previews is reachable; stale/foreign cursors are reconciled without broadening scope.
5. Split SSE chunks, duplicates, reset, reconnect, terminal EOF and watch timeout retain truthful progress and never mutate by themselves.
6. App/Companion restart retains outbox and selected IDs. SimPortal restart during an uncertain effect reports it, rather than creating again.
7. An original intake app moved/rebuilt after registration does not change the saved preview. Tampered/deleted registered bytes cannot fall back to another build.
8. Viewer launch uses exact UDID/reachable origin, never leaks credentials, and makes shared-focus/control consequences explicit.
9. Closing the UI performs no cancel, shutdown or deletion. Readiness alone cannot advance a verification gate.
10. Cleanup requires exact confirmation, handles active blockers and lost responses, keeps history/input/device data, and does not claim guaranteed physical reclaimed bytes.
