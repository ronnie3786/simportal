<!-- Bundled from docs/agents.md; regenerate with npm run skill:sync in SimPortal. -->

# SimPortal for coding agents

SimPortal gives an agent the same simulators a person is watching in their browser. The loop is:

1. **Pick** a simulator (or use the one the person already has open).
2. **Share** its live link so the person can watch and take over.
3. **Look → act → look**: screenshot, tap/swipe/type, screenshot again.

Use the host CLI (`simportal …`), its stdio MCP server (`simportal mcp`), or HTTP (`/api/…`). CLI/MCP use local private configuration and can start that host's server on first API use; they do not select a remote origin. Remote application clients use authenticated HTTP against the intended host. See [API/authentication](api.md), [application integration](integration.md), and the [portable agent skill](agent-skill.md).

## Picking a simulator

Every command takes a selector (`-s/--sim` on the CLI, `simulator` in MCP, the path segment in HTTP). Rules, first match wins:

1. `@focus`, `current`, `.` or nothing: the **focused** simulator. That's whatever the person last opened in the browser, or what an agent chose with `use` / `select_simulator`. If nothing is focused and exactly one simulator is booted, that one.
2. `@booted`: the only booted simulator.
3. Exact UDID, alias, slug (`iphone-17-pro`) or name (case-insensitive).
4. UDID prefix of 4+ characters (`5F3A`).
5. Words, where every word must appear in the name, device type, OS, alias or state. Examples: `17 pro`, `checkout`, `ipad booted`, `26.2 max`. When several match, a single booted match wins.

Anything still ambiguous fails with the candidates listed (CLI exit 2, HTTP 409, MCP `isError`) instead of guessing. Retry with a UDID from the list. Add `--first` (CLI) or `first: true` (`PUT /api/focus`) to take the best-ranked match deliberately.

Good habits:
- At the start of a task, inspect `simportal list --booted` (or MCP `list_simulators`), resolve an authorized exact UDID, and pass it on every input/screenshot call (`-s <udid>` or MCP `simulator`). Do not implicitly take shared focus in concurrent workflows. CLI `use` changes focus only; MCP `select_simulator` also boots by default unless `boot:false`. Use them only when that behavior is intended and authorized.
- For a project you touch often, create or alias a dedicated simulator: `simportal create "Checkout QA" --type "iPhone 17 Pro" --alias checkout --boot`. Then `-s checkout` works everywhere.
- Don't drive a simulator the person is visibly using for something else. `list` shows how many viewers each one has.

## From a compiled build to a new portal

Use the [durable portal lifecycle API](portals.md) for a **simulator** `.app` already built on the server's Mac. Configure `lifecycle.artifactRoots` first; compilation remains in your project workflow.

```sh
simportal capabilities --json
# Generate and retain one UUID plus this payload. Reuse both after a lost response.
simportal portal start --app /approved/builds/Example.app --name "Feature Preview" \
  --type com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
  --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2 \
  --request-id "<retained-client-uuid>" --json
simportal operation watch <operation-id> --jsonl --timeout 300
simportal portal status <portal-id> --json
```

The server owns the work after acceptance, persists receipts and exposes replayable operation events. A watch timeout does not cancel it. Use exact portal/operation IDs and the returned UDID, never global focus or a shared alias for concurrent previews. No focus is changed by portal creation. A fresh request ID creates a fresh owned simulator; never generate a new ID just because a response was lost.

`ready` records confirmed launch, a valid initial encoded frame and a subsequent exact app-process observation, not client display or app-specific UI readiness. Closing a viewer never shuts down the simulator. Cancellation/stop are explicit durable actions; neither deletes simulator data. Interrupted effects become `outcome_unknown` rather than being replayed blindly.

The legacy `create`, `boot`, `install` and `launch` commands remain separate, non-idempotent operations. `/api/events` remains the shelf/focus feed; lifecycle progress is at `/api/operations/:id/events`. See [portals.md](portals.md) for complete HTTP/MCP, SSE, cancellation, recovery and limits.

For beta Xcode checks, use the [isolated self-test procedure](setup.md#verified-combinations). The server's startup environment chooses Xcode, not a later CLI command's environment.

## Multiple builds and checkpoints

Use the [checkpoint build catalog](builds.md) when one feature/session produces several builds. `simportal capabilities --json` exposes the actual allowed intake roots. Register each output using a fresh build UUID, stable project/feature IDs, producing session and checkpoint ID/label. Registration stages the app without creating a simulator. Then use `portal start --build-id <uuid>` for an on-demand preview of that exact saved build.

Use `build list --project <id> --feature <id>` and optional session/checkpoint filters; retain returned IDs rather than choosing the latest `.app` or current simulator focus. One checkpoint may contain multiple builds and one build may have several previews. Session rotation never changes earlier build attribution. Metadata is caller-reported and cannot advance workflow gates. The catalog is implemented in SimPortal; a native workflow inspector integration is separate.

## Disk space and build cleanup

`storage --json` / `GET /api/storage` / MCP `get_storage` reports volume capacity/free bytes, measured managed build sizes, 14-day age grouping, eligibility and blockers. The browser has the same view at `/storage`. Only registered, server-owned staged copies are cleanup targets; input builds, legacy per-portal copies, Xcode caches, devices and app data are excluded.

Age is not authorization. After explicit user confirmation of an exact build, use `build delete <id> --request-id <uuid> --digest <artifact.digest|none> --confirm --json`, or MCP `delete_build`. Observe the returned operation. Preserve request IDs across lost responses; never assume acceptance means deletion succeeded. History remains and deleted builds cannot produce new previews. See [full cleanup semantics](builds.md#storage-and-explicit-cleanup).

Simulator devices are separate. `simulators --stale --json` / `GET /api/simulators` lists this Mac's devices with size, last use, 7-day staleness and blockers; the browser's **Machines** page shows every SimPortal Mac on the tailnet. Deleting a device erases its app data, so only after the user explicitly confirms that exact simulator: `simulators delete <udid> --request-id <uuid> --last-used <reviewed lastUsedAt|none> --confirm --json`, then observe the operation. There is no MCP deletion tool. See [simulator deletion](api.md#simulator-overview-and-deletion).

## Coordinates

- Default unit: **iOS points**, origin at the top-left of the screen in portrait (the iPhone 17 Pro is 402×874).
- `simportal screenshot` and MCP `screenshot` return images **in points**, so pixel (x, y) in the image is exactly the tap coordinate. Use `--pixels` for full resolution; tap then needs `--pixels` too.
- `--normalized` takes 0–1 fractions of the screen.
- Swipe up (`y2 < y1`) to scroll content down. Durations of 0.1–0.2 s fling; 0.5 s or more drag precisely. Hold a tap for `--duration 0.8` to long-press.

## Showing the person what you're doing

- `simportal url` (MCP `get_preview_url`) prints the live link for the focused simulator. Share it at the start of a UI task.
- `https://<your-mac>.<tailnet>.ts.net:8530/watch` follows the focused simulator, so it switches when you run `use`.
- Viewers see a yellow ring where you tap, a trail where you swipe, and an "Agent at work" tag while you act.

## CLI reference

```
simportal list [query] [--booted] [--all] [--json]
simportal use <sim> | focus | resolve <sim> | url [sim] | open [sim] [--browser]
simportal boot <sim> [--no-wait] | shutdown <sim>
simportal screenshot [sim] [-o file] [--pixels] [--jpeg]
simportal tap <x> <y> [--duration s] [-s sim]
simportal swipe <x1> <y1> <x2> <y2> [--duration s] [-s sim]
simportal type <text…> [--submit] [-s sim]
simportal key <Enter|Tab|Backspace|Escape|ArrowUp|a|7|F5…> [--mod cmd,shift] [-s sim]
simportal button <home|lock|siri|side> [-s sim]
simportal openurl <url> | apps [--all] | launch <bundle-id> | terminate <bundle-id> | uninstall <bundle-id>
simportal install <path.app|build.zip> [--launch]
simportal appearance <dark|light>
simportal alias <name> <sim> | unalias <name> | pin <sim> | unpin <sim>
simportal create <name> [--type "iPhone 17 Pro"] [--runtime "iOS 26.2"] [--alias a] [--boot]
```

Add `--json` to any command for structured output. Exit codes: 0 ok, 1 error, 2 ambiguous selector (candidates in the output), 3 not found.

## MCP tools

Durable lifecycle and builds: `get_capabilities`, `get_storage`, `delete_build`, `register_build`, `list_builds`, `get_build`, `start_portal`, `list_portals`, `get_portal`, `get_operation`, `cancel_operation`, `stop_portal`. See [field names and semantics](portals.md#mcp).

Existing device controls: `list_simulators`, `select_simulator`, `get_preview_url`, `boot_simulator`, `screenshot`, `tap`, `swipe`, `type_text`, `press_key`, `press_button`, `open_url`, `list_apps`, `launch_app`, `terminate_app`, `install_app`, `uninstall_app`, `create_simulator`, `set_alias`, `set_appearance`.

Register it:

```bash
claude mcp add simportal -- simportal mcp          # after `npm link`
claude mcp add simportal -- node /path/to/simportal/bin/simportal.js mcp   # without it
```

## HTTP API

The additive [portal routes](portals.md#http-routes) provide durable operations. Existing device routes below remain unchanged (create with `boot:true` now returns a fresh Booted snapshot).

Base URL defaults to `http://127.0.0.1:4280` on the host, or the configured private remote origin. A trusted HTTP client sends `Authorization: Bearer <token>` loaded from private configuration, never printed or placed in command arguments/URLs. See [authentication](api.md#connection-and-authentication). `:sim` is any URL-encoded selector (`%40focus`, `iphone-17-pro`, a UDID); use exact UDIDs for concurrent work. These legacy controls do not gain durable idempotency from an extra request ID.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/devices` | `?q=&booted=1&family=iphone` | Ranked list with links, aliases, focus, viewers |
| GET | `/api/device-types` | | Installed device types and available runtimes |
| GET | `/api/resolve` | `?q=&first=1` | 409 with `candidates` when ambiguous |
| GET/PUT | `/api/focus` | PUT `{ device, first, source }` (`query` is a legacy alternative to `device`) | Defaults: `first:false`, `source:"api"`; changes shared focus, no boot |
| POST | `/api/devices` | `{ name, deviceType, runtime, alias, boot }` | Create a simulator |
| GET | `/api/devices/:sim` | | One device |
| POST | `/api/devices/:sim/boot` | `{ wait: true, focus: false }` | Focuses by default unless `focus:false` |
| POST | `/api/devices/:sim/shutdown` | | |
| GET | `/api/devices/:sim/screenshot` | `?scale=points\|pixels\|0.5&format=png\|jpeg&quality=0.85` | Defaults to PNG/points. Headers `X-Image-Width/Height`, `X-Coordinate-Space`; custom resized images require coordinate conversion |
| POST | `/api/devices/:sim/tap` | `{ x, y, unit, duration }` | `unit`: points (default), pixels, normalized |
| POST | `/api/devices/:sim/swipe` | `{ x1, y1, x2, y2, unit, duration }` | |
| POST | `/api/devices/:sim/touch` | `{ phase, x, y, unit }` | Low-level began/moved/ended |
| POST | `/api/devices/:sim/type` | `{ text, submit }` | Any Unicode |
| POST | `/api/devices/:sim/key` | `{ key, modifiers, phase }` | `modifiers` array or comma/space-separated names; phase defaults to `press`, can be `down`/`up` (pair releases) |
| POST | `/api/devices/:sim/button` | `{ button, duration }` | home, lock, siri, side; duration in seconds |
| POST | `/api/devices/:sim/openurl` | `{ url }` | |
| GET | `/api/devices/:sim/apps` | `?all=1` | |
| POST | `/api/devices/:sim/launch` | `{ bundleId, relaunch }` | |
| POST | `/api/devices/:sim/terminate` | `{ bundleId }` | |
| POST | `/api/devices/:sim/uninstall` | `{ bundleId }` | |
| POST | `/api/devices/:sim/install` | raw zip body + `X-Filename`, or `{ path }` | `?launch=1` |
| POST | `/api/devices/:sim/appearance` | `{ mode }` | dark, light |
| GET/POST | `/api/devices/:sim/pasteboard` | `{ text, paste }` | Read or set the simulator clipboard |
| PUT | `/api/devices/:sim/pin` | `{ pinned }` | |
| POST | `/api/aliases` | `{ alias, device }` | Creates/updates an alias |
| DELETE | `/api/aliases/:alias` | | Removes an alias, not a simulator |
| GET | `/api/devices/:sim/links` | | `{path,local,tailnet}`; legacy links use a device slug |
| GET | `/api/devices/:sim/thumb` | | JPEG thumbnail of a booted device; not point-space input coordinates |
| GET | `/api/events` | | Server-sent events: `devices`, `focus` |
| WS | `/ws/devices/:sim` | | [Viewer stream/input protocol](viewer-protocol.md); connection does not grant scoped/read-only access |

Common response envelopes: inventory `{devices,focus}`; device types `{deviceTypes,runtimes}` (runtime compatibility lists are omitted here; use capabilities); resolve/focus/single-device/boot/create/pin `{device}` (focus can be null; create returns 201); apps `{apps}`; screenshots/thumbnails are image bytes; pasteboard read `{text}`. Alias creation returns `{alias,device}` and removal returns `{removed}` (404 when absent). Most other control writes return `{ok:true}`, launch adds its result (including PID), and install returns `{ok:true,app}`. These are distinct from the durable lifecycle envelopes. Read [errors and retry rules](api.md#errors-and-retries) before retrying mutations.
