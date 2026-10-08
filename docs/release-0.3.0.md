# SimPortal 0.3.0

SimPortal 0.3.0 adds optional, per-simulator HTTP, HTTPS, and live Server-Sent Events capture. The server attributes retained events to an exact simulator boot, redacts common credential fields, bounds all in-memory history, and keeps capture running independently of browser connections.

Existing streaming, control, CLI, and MCP workflows continue when capture is not installed. App launches report the observed capture state and still proceed when setup, trust, or macOS extension approval is unavailable.

## Upgrade and setup

The optional capture runtime is currently supported and verified on Apple silicon Macs. From the reviewed 0.3.0 source checkout:

```sh
native/build.sh
node bin/simportal.js network setup
```

Use the checkout-local `node bin/simportal.js` command during the upgrade. A globally linked `simportal` command can still point to an older checkout.

`network setup` explicitly installs a private Python 3.12 runtime whose complete dependency graph is version-locked and hash-checked. It creates a private interception CA, but does not add it to the macOS trust store or change the host proxy. If macOS asks, approve **Mitmproxy Redirector** under **Login Items & Extensions**.

Update the running service separately. For a login service, reinstall its launchd definition from this checkout. For a manually started server, stop the current process before starting this source:

```sh
# Login service
node bin/simportal.js service install

# Or, manually managed server
node bin/simportal.js stop
node bin/simportal.js start
```

`start` returns the already-running server when one exists, so it does not update an older process by itself. After approval or a setup repair, restart through the applicable path above. The authenticated `POST /api/devices/<exact-udid>/network/retry` endpoint can recheck one booted simulator without downloading dependencies.

Capture is enabled by default after setup. To disable it, set `"networkCapture":{"enabled":false}` in `~/.simportal/config.json` and restart SimPortal. See [Simulator network capture](network.md) for API cursors, memory bounds, custom development CAs, certificate pinning, and protocol limits.

## Operator checks

1. `node bin/simportal.js network status --json` should report `capturing` after at least one simulator is booted and enrolled.
2. Launch the target app through SimPortal when possible. Its launch response includes the observed `networkCapture` state.
3. Read events only by exact UDID with the authenticated `GET /api/devices/<exact-udid>/network` endpoint.
4. Treat retained bodies as sensitive operator data even though common credential fields are redacted.
