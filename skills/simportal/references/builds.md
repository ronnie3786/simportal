<!-- Bundled from docs/builds.md; regenerate with npm run skill:sync in SimPortal. -->

# Checkpoint builds and on-demand previews

See the [API response models](api.md) and [application integration guide](integration.md) when building a native/client adapter.

A build is a saved simulator app, not a simulator instance. Registering a build stages its bytes and records its identity without creating or booting a device. Create a portal from a ready build only when a preview is needed.

```text
project → feature/conversation → checkpoint → build(s) → preview portal(s)
                                  ↑
                         producing agent session
```

A feature is the stable parent. Session IDs record who produced a build; session rotation does not move or replace earlier builds. Multiple builds may share a checkpoint or producing session. There is no automatic “latest/current build” selection and no inference from filenames or modification times.

## Discover the intake folder

`GET /api/capabilities`, `simportal capabilities --json`, or MCP `get_capabilities` returns:

- `serverId`: retain this with every build/portal ID; paths belong to that server host.
- `buildCatalog.version: 1` and supported scope filters.
- `buildCatalog.handoff.artifactRoots`: the explicitly allowed intake directories.
- `buildCatalog.handoff.layout`: `<project-id>/<feature-id>/<build-id>/<App>.app`.
- `storage.freeBytes`, `minFreeBytes` and `admissionAllowed`.

For a dedicated root, a useful layout is:

```text
~/.simportal/builds/
  project-id/
    feature-id/
      build-uuid/
        Example.app
```

This is a convention for the **caller’s build workflow**. SimPortal does not discover builds by scanning it, run a compiler, create project folders, or assume the root is enabled on every installation. Configure the allowed root explicitly. Use a fresh build ID/output directory for each checkpoint build; never overwrite an earlier build. Build output must be a materialized simulator `.app`, not an `.ipa` or archive.

## Register a checkpoint

Generate and retain **both** a build UUID and mutation request UUID before submission. Reuse the same request and payload after a lost response.

```sh
simportal build register \
  --build-id '<build-uuid>' --request-id '<request-uuid>' \
  --app /approved/builds/project-id/feature-id/build-uuid/Example.app \
  --name 'Checkout preview' \
  --project project-id --feature feature-id --session producing-session-id \
  --checkpoint before-refactor --label 'Before checkout refactor' \
  --revision '<reported-source-revision>' --working-tree dirty \
  --configuration Debug --target Example --json

simportal operation watch <registration-operation-id> --jsonl
simportal build status <build-uuid> --json
simportal build list --project project-id --feature feature-id --json
simportal build list --feature feature-id --session producing-session-id --json
simportal build list --feature feature-id --checkpoint before-refactor --json
```

Registration returns 202 after persistence. The shared worker runs `validating_build` and `staging_build`; the existing operation status, cancellation and replayable SSE routes apply. Wait for operation `succeeded` and build `ready`, not merely acceptance. App platform/native architecture/deployment metadata, helper and disk checks run without selecting a simulator runtime or querying/creating a device. A future preview separately checks the selected runtime against the app’s deployment target.

The server stores an immutable build record and a private app copy at:

```text
$SIMPORTAL_HOME/portals/artifacts/builds/<build-id>/App.app
$SIMPORTAL_HOME/portals/artifacts/builds/<build-id>/manifest.json
```

The ledger is authoritative; the manifest is inspectable supporting evidence, not an import/authorization file. A manifest left by an interrupted registration is not proof that registration completed. Same request replay returns the original operation. Reusing a build ID with a new request is a conflict, including after a failed/cancelled registration; reconcile the original record before explicitly registering a new build ID. There is no overwrite, move-to-another-feature, auto-repair or automatic garbage collection. Explicit, confirmed cleanup is available below.

Registered bytes remain usable if the original intake `.app` is later moved or replaced. Previews share the registered artifact instead of creating another staged copy per portal. The server rehashes it before simulator creation and again before installation; changed/missing bytes fail rather than falling back to a newer app. This is private server-owned storage, not a protection boundary against another process with the same OS account deliberately rewriting files.

## Start a preview from an exact saved build

```sh
simportal portal start --build-id '<build-uuid>' \
  --name 'Before refactor preview' \
  --type com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
  --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2 \
  --request-id '<new-preview-request-uuid>' --json

simportal portal list --build-id '<build-uuid>' --json
```

`buildId` is an alternative to `appPath`/`source` on portal start. Combining them is rejected: callers cannot relabel a registered build’s provenance or substitute a different file. Each new logical preview still creates its own owned simulator. Portal snapshots retain `buildId`, the original `scope`, reported source metadata and the staged digest. Stopping a preview does not delete its build or simulator data.

A saved checkpoint preserves the **app build**, not a frozen simulator filesystem/UI state. App-specific UI readiness and full-device snapshots remain separate concerns. See [portal lifecycle semantics](portals.md).

## HTTP contract

All routes retain normal authentication/Host/CSRF rules; registration requires the service token, not a browser cookie or tailnet identity alone.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/builds` | Durable registration body below; returns `buildId`, `operationId`, `build`, `operation`, `statusPath`, `eventsPath`, `replayed`; `portalId` is null |
| GET | `/api/builds` | Exact `projectId`, `featureId`, `sessionId`, `checkpointId` filters, plus `limit` (1–100), `after`; returns `builds`, `nextCursor` |
| GET | `/api/builds/:id` | `build`, latest `operation`, first page of associated `portals`, `nextPortalCursor`; after cleanup, `build.registrationOperationId` preserves the registration reference |
| POST | `/api/portals` | Existing start route now also accepts a ready `buildId` instead of `appPath`/`source` |
| GET | `/api/portals?buildId=:id` | Paginated previews of that exact build; follow `nextCursor` with `after` |

```json
{
  "requestId": "12345678-1234-4321-8123-123456789abc",
  "buildId": "87654321-4321-4123-8123-123456789abc",
  "name": "Checkout checkpoint",
  "appPath": "/approved/builds/project-a/feature-a/build-id/Example.app",
  "scope": {
    "projectId": "project-a",
    "featureId": "feature-a",
    "sessionId": "producing-session-a",
    "checkpointId": "before-refactor",
    "checkpointLabel": "Before checkout refactor"
  },
  "source": {
    "revision": "reported-source-revision",
    "workingTree": "dirty",
    "configuration": "Debug",
    "target": "Example"
  }
}
```

Scope IDs are required, stable strings of at most 128 letters/digits/dots/underscores/dashes, starting with a letter or digit. Checkpoint label is optional (defaults to its ID). Source fields are optional; `workingTree` defaults to `unknown`. Unknown fields and misspelled query filters are rejected rather than silently returning a broader list. Scope-filtered pagination rejects a cursor from a different result set.

Scope, revision, configuration and target are **caller-reported**. The server observes its own identity, staged digest, app metadata, toolchain and effect receipts. A label cannot authorize a workflow stage, prove source verification, or grant access to another workflow’s feature. An integrating workflow must validate its own feature/session ownership before registering or attaching a build.

## Agent surfaces and integration boundary

MCP: `register_build`, `list_builds`, `get_build`; `start_portal` additionally accepts `build_id`, and `list_portals` accepts a `build_id` filter. MCP field names are snake_case. CLI commands and HTTP use the same durable server records.

A workflow integration should:

1. Validate its actual project/feature/session/checkpoint context.
2. Check `storage.admissionAllowed` before same-host compilation/staging, then compile into a fresh output directory and register that exact build. If space is insufficient, report the blocker; do not lower the floor or delete unrelated files.
3. Retain `(serverId, buildId, operationId)` in its feature record, validating returned scope before attaching it.
4. List by exact project **and** feature IDs, and preserve the producing session as history rather than treating the current session as its owner.
5. Let the user explicitly choose a build/checkpoint; start a portal on demand, then retain its portal ID and credential-free viewer link.
6. Keep all historical builds distinct. Never choose “latest file” or global simulator focus as identity, and never treat build registration as a workflow verification verdict.

This delivers the SimPortal-side catalog and agent contract. It does not install a native inspector picker, modify a separate workflow application, or automatically register builds produced outside this contract.

## Storage and explicit cleanup

Open **Storage** in the browser toolbar (`/storage`). It shows volume capacity, currently available bytes, the 20 GB admission floor, and measured sizes of registered managed copies. Refresh explicitly for a new snapshot.

Builds **at least 14 days old**, measured from registration `createdAt`, appear separately as potential cleanup options. Recent builds remain in their own group. Age is only a suggestion: nothing is automatically selected, expired or deleted. Active builds stay protected regardless of age.

**Delete saved copy** asks for confirmation identifying the exact project, feature, checkpoint, build ID and measured logical size. The server deletes only `$SIMPORTAL_HOME/portals/artifacts/builds/<build-id>/`. It never deletes the original intake `.app`, Xcode DerivedData, runtime caches, legacy per-portal copies, simulator devices or installed app data. An empty catalog means this feature cannot recover space consumed elsewhere on the machine.

- Active/queued operations, interrupted registrations and uncertain preview outcomes block cleanup. Current Booted/Booting devices and active streaming sessions also block it. Shut a preview down via its viewer controls or explicit portal shutdown, then refresh. These are observations, not a lock against independent host tools; installed simulator data is preserved even if an outside tool subsequently boots a device.
- Confirmation immediately fences new previews of that build. The worker rechecks simulator use before removal. No compiler, helper startup or disk-floor requirement is needed for cleanup.
- Deletion is a durable `delete_build` operation with a `deleting_build` step. Acceptance is not success. It cannot be cancelled or undone once confirmed; leaving the page only stops observation.
- The browser saves the request ID before submission and retains it through lost responses/reloads. **Resolve saved request** reuses the exact payload; **Check progress** observes its operation. It does not invent another deletion after a timeout.
- Interrupted deletion becomes `outcome_unknown` (or `interrupted` after a retained completed step), never an automatic retry. Inspect receipts and refresh. A new, explicitly confirmed request can reconcile the same owned directory; it cannot restore a deleted build.
- Successful deletion leaves a `deleted` tombstone, original artifact digest/scope and operation receipts. Replaying original registration/start requests does not restore bytes. Always inspect the current build status before previewing it. Deletion frees artifact bytes, not catalog/receipt slots.
- Sizes are measured **logical bytes**, including the managed manifest. APFS clones/snapshots, open files and other disk activity mean physical recovery can differ. The receipt records `observedBytesBefore`, not an invented reclaimed-byte total. Large overviews are bounded and may show unknown sizes; each selected target is independently scanned before acceptance. Symlinked/replaced namespaces and unsafe tree entries fail closed.

Agent/API equivalents:

```sh
simportal storage --json
simportal build delete <build-id> --request-id <fresh-uuid> \
  --digest '<exact artifact.digest from the reviewed build>' --confirm --json
simportal operation watch <cleanup-operation-id> --jsonl
```

Use `--digest none` only when the reviewed build has no artifact digest. `GET /api/storage` returns disk observations, build sizes, `olderThanTwoWeeks`, `cleanupCandidate`, `cleanupEligible`, and blocker messages. `POST /api/builds/:id/delete` accepts `{ "requestId": "<uuid>", "expectedDigest": "sha256:<exact-digest>", "confirm": true }`. Use JSON `null` for an unstaged build without a digest. Same request/payload returns the retained operation; mismatched digest or changed request payload is rejected. Authenticated browser users may confirm cleanup under normal Host/CSRF checks; registration remains service-token-only.

MCP adds `get_storage` and `delete_build` (`build_id`, `request_id`, `expected_digest`, `confirm`). Agents must get explicit user authorization to delete a specific reviewed build; discovering an old candidate is not permission to delete it. Capabilities advertise `buildCleanup.version: 1` and its scope.

## Persistence and limits

Builds share the portal SQLite writer lock, transaction/event machinery, queue and cancellation/recovery policy. On restart, untouched queued registrations may start; unfinished registrations become `interrupted`, never an automatic second copy or simulator. Schemas 1 and 2 are migrated additively to schema 3, preserving server identity, builds, portals and retry receipts. Older servers must not reopen schema 3; back up the whole stopped ledger/artifacts before a deliberate downgrade.

Default retention bounds: 256 builds (`lifecycle.maxBuilds`), 256 portals and 2,048 ordinary mutation receipts (`4 × (maxBuilds + maxRecords)`), plus a bounded 256-receipt cleanup-only reserve. Tombstones still count toward catalog capacity. They share the 8 GB staged-artifact budget, per-app limits and **20 GB free-space floor**. Intake output and installed simulator data also consume disk outside the staged-artifact budget. When admission is blocked, queries remain available; no unrelated files are automatically deleted.
