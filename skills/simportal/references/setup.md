<!-- Bundled from README.md; regenerate with npm run skill:sync in SimPortal. -->

# SimPortal

Use the iOS simulators on your Mac from any browser, including the one on your iPhone or iPad. Tap, swipe, type and install builds as if the simulator were in your hand.

<p align="center">
  <img src="docs/images/workbench.png" alt="The SimPortal workbench with three running simulators" width="100%">
</p>

<p align="center">
  <img src="docs/images/viewer.png" alt="An iPhone simulator streaming in the desktop viewer" width="76%">
  <img src="docs/images/phone.png" alt="The same viewer on an iPhone" width="22%">
</p>

- **Live and fast.** H.264 video with touch, multi-touch, scrolling, a hardware keyboard, paste and the Home and Lock buttons. Works in Chrome, Edge and Safari.
- **All your simulators on one page.** Running ones show as live screens. Boot one with a click, switch with ⌘K, or drop a zipped `.app` on the page to install and launch it.
- **Private by default.** The server only listens on your Mac. Turn on Tailscale to reach it from your other devices over your own tailnet.
- **No dependencies.** A small native helper plus Node's standard library. No npm packages, and no Screen Recording permission.

## Requirements

- A Mac with Xcode
- Node.js 22.13 or newer
- [Tailscale](https://tailscale.com), only if you want to open it from other devices

## Quick start

```bash
git clone https://github.com/ronnie3786/simportal.git
cd simportal
native/build.sh
node bin/simportal.js open --browser
```

Your browser opens to the workbench. Click a simulator to stream it, or **Boot** one that's off. The server keeps running in the background at `http://127.0.0.1:4280`.

Optional extras:

| To | Run |
|---|---|
| Type `simportal` instead of `node bin/simportal.js` | `npm link` |
| Start SimPortal when you log in | `simportal service install` |
| Show the access token | `simportal token` |
| Check that your Xcode is supported | `simportal doctor` |

## Open it from your iPhone, iPad or another Mac

```bash
simportal tailscale enable
```

That gives you a private link like `https://YOUR_MAC.YOUR_TAILNET.ts.net:8530` that only works on your tailnet. If you're signed in to Tailscale as the Mac's owner, you skip the token. To let someone else in, add their Tailscale login to `tailscale.allowedLogins` in `~/.simportal/config.json`, or give them the token.

## Using it

- **Tap and swipe** with the mouse or trackpad. Option-drag to pinch.
- **Type** after clicking the screen. ⌘V pastes, ⌘⇧H is Home, ⌘S saves a screenshot.
- **Tools** opens links and deep links, launches and installs apps, switches light and dark mode, and sets stream quality.
- **⌘K** switches simulators. `[` and `]` step through the running ones.
- **Watch** (`/watch`) follows whichever simulator is in focus. It's handy on a second screen.
- **Machines** lists every Mac on your tailnet running SimPortal, with free disk space and old simulators you can clean up.
- **Storage** shows disk use and saved builds.

Closing the page leaves the simulator running.

## Coding agents

Agents get the same simulators through a CLI, an HTTP API and an MCP server.

```bash
simportal use "17 pro"            # pick a simulator
simportal screenshot -o s.png     # image pixels match tap coordinates
simportal tap 201 437
simportal type "hello" --submit
simportal launch com.example.MyApp
```

To add it to Claude Code: `claude mcp add simportal -- simportal mcp`. There's also a portable agent skill in [`skills/simportal`](../SKILL.md). See [docs/agents.md](agents.md) for the full reference.

## After an Xcode update

SimPortal uses Apple's private simulator frameworks, so a new Xcode can break it. Two commands tell you quickly:

```bash
simportal doctor     # checks the private APIs it relies on
simportal selftest   # streams and taps a throwaway simulator
```

### Verified combinations

| Xcode | Simulator runtime |
|---|---|
| 26.2 | iOS 26.2 |
| 27.2 beta | iOS 26.2 and 27.0 |

Testing a beta Xcode without touching your running server is covered in [How it works](how-it-works.md#xcode-versions).

## Security

- The server binds to `127.0.0.1` only and rejects unknown `Host` headers.
- Every request needs the token, a session cookie from signing in with it, or an allowed Tailscale identity.
- Writes from the browser must come from SimPortal's own page.
- Anyone who can run programs as your user on the Mac can reach it, just as they can already control your simulators.

Please report vulnerabilities privately. See [SECURITY.md](security.md).

## Limits

- No rotation yet.
- visionOS, tvOS and watchOS simulators stream, but input is built for iPhone and iPad.
- Install simulator builds (`.app`, usually zipped). Device `.ipa` files won't install.

## More docs

[How it works](how-it-works.md) · [HTTP API](api.md) · [Saved builds](builds.md) · [Previews](portals.md) · [Network capture](network.md) · [Viewer protocol](viewer-protocol.md)

SimPortal isn't affiliated with Apple.

## License

[MIT](../LICENSE) © Ronnie Rocha
