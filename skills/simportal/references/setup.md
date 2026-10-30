<!-- Bundled from README.md; regenerate with npm run skill:sync in SimPortal. -->

# SimPortal

Stream and control the iOS simulators on your Mac from any browser, and give coding agents the same devices.

- **Live and interactive.** Low-latency H.264 video with touch, multi-touch, scrolling, a hardware keyboard, paste, and the Home and Lock buttons. It works in Chrome, Edge and Safari, including Safari on iPhone and iPad.
- **Every simulator on one page.** Running simulators sit on a shelf as live thumbnails. Switch between them with ⌘K, boot one with a click, or drop a zipped `.app` onto the page to install and launch it.
- **Built for agents.** A CLI, an HTTP API and an MCP server all share one forgiving but strict way to pick a simulator ("17 pro", an alias, a UDID prefix, or whatever you're watching). Screenshots come in iOS points, so a pixel in the image is exactly where to tap.
- **Reach it from anywhere, privately.** The server only listens on your Mac. Optional Tailscale support gives you a tailnet-only HTTPS link for your laptop, iPad or phone.
- **No npm dependencies.** A small Objective-C helper plus Node's standard library handles streaming and control. Optional network capture uses an explicitly installed, pinned private Python runtime. No Simulator.app window capture or Screen Recording permission.

> SimPortal uses Apple's private CoreSimulator and SimulatorKit frameworks, like other simulator tools do. Its end-to-end self-test passes with Xcode 26.2 / iOS 26.2 and Xcode 27.2 beta / iOS 26.2 and 27.0. See the [tested combinations and host caveat](#verified-combinations). A new Xcode can break it; `simportal doctor` and `simportal selftest` tell you quickly. It isn't affiliated with Apple.

## Quick start

On the Mac that runs your simulators (macOS with Xcode, and Node.js 22.13 or newer):

```bash
git clone https://github.com/ronnie3786/simportal.git && cd simportal
native/build.sh                         # builds the native helper with clang (a few seconds)
node bin/simportal.js open --browser    # starts the server and opens SimPortal in your browser
```

That's it. You get a shelf of your simulators: click one to stream it, or **Boot** one that's switched off. The server keeps running in the background on `127.0.0.1:4280`.

Next steps, all optional:

| Want to… | Run |
|---|---|
| Type `simportal` instead of `node bin/simportal.js` | `npm link` |
| Check Xcode, the private APIs and your simulators | `simportal doctor` |
| Capture simulator HTTP, HTTPS and live SSE | `simportal network setup`, then `simportal network status` ([details](network.md)) |
| Open it from your iPhone, iPad or another Mac | `simportal tailscale enable` ([details](#reach-it-from-your-other-devices)) |
| Let Claude Code drive your simulators | `claude mcp add simportal -- simportal mcp` |
| Start the server at login | `simportal service install` |
| See or share the access token | `simportal token` |

## The workbench

Running screens sit on a physical-style bench; the device library below supports name/model/OS filtering and family tabs. **Follow focus** watches whichever simulator the agent or user selects. The appearance button cycles system, light and dark themes, saved in this browser only. It does not change the simulated app's appearance.

The viewer and **Storage** share the same responsive layout. Phone-sized screens use a tools sheet, while desktop keeps the inspector alongside the device. Fonts are local system fonts; no external font service is needed. Live inventory updates preserve filter input, keyboard focus, the scrolled bench and expanded agent instructions.

Optional visual/interaction checks use installed Chrome and isolated synthetic data, not your simulators:

```sh
node scripts/workbench-ui-smoke.js
node scripts/storage-ui-smoke.js
node scripts/machines-ui-smoke.js
```

Set `SIMPORTAL_TEST_CHROME` for another installed Chromium executable, and `SIMPORTAL_UI_EVIDENCE` for screenshots. These scripts do not install browsers or boot simulators.

## Requirements

- macOS with Xcode installed (`xcode-select -p` pointing at it, or `DEVELOPER_DIR` set before starting the server). Use a macOS version supported by your Xcode. Tested on Apple silicon with Xcode 26.2 / iOS 26.2 and Xcode 27.2 beta / iOS 26.2 and 27.0.
- Node.js 22.13 or newer, including built-in SQLite for durable lifecycle operations. No npm packages are needed.
- Optional: [Tailscale](https://tailscale.com), for access from other devices.

### Reach it from your other devices

```bash
simportal tailscale enable
```

This runs `tailscale serve` to publish `https://<your-mac>.<your-tailnet>.ts.net:8530`. The link is tailnet-only (no Funnel). Visitors signed in to Tailscale as the Mac's owner get in without a token. To let other people in, add their logins to `tailscale.allowedLogins` in `~/.simportal/config.json`, or share the token.

## In the browser

- **Shelf** (`/`): running simulators as live thumbnails, and everything else in a searchable list. **Boot and open** does both.
- **Viewer** (`/d/<name>`):
  - Click to tap, drag to swipe, and scroll with a trackpad or wheel. Option-drag pinches.
  - Click the screen, then type: keystrokes go to the simulator as a hardware keyboard. ⌘V pastes your clipboard. ⌘⇧H is Home and ⌘S saves a screenshot.
  - The **Tools** panel types or pastes text and copies the simulator's clipboard. It also opens URLs and deep links, launches apps, installs builds, switches light or dark mode, sets stream quality, and shuts the simulator down.
- **⌘K** anywhere switches simulators. `[` and `]` cycle through the running ones.
- **Watch** (`/watch`) follows whichever simulator is focused. Point it at a second screen while an agent works.
- **Machines** (`/machines`): every Mac on your tailnet that runs SimPortal, with its free disk space and all of its simulators. Stale ones are grouped for cleanup ([details](#machines-and-simulator-cleanup)).
- Closing the page leaves the simulator running, with its state intact.

## For coding agents

```bash
simportal list --booted
simportal use "17 pro"            # focus it; later commands can omit the selector
simportal url                     # a live link to share with the person watching
simportal screenshot -o s.png     # in iOS points: image pixel (x, y) == tap (x, y)
simportal tap 201 437
simportal swipe 200 700 200 250   # swipe up to scroll down
simportal type "hello" --submit
simportal launch com.example.MyApp
```

MCP (for Claude Code and other MCP clients):

```bash
claude mcp add simportal -- simportal mcp
```

A portable, agent-independent skill lives in [`skills/simportal`](../SKILL.md). Copy the whole directory into another project's configured skills folder; it includes its own references and MCP tool schemas, with no dependency on this checkout's docs. See [installation and archive packaging](agent-skill.md). [The agent reference](agents.md) covers CLI/MCP/device control.

### Application integration

Start with the [Companion/application integration guide](integration.md) and [HTTP API reference](api.md): connection/authentication, response models, durable retries, SSE, checkpoint selection and cleanup. The [viewer protocol](viewer-protocol.md) documents custom streaming clients. Compilation and workflow authority remain with the calling project; no native Companion picker or scoped WebView grant is implied by these APIs.

### Durable compiled-app portals

For a new feature preview, use `simportal portal start` instead of scripting separate create/boot/install calls. The server stages an allowed local simulator `.app`, then creates, boots, installs, launches and verifies an initial H.264 frame plus the app's process. It returns stable portal/operation IDs immediately, persists step receipts, deduplicates retries by request ID and replays progress events after reconnect.

```sh
simportal capabilities --json
simportal portal start --app /approved/builds/Example.app --name "Feature preview" \
  --type com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro \
  --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-2 \
  --request-id "<retained-client-uuid>" --json
simportal operation watch <operation-id> --jsonl
simportal portal status <portal-id> --json
```

Configure `lifecycle.artifactRoots` first; none are allowed by default. Interrupted effects are never blindly replayed, and cancellation/explicit stop never deletes simulator data. Read [the lifecycle API guide](portals.md) for setup, HTTP/MCP, limits, recovery and the difference between historical readiness and a client displaying live video. Compilation and embedded WebView integration remain outside this API. Previews can optionally boot slim with [simslim](portals.md#optional-slim-preview-simulators) to cut each simulator's idle memory by about two thirds.

### Multiple checkpoint builds

A feature or agent session can retain several named checkpoint builds. `build register` saves an immutable app/digest with explicit project, feature, producing-session and checkpoint IDs, **without booting a simulator**. `build list` filters that catalog; `portal start --build-id` creates a preview of the exact saved bytes on demand. New builds never silently replace old ones, and several previews can share one registered artifact.

[The build catalog guide](builds.md) covers discovery of the allowed intake directory, folder layout, CLI/HTTP/MCP and workflow integration boundaries.

### Storage and cleanup

Open **Storage** in the browser toolbar to see disk capacity/free space and saved-build sizes. Builds **14+ days old** appear separately as potential cleanup options. Nothing expires automatically. Confirm deletion per build; active previews are protected. Cleanup removes only the registered managed copy, never original intake output, simulator devices/app data or Xcode caches. Build history and retry receipts remain.

Agents can use `simportal storage --json`, `build delete ... --confirm`, or MCP `get_storage` / `delete_build`. [Cleanup scope, safety and recovery](builds.md#storage-and-explicit-cleanup).

### Machines and simulator cleanup

Simulators pile up: every fresh preview, QA run and Xcode test device keeps its data until someone deletes it. Open **Machines** to see every Mac on your tailnet that runs SimPortal, how much disk each has free, and each Mac's simulators with their size and when they were last used.

- **Stale** means shut down and not used for **7+ days**. "Used" is the last boot, plus any time SimPortal saw the simulator running (it looks every few minutes). Pinned, aliased and focused simulators are never suggested. Stale is a suggestion; nothing is deleted automatically.
- **Delete** one simulator, or **Delete all** of a Mac's stale ones, after a confirmation that lists what goes. Booted, streaming and in-use simulators can't be deleted, and a simulator used since you loaded the page is refused rather than deleted.
- Deletion removes the device and its app data, like `xcrun simctl delete`, and nothing else: saved builds, Xcode caches and runtimes stay. Each deletion is a durable, retry-safe request, so a dropped connection never deletes twice.

Other Macs appear when they run SimPortal with `simportal tailscale enable` and belong to the same Tailscale owner. This Mac reads their lists and forwards deletions through their `tailscale serve`, which recognizes you by your tailnet identity; no token leaves the Mac. To add a Mac that discovery misses, list its origin in `fleet.peers` in `~/.simportal/config.json`, for example `"fleet": { "peers": ["https://studio.example.ts.net:8530"] }`. Set `"discover": false` to stop probing other Macs.

From the command line:

```bash
simportal simulators --stale                 # this Mac's stale simulators
simportal simulators delete <udid> --request-id <uuid> --last-used <reviewed lastUsedAt|none> --confirm
```

[The API reference](api.md#simulator-overview-and-deletion) covers the overview, deletion, and the machine routes.

### Picking a simulator

Anywhere a simulator is expected:

| You give | You get |
|---|---|
| nothing or `@focus` | The focused simulator: the last one opened in a browser or chosen with `use` |
| `@booted` | The only booted simulator |
| a UDID, or its first 4+ characters | That simulator |
| an alias (`simportal alias checkout "17 pro"`) | That simulator |
| a name, slug or words from it (`17 pro`, `ipad booted`) | The unique match. If several match and exactly one is booted, the booted one |

Anything still ambiguous fails with the candidate list (CLI exit code 2, HTTP 409) instead of guessing.

## After an Xcode update

```bash
simportal doctor     # are the private API shapes unchanged?
simportal selftest   # video, touch, keyboard and buttons on a throwaway simulator
```

### Verified combinations

| Xcode | Simulator runtime | Result |
|---|---|---|
| 26.2 (17C52) | iOS 26.2 | End-to-end self-test passed |
| 27.2 beta (27B5019j) | iOS 26.2 | End-to-end self-test passed, rechecked 2026-09-29 |
| 27.2 beta (27B5019j) | iOS 27.0 (24A434) | All 8 end-to-end self-test checks passed, 2026-09-29; host caveat below |

The self-test checks private API shapes, simulator creation and boot, H.264 frames, screenshots, input-triggered screen changes, and new simulator crash reports. It does not prove a particular app's install/launch behavior or embedded WebView compatibility.

To try a beta without switching your default Xcode or stopping the live server, use an isolated server home and an unused port:

```bash
(
  export SIMPORTAL_HOME="$(mktemp -d /tmp/simportal-beta.XXXXXX)"
  export SIMPORTAL_PORT=4281  # choose a port not already in use
  export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer
  trap 'node bin/simportal.js stop' EXIT
  node bin/simportal.js selftest --runtime "iOS 26.2"
)
```

Set `DEVELOPER_DIR` before **starting** the server. Changing it on a CLI command does not change an already-running server's Xcode. The helper's `doctor` command inspects the CLI's environment, so that alone does not establish which Xcode a running server uses.

Input follows the loaded CoreSimulator version. CoreSimulator 1155.4 and newer use the DTUHID guest service for touches, hardware buttons and keyboard input; older versions use Indigo. The helper checks the guest service with a harmless readiness request before opening the stream, since a successful port lookup or send can otherwise hide dropped input. A cold guest can take several seconds to answer. Native input errors also appear in the viewer. Rebuild the helper and restart the server after updating this code; this does not shut down existing simulators.

**Before using a newly installed Xcode or importing a runtime:** the first `simctl` invocation can upgrade the shared CoreSimulator service, and runtime imports can also interrupt shared simulator processes. Either can shut down other booted simulators. An isolated SimPortal server does not isolate those Apple services. Coordinate a maintenance window with the Mac's owner first. Runtime downloads are separate and are never performed by the self-test.

The iOS 27.0 installation initially encountered a cryptex registration error. Importing the downloaded DMG through `xcodebuild -importPlatform` produced a signature-verified image, but CoreSimulator retained an old runtime path until its registration settled and the user-level service and launch host were restarted again in an authorized maintenance window. The subsequent self-test passed. The import and earlier registration transition also produced SimLaunchHost crashes; no new simulator-process crash reports appeared during the final passing test and restoration.

Do not treat a runtime listed as available as proof that boot or streaming works. Confirm the active path matches the verified image before testing, and coordinate any shared-service restart with its users. **Host caveat:** this successful test ran on macOS 26.2, below the Xcode beta's declared macOS 26.6 minimum. It proves the tested SimPortal operations on that machine, not an Apple-supported Xcode/host combination. A supported-host validation remains necessary.

## How it works

```
browser ─ wss/https ─▶ [tailscale serve] ─▶ Node server (127.0.0.1) ─ stdin/stdout ─▶ simbridge, one per simulator
                                              REST · SSE · CLI · MCP                  CoreSimulator framebuffer → VideoToolbox
                                              xcrun simctl                            SimulatorKit Indigo HID ← touches, keys
```

[docs/how-it-works.md](how-it-works.md) covers the video and input pipelines, the security model and the measurements.

## Security

- The server binds to loopback only. It rejects requests for unknown `Host` headers, which blocks DNS rebinding.
- Access needs the token, a session cookie set by signing in with the token, or (through `tailscale serve` only) an allowed tailnet identity.
- Cookie-authenticated writes and WebSocket upgrades must come from the page's own origin.
- Anyone who can run processes as your user on the Mac can reach the server and read the token, just as they can already drive your simulators.

Report vulnerabilities privately; see [SECURITY.md](security.md).

## Limits

- No rotation yet. The stream follows the framebuffer's native orientation.
- visionOS, tvOS and watchOS simulators stream, but input is designed for iPhone and iPad.
- Install simulator builds (`.app`, usually zipped). Device `.ipa` files won't install.

## License

[MIT](../LICENSE)
