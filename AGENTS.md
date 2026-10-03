# Working on SimPortal

A live, controllable iOS Simulator in the browser plus a CLI, HTTP API and MCP server for agents. `README.md` explains usage; `docs/api.md` is the application wire reference, `docs/integration.md` the Companion/client contract, and `docs/agents.md` the device-control CLI/MCP/HTTP guide.

## Layout

- `native/simbridge.m`: Objective-C helper, one process per simulator session. Framebuffer capture, H.264/JPEG encode, DTUHID input (`native/dtuhid.m`) on CoreSimulator 1155.4+, Indigo on older versions. Build with `native/build.sh` (output `bin/simbridge`, git-ignored).
- `lib/`: Node server (no npm dependencies). `server.js` routes and viewer WebSockets, `bridge.js` helper sessions and frame fan-out, `resolve.js` simulator selection, `simctl.js` simctl wrapper and inventory, `ws.js` minimal WebSocket, `mcp.js` MCP server, `keys.js` HID usages (also served to the browser).
- `bin/simportal.js`: the CLI.
- `web/`: build-free UI (`app.js` shelf, switcher and login; `viewer.js` the live viewer).
- `lib/portal-contract.js`: strict build/scope/request validation. `docs/builds.md`: checkpoint catalog and agent handoff contract.
- `lib/portals.js`: SQLite lifecycle/build ledger/worker and conservative recovery. `portal-runtime.js`: artifact preflight/staging and exact-owned-device effects. `portal-http.js`: routes and bounded SSE. Requires Node 22.13+.
- `test/`: `npm test` (node:test). `scripts/portal-smoke.js`: opt-in isolated-server/throwaway-app lifecycle check, with exact-UDID cleanup only after a settled outcome.

## Portable agent skill

- `skills/simportal/` is a self-contained Agent Skills bundle for use in any project. `SKILL.md` is hand-authored; bundled references/tool schemas/manifest are generated from canonical docs and `lib/mcp.js`.
- After changing docs, README, MCP schemas or SKILL.md: `npm run skill:sync`, then `npm run skill:check`. Keep all bundled links portable, no credentials/private paths, and preserve project authority/shared-focus boundaries. Test copied-outside-repo behavior with `test/skill-bundle.test.js`.
- `node scripts/skill-bundle.js --archive /output/simportal-skill.tar.gz` packages a checked bundle, refuses existing output and performs no installation/upload/server action.

## Lifecycle invariants

- Persist request/step intent before effects and receipts before events. Never replay an uncertain effect on restart or retry by simulator name. Preserve the SQLite writer lock; never unlink an active lock database.
- Same request ID plus same canonical payload returns the retained operation; changed payload conflicts. Client disconnect is not cancellation. Cancel/stop never delete devices or app data.
- Artifact roots are opt-in and token-only for handoff. No arbitrary URL fetches, symlink traversal, builds, runtime downloads, focus writes or implicit device reuse.
- Registration creates no simulator. Anchor builds to stable project/feature IDs, retain producing session/checkpoint as provenance, and never infer associations or selection from names/file dates. Build IDs/metadata are immutable; previews reuse the registered bytes and check their digest before effects. Keep schema migration additive and preserve old request receipts.
- Build cleanup is explicit, confirmed and durable. Only delete the ledger-owned staged build directory by exact UUID; never caller input paths, simulators, Xcode caches or symlink targets. Fence new previews immediately, recheck active/uncertain work and current device/helper state, preserve tombstones/receipts, and never replay uncertain deletion. A 14-day age is a suggestion, not authority. Keep schema 3 downgrade protection.
- Simulator deletion is a person's confirmed action on one exact UDID (`delete_simulator`), never automatic and never selected by name, age or staleness alone. The reviewed `lastUsedAt` must still match; only a `Shutdown`, unstreamed device with no active preview operation qualifies, rechecked at acceptance and immediately before `simctl delete`, then confirmed gone from a fresh listing. Stop/cancel/idle policy still never delete. Keep the lazy schema 4 bump (first deletion record) and never lower a ledger version on open.
- The Machines view reaches other Macs only through discovered or configured peers' `tailscale serve` origins with this Mac's tailnet identity. Never forward the token or cookies, never turn a client-supplied machine ID into a URL, and act on another Mac only for an owner-level session.
- Readiness needs a valid initial configuration/keyframe and exact app process still present after it, not helper startup alone. Keep historical ready receipts separate from current health/client display. Release probe subscriptions.

## Rules that keep the host's simulators alive

- **Never register CoreSimulator/ROCK callbacks from simbridge** (`registerScreenCallbacksWithUUID:…`, `registerCallbackWithUUID:damageRectanglesCallback:`, `…ioSurfacesChangeCallback:` and the like). SimRenderServer invokes the block with its own argument layout; one mismatch crashes the shared render server, which in turn crashed `backboardd` and shut simulators down during development. Detect changes by polling `IOSurfaceGetSeed` and re-reading `framebufferSurface`, as the helper does now.
- If you must call a private method, get its exact types first: `_protocol_getMethodTypeEncoding` gives extended block signatures.
- Test risky helper changes against a throwaway simulator you booted yourself, never the user's long-running ones, and check `~/Library/Logs/DiagnosticReports` for new `SimRenderServer`/`backboardd` reports afterwards.

## Private API notes (Xcode 26.2 and 27.2 beta)

- SimulatorKit moved: `Contents/Developer/Library/PrivateFrameworks/` through Xcode 26, `Contents/SharedFrameworks/` from Xcode 27. The helper checks both.
- Running a newer Xcode's `simctl` for the first time installs its CoreSimulator automatically. That restarts the simulator service and shuts down every booted simulator, so warn whoever owns the Mac first.
- Runtime import is also shared-service work: an iOS 27 cryptex-to-DMG import interrupted SimLaunchHost and shut down existing simulators even without changing CoreSimulator versions. Coordinate a maintenance window, snapshot booted devices, and check for new `SimLaunchHost` reports as well as `SimRenderServer`/`backboardd`. Do not infer successful installation from `isAvailable` alone; confirm signature, creation and boot. Never fix registration by killing shared services without permission.
- After a cryptex/DMG registration transition, wait for the registry to settle and check that `simctl list runtimes` uses the verified image's actual bundle path. Restarting the user-level service/launch host before that transition settles can leave another stale path. A second authorized restart after it settled resolved the iOS 27.0 validation failure; root-service restart was not needed. Prefer a host meeting Xcode's declared minimum macOS version.

- `IndigoHIDMessageForMouseNSEvent(CGPoint *p, CGPoint *p2, target, NSEventType, CGSize size, edge)` builds a complete touch message. With `size = {1,1}`, points are 0–1 ratios. Touch target `0x32`, hardware buttons `0x33`. It returns NULL for drag events within ~16 ms of the previous message (handled by coalescing).
- iOS ignores touches held for under about 40 ms; the helper enforces a 45 ms minimum.
- `SimDeviceLegacyHIDClient` learns its mach port asynchronously; sends retry on `machPortNotConnected`.
- The main display descriptor has `state.displayClass == 0`, and `framebufferSurface` is BGRA at native pixels.

## Checks

```bash
npm test
node scripts/workbench-ui-smoke.js # opt-in installed Chrome; shelf/filter/theme/viewer/touch layout, synthetic HTTP/WS
node scripts/storage-ui-smoke.js  # opt-in installed Chrome, synthetic files/server, no simulator commands
node scripts/machines-ui-smoke.js # opt-in installed Chrome, two synthetic servers (this Mac + a peer), no simulator commands
node bin/simportal.js doctor
node bin/simportal.js selftest   # end to end on a throwaway simulator
node bin/simportal.js stop; node bin/simportal.js start   # pick up server changes
```
