<!-- Bundled from docs/how-it-works.md; regenerate with npm run skill:sync in SimPortal. -->

# How SimPortal works

## Pieces

| Part | What it does |
|---|---|
| `native/simbridge.m` | One helper process per active simulator. It reads the framebuffer, encodes video and injects input. |
| `lib/server.js` | HTTP API, a viewer WebSocket per browser tab, server-sent events for the shelf, and the static UI. |
| `lib/bridge.js` | Starts and stops helpers, parses their output, and fans video out to viewers with per-viewer backpressure. |
| `lib/resolve.js` | Simulator selection shared by the CLI, API and MCP. |
| `web/` | Build-free UI: WebCodecs H.264 decoding with a JPEG fallback. |

## Video

1. The helper finds the simulator's main display through CoreSimulator (`SimDevice.io` → the port whose descriptor state has `displayClass == 0`) and takes its `framebufferSurface`, a BGRA IOSurface at native resolution. It needs no Simulator.app window and no Screen Recording permission.
2. It polls the surface's seed (`IOSurfaceGetSeed`) up to 120 times a second and encodes only when the seed changes. A static screen costs close to nothing.
3. Each frame is copied and scaled with `VTPixelTransferSession`, then encoded by a real-time, low-latency VideoToolbox H.264 session. After the screen settles, it's re-encoded three more times so the final frame is sharp.
4. Viewers get the AVCC stream over a WebSocket and decode it with WebCodecs `VideoDecoder`. Browsers without WebCodecs fall back to JPEG frames.
5. A viewer that falls behind is sent nothing until its socket drains, then resynced on a keyframe. One slow phone doesn't hold anyone else back.

## Input

- Touches use SimulatorKit's `IndigoHIDMessageForMouseNSEvent`, with points given as 0–1 ratios (screen size `{1, 1}`). They're sent through `SimDeviceLegacyHIDClient`. Two-finger gestures pass a second point. Every touch is held at least 45 ms, because iOS ignores shorter ones.
- Hardware buttons use `IndigoHIDMessageForButton`, and keys use `IndigoHIDMessageForKeyboardArbitrary` with USB HID usages. Text outside US-ASCII is pasted through the simulator's pasteboard.
- A notched mouse wheel jumps 100+ px per event, which iOS won't treat as a drag. The browser instead moves a virtual finger toward the target at most 28 px per frame, and lifts it once it has rested.
- If a viewer disconnects mid-gesture, the server lifts the finger and releases any held keys.

## Staying safe with private APIs

- The helper **never registers CoreSimulator callbacks**. Those blocks run inside the shared SimRenderServer, and a wrong block signature crashes it, which takes running simulators down with it. Polling avoids that whole class of failure.
- `simportal doctor` checks the exact prototypes of the Indigo functions, builds (without sending) a touch message to confirm its memory layout, and confirms the HID client and display protocols still exist. `simportal selftest` then exercises everything on a throwaway simulator and checks the crash logs.

## Measurements

On an Apple silicon Mac with Xcode 26.2:

- Input to changed frame: 12–106 ms through a Tailscale HTTPS link. WebSocket round trips were 1–6 ms.
- Streaming a 2064×2752 iPad at about 58 fps used about 7% of one CPU core, and an idle session about 0.2%.
- H.264 averaged about 0.8 Mbps in normal use, since frames are only sent on change.

## Xcode versions

`simportal doctor` checks the private API shapes; `simportal selftest` creates a throwaway simulator and checks boot, H.264 frames, screenshots, input and new crash reports. It doesn't prove that a particular app installs or launches.

Input follows the loaded CoreSimulator version. CoreSimulator 1155.4 and newer use the DTUHID guest service for touches, buttons and keyboard; older versions use Indigo. After updating SimPortal, rebuild the helper and restart the server. Running simulators stay up.

To try a beta Xcode without switching your default or stopping the running server, use an isolated server home and a free port:

```bash
(
  export SIMPORTAL_HOME="$(mktemp -d /tmp/simportal-beta.XXXXXX)"
  export SIMPORTAL_PORT=4281
  export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer
  trap 'node bin/simportal.js stop' EXIT
  node bin/simportal.js selftest --runtime "iOS 26.2"
)
```

Set `DEVELOPER_DIR` before starting the server. Changing it on a later CLI command doesn't change the Xcode a running server uses.

The first `simctl` run after installing a new Xcode, and importing a runtime, can restart Apple's shared CoreSimulator service and shut down other booted simulators. An isolated SimPortal server doesn't isolate those services, so pick a quiet moment.

The Xcode 27.2 beta results ran on macOS 26.2, below that beta's declared macOS 26.6 minimum.
