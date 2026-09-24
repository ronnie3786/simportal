---
name: simportal
description: Drive and watch iOS simulators on this Mac through SimPortal. Use when a task needs to see or operate an app in the iOS Simulator (tap, type, swipe, screenshot, install or launch a build, open a deep link), when choosing which simulator to use, or when the user wants a live link to watch the simulator from another device.
---

# SimPortal

SimPortal streams the host Mac's simulators to the user's browser and gives you the same devices. Selecting a device is forgiving, and it fails loudly instead of guessing.

If `simportal` isn't on PATH, run `node <path to simportal>/bin/simportal.js` instead. The server starts itself on first use.

## Start every simulator task like this

1. `simportal list --booted` to see what's running (▶ marks the focused one, i.e. what the user is watching).
2. `simportal use <sim>` to pick one. `<sim>` can be words from the name ("17 pro", "checkout"), an alias, a UDID or UDID prefix, or `@booted`. If it's ambiguous you get the candidates (exit 2); pick a UDID from them. Nothing booted? `simportal boot "<name>"`.
3. `simportal url` and give the user the link, so they can watch and take over.

After `use`, commands target that simulator; you can omit `-s`.

## Look, act, look

- `simportal screenshot -o /tmp/s.png` saves an image in **iOS points**. A pixel (x, y) in it is exactly what you pass to `tap`.
- `simportal tap <x> <y>` taps. Add `--duration 0.8` to long-press.
- `simportal swipe <x1> <y1> <x2> <y2> --duration 0.4` swipes. Swipe up to scroll down.
- `simportal type "text" [--submit]` types into the focused field (tap the field first). Any Unicode works.
- `simportal key Enter|Tab|Backspace|Escape|ArrowDown [--mod cmd]` presses a key; `simportal button home|lock` presses a hardware button.
- `simportal openurl myapp://path`, `simportal launch <bundle-id>`, `simportal install Build.app --launch`, `simportal apps`.

Take a fresh screenshot after every action that changes the screen before deciding the next step.

## If the MCP server is connected

Use the matching tools instead (`list_simulators`, `select_simulator`, `get_preview_url`, `screenshot`, `tap`, `swipe`, `type_text`, `press_key`, `press_button`, `open_url`, `launch_app`, `install_app`, …). Same selector rules; omit `simulator` to use the focused one.

## Don't

- Don't shut down or erase a simulator you didn't boot unless asked.
- Don't switch focus away from a simulator the user is actively watching without saying so; `list` shows viewer counts.
- Don't guess coordinates from memory of other apps; screenshot first.
