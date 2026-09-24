# Working on SimPortal

A live, controllable iOS Simulator in the browser plus a CLI, HTTP API and MCP server for agents. `README.md` explains usage; `docs/agents.md` is the API reference.

## Layout

- `native/simbridge.m`: Objective-C helper, one process per simulator session. Framebuffer capture, H.264/JPEG encode, Indigo HID input. Build with `native/build.sh` (output `bin/simbridge`, git-ignored).
- `lib/`: Node server (no npm dependencies). `server.js` routes and viewer WebSockets, `bridge.js` helper sessions and frame fan-out, `resolve.js` simulator selection, `simctl.js` simctl wrapper and inventory, `ws.js` minimal WebSocket, `mcp.js` MCP server, `keys.js` HID usages (also served to the browser).
- `bin/simportal.js`: the CLI.
- `web/`: build-free UI (`app.js` shelf, switcher and login; `viewer.js` the live viewer).
- `test/`: `npm test` (node:test).

## Rules that keep the host's simulators alive

- **Never register CoreSimulator/ROCK callbacks from simbridge** (`registerScreenCallbacksWithUUID:…`, `registerCallbackWithUUID:damageRectanglesCallback:`, `…ioSurfacesChangeCallback:` and the like). SimRenderServer invokes the block with its own argument layout; one mismatch crashes the shared render server, which in turn crashed `backboardd` and shut simulators down during development. Detect changes by polling `IOSurfaceGetSeed` and re-reading `framebufferSurface`, as the helper does now.
- If you must call a private method, get its exact types first: `_protocol_getMethodTypeEncoding` gives extended block signatures.
- Test risky helper changes against a throwaway simulator you booted yourself, never the user's long-running ones, and check `~/Library/Logs/DiagnosticReports` for new `SimRenderServer`/`backboardd` reports afterwards.

## Private API notes (Xcode 26.2)

- `IndigoHIDMessageForMouseNSEvent(CGPoint *p, CGPoint *p2, target, NSEventType, CGSize size, edge)` builds a complete touch message. With `size = {1,1}`, points are 0–1 ratios. Touch target `0x32`, hardware buttons `0x33`. It returns NULL for drag events within ~16 ms of the previous message (handled by coalescing).
- iOS ignores touches held for under about 40 ms; the helper enforces a 45 ms minimum.
- `SimDeviceLegacyHIDClient` learns its mach port asynchronously; sends retry on `machPortNotConnected`.
- The main display descriptor has `state.displayClass == 0`, and `framebufferSurface` is BGRA at native pixels.

## Checks

```bash
npm test
node bin/simportal.js doctor
node bin/simportal.js selftest   # end to end on a throwaway simulator
node bin/simportal.js stop; node bin/simportal.js start   # pick up server changes
```
