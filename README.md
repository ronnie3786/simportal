# SimPortal

Stream and control the iOS simulators on your Mac from any browser, and give coding agents the same devices.

- **Live and interactive.** Low-latency H.264 video with touch, multi-touch, scrolling, a hardware keyboard, paste, and the Home and Lock buttons. It works in Chrome, Edge and Safari, including Safari on iPhone and iPad.
- **Every simulator on one page.** Running simulators sit on a shelf as live thumbnails. Switch between them with ⌘K, boot one with a click, or drop a zipped `.app` onto the page to install and launch it.
- **Built for agents.** A CLI, an HTTP API and an MCP server all share one forgiving but strict way to pick a simulator ("17 pro", an alias, a UDID prefix, or whatever you're watching). Screenshots come in iOS points, so a pixel in the image is exactly where to tap.
- **Reach it from anywhere, privately.** The server only listens on your Mac. Optional Tailscale support gives you a tailnet-only HTTPS link for your laptop, iPad or phone.
- **No dependencies.** A small Objective-C helper plus Node's standard library. No npm packages, no Simulator.app window capture, no Screen Recording permission.

> SimPortal uses Apple's private CoreSimulator and SimulatorKit frameworks, like other simulator tools do. It's verified against Xcode 26.2, and a new Xcode can break it. `simportal doctor` and `simportal selftest` tell you quickly. It isn't affiliated with Apple.

## Requirements

- macOS with Xcode installed (`xcode-select -p` pointing at it). Verified with Xcode 26.2 and iOS 26.2 simulators on Apple silicon.
- Node.js 22 or newer.
- Optional: [Tailscale](https://tailscale.com), for access from other devices.

## Install

```bash
git clone https://github.com/ronnie3786/simportal.git
cd simportal
native/build.sh          # builds bin/simbridge with clang
npm link                 # optional: puts `simportal` on your PATH
simportal doctor         # checks Xcode, the private APIs, your simulators
simportal open --browser # boots/focuses a simulator and opens the viewer
```

Without `npm link`, run `node bin/simportal.js` wherever this README says `simportal`.

The server starts itself on first use and listens on `127.0.0.1:4280`. `simportal token` prints the access token, and `simportal open --browser` signs your browser in for you. To start the server at login, run `simportal service install`.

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

There are also a Claude Code skill in [`skills/simportal`](skills/simportal/SKILL.md) and an HTTP API. [docs/agents.md](docs/agents.md) covers all three.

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

To try a beta without switching your default Xcode, stop the server and run the self-test with `DEVELOPER_DIR`:

```bash
simportal stop
DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer simportal selftest
```

## How it works

```
browser ─ wss/https ─▶ [tailscale serve] ─▶ Node server (127.0.0.1) ─ stdin/stdout ─▶ simbridge, one per simulator
                                              REST · SSE · CLI · MCP                  CoreSimulator framebuffer → VideoToolbox
                                              xcrun simctl                            SimulatorKit Indigo HID ← touches, keys
```

[docs/how-it-works.md](docs/how-it-works.md) covers the video and input pipelines, the security model and the measurements.

## Security

- The server binds to loopback only. It rejects requests for unknown `Host` headers, which blocks DNS rebinding.
- Access needs the token, a session cookie set by signing in with the token, or (through `tailscale serve` only) an allowed tailnet identity.
- Cookie-authenticated writes and WebSocket upgrades must come from the page's own origin.
- Anyone who can run processes as your user on the Mac can reach the server and read the token, just as they can already drive your simulators.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## Limits

- No rotation yet. The stream follows the framebuffer's native orientation.
- visionOS, tvOS and watchOS simulators stream, but input is designed for iPhone and iPad.
- Install simulator builds (`.app`, usually zipped). Device `.ipa` files won't install.

## License

[MIT](LICENSE)
