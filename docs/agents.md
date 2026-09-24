# SimPortal for coding agents

SimPortal gives an agent the same simulators a person is watching in their browser. The loop is:

1. **Pick** a simulator (or use the one the person already has open).
2. **Share** its live link so the person can watch and take over.
3. **Look → act → look**: screenshot, tap/swipe/type, screenshot again.

Everything below works through the CLI (`simportal …`), the MCP server (`simportal mcp`), or HTTP (`/api/…`). They share one server, which starts on its own the first time you run any CLI command.

## Picking a simulator

Every command takes a selector (`-s/--sim` on the CLI, `simulator` in MCP, the path segment in HTTP). Rules, first match wins:

1. `@focus`, `current`, `.` or nothing: the **focused** simulator. That's whatever the person last opened in the browser, or what an agent chose with `use` / `select_simulator`. If nothing is focused and exactly one simulator is booted, that one.
2. `@booted`: the only booted simulator.
3. Exact UDID, alias, slug (`iphone-17-pro`) or name (case-insensitive).
4. UDID prefix of 4+ characters (`5F3A`).
5. Words, where every word must appear in the name, device type, OS, alias or state. Examples: `17 pro`, `checkout`, `ipad booted`, `26.2 max`. When several match, a single booted match wins.

Anything still ambiguous fails with the candidates listed (CLI exit 2, HTTP 409, MCP `isError`) instead of guessing. Retry with a UDID from the list. Add `--first` (CLI) or `first: true` (`PUT /api/focus`) to take the best-ranked match deliberately.

Good habits:
- At the start of a task, run `simportal list --booted` (or MCP `list_simulators`), then `simportal use <sim>`. After that you can omit the selector.
- For a project you touch often, create or alias a dedicated simulator: `simportal create "Checkout QA" --type "iPhone 17 Pro" --alias checkout --boot`. Then `-s checkout` works everywhere.
- Don't drive a simulator the person is visibly using for something else. `list` shows how many viewers each one has.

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

`list_simulators`, `select_simulator`, `get_preview_url`, `boot_simulator`, `screenshot`, `tap`, `swipe`, `type_text`, `press_key`, `press_button`, `open_url`, `list_apps`, `launch_app`, `terminate_app`, `install_app`, `uninstall_app`, `create_simulator`, `set_alias`, `set_appearance`.

Register it:

```bash
claude mcp add simportal -- simportal mcp          # after `npm link`
claude mcp add simportal -- node /path/to/simportal/bin/simportal.js mcp   # without it
```

## HTTP API

Base URL `http://127.0.0.1:4280` on the host, or the tailnet URL. Send `Authorization: Bearer <token>` (`simportal token`). `:sim` is any URL-encoded selector (`%40focus`, `iphone-17-pro`, a UDID).

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/devices` | `?q=&booted=1&family=iphone` | Ranked list with links, aliases, focus, viewers |
| GET | `/api/resolve` | `?q=&first=1` | 409 with `candidates` when ambiguous |
| GET/PUT | `/api/focus` | `{ "device": "<sim>" }` | |
| POST | `/api/devices` | `{ name, deviceType, runtime, alias, boot }` | Create a simulator |
| GET | `/api/devices/:sim` | | One device |
| POST | `/api/devices/:sim/boot` | `{ wait: true }` | Also focuses it |
| POST | `/api/devices/:sim/shutdown` | | |
| GET | `/api/devices/:sim/screenshot` | `?scale=points\|pixels\|0.5&format=png\|jpeg` | Headers `X-Image-Width/Height`, `X-Coordinate-Space` |
| POST | `/api/devices/:sim/tap` | `{ x, y, unit, duration }` | `unit`: points (default), pixels, normalized |
| POST | `/api/devices/:sim/swipe` | `{ x1, y1, x2, y2, unit, duration }` | |
| POST | `/api/devices/:sim/touch` | `{ phase, x, y, unit }` | Low-level began/moved/ended |
| POST | `/api/devices/:sim/type` | `{ text, submit }` | Any Unicode |
| POST | `/api/devices/:sim/key` | `{ key, modifiers }` | |
| POST | `/api/devices/:sim/button` | `{ button }` | home, lock, siri, side |
| POST | `/api/devices/:sim/openurl` | `{ url }` | |
| GET | `/api/devices/:sim/apps` | `?all=1` | |
| POST | `/api/devices/:sim/launch` | `{ bundleId, relaunch }` | |
| POST | `/api/devices/:sim/terminate` | `{ bundleId }` | |
| POST | `/api/devices/:sim/uninstall` | `{ bundleId }` | |
| POST | `/api/devices/:sim/install` | raw zip body + `X-Filename`, or `{ path }` | `?launch=1` |
| POST | `/api/devices/:sim/appearance` | `{ mode }` | dark, light |
| GET/POST | `/api/devices/:sim/pasteboard` | `{ text, paste }` | Read or set the simulator clipboard |
| PUT | `/api/devices/:sim/pin` | `{ pinned }` | |
| POST/DELETE | `/api/aliases`, `/api/aliases/:alias` | `{ alias, device }` | |
| GET | `/api/events` | | Server-sent events: `devices`, `focus` |
| WS | `/ws/devices/:sim` | | Live stream and input; this is what the viewer uses |
