# Simulator network capture proof of concept

This is an isolated experiment for a future SimPortal/First Mate network pane.
It runs a host-side mitmproxy helper, installs its CA in explicitly selected
simulators, and starts capture before optionally launching an installed app.
There is no SDK, capture code, or proxy setting added to the target app.
The existing SimPortal server and First Mate UI are unchanged.

See [measured results and remaining checks](RESULTS.md) before treating this
experiment as a supported capture feature.

## Try a development app on another Mac

Use the Xcode already managing that Mac's simulators. Close Proxyman's active
capture for this comparison so two interceptors do not compete.

1. In this checkout, install the isolated helper:

   ```sh
   bash experiments/network-capture/setup.sh
   ```

   This needs `uv` (install with `brew install uv` if missing) and downloads
   Python 3.12 plus mitmproxy 12.2.3. The helper and CA stay in the private
   `~/.simportal/network-poc` directory, outside the repository.

2. Boot the simulator you want to test, install the app normally, then find its
   exact identifier:

   ```sh
   xcrun simctl list devices booted
   ```

3. Start capture, replacing `SIMULATOR_UDID` with that identifier:

   ```sh
   bash experiments/network-capture/network-poc run --udid SIMULATOR_UDID --helpers
   ```

   On first use, macOS asks to approve **Mitmproxy Redirector** in **System
   Settings > General > Login Items & Extensions**. Enable its network
   extension and allow its proxy configuration when prompted. If setup times
   out while waiting, run the same command again after approval. Wait until
   the command prints `"status": "capturing"` before opening the app.
   The helper automatically installs its CA in this simulator only.

   To prove initial requests are captured, fully quit the app and add
   `--bundle com.example.yourapp`. The harness waits for capture readiness
   before launching it. It does not terminate an already-running app.

4. In a second Terminal in the same checkout, watch traffic:

   ```sh
   bash experiments/network-capture/network-poc view --follow
   ```

   Open a screen that fetches data. `request`, `response`, and `body` entries
   should show HTTPS requests, response status, timing, and bounded body
   previews. Use a feature that streams SSE: `sse` records should arrive
   while the response is still open. This is a diagnostic text view for the
   proof of concept; the slide-out UI comes after compatibility is confirmed.

5. Press Control-C in the **viewer** Terminal, keep using the app, then run:

   ```sh
   bash experiments/network-capture/network-poc view
   ```

   Requests made while the viewer was closed should still be present. Quit and
   relaunch the app normally: new requests should also appear without restarting
   capture. Shut down that simulator normally; the inspector should then report
   `simulators_shutdown` with its traffic removed. Press Control-C in the
   **capture** Terminal to stop the helper. Starting a new simulator boot needs
   a new `run` command in this experiment.

Please report: app/build and iOS version, whether ordinary HTTPS works, whether
SSE records arrive incrementally, any screens that stop loading, and whether
the same app works with Proxyman. A few sanitized status/error lines are enough.
Keep request bodies, credentials, and full captures private.

## TLS trust and pinning

CA installation enables normal HTTPS certificate trust. A real certificate or
public-key pin can still reject the substituted certificate. The experiment
reports TLS failures; it does not defeat pinning or disable upstream certificate
validation. Compare the exact same app build, simulator, and screen with
Proxyman. If Proxyman works but this helper fails, report that result before
changing the app or its pinning settings.

The CA remains in the selected simulator after capture stops, so subsequent
runs can use it. Its private key stays in the state directory. There is no host
trust-store change. Remove the certificate in the simulator when abandoning
the experiment; do not reset the entire simulator keychain, which would also
remove unrelated credentials and trusted certificates.

## Scope and limitations

- Interception matches selected simulator bundle paths before the app starts.
  `--helpers` also sees WebKit/background networking helpers, but forwards
  connections untouched unless their OS process ancestry proves membership
  in a selected, still-running simulator boot. This adapter uses an internal
  mitmproxy transport hook, so the tested mitmproxy version is pinned.
- Attribution is exact to the simulator process, PID/start time, and simulator
  boot. A shared helper is labeled as that helper. Its initiating app is not
  guessed. Background/shared-service coverage needs explicit validation.
- Bodies stream immediately. Observation uses a 64 KiB body preview, per-feed
  decompression limits, an active-body cap, a bounded event queue, and an 8 MiB /
  4,096-record RAM ring. Limits and dropped/evicted records are explicit.
  Long safe SSE streams continue emitting events after preview truncation.
- Common credential headers, query parameters, and JSON keys are redacted.
  Free-form text can still contain private information. Captures are RAM-only;
  exported terminal output is under the operator's control.
- The inspector binds only `127.0.0.1`, requires a random bearer token kept in
  a mode-700 directory, and rejects browser origins. It exposes snapshot and
  SSE routes suitable for a later SimPortal adapter. It is not a new remote
  unauthenticated web service. First Mate authentication and remote transport
  will be verified during integration.
- Closing an inspector leaves capture running. Confirmed simulator shutdown
  purges only that simulator's events; inventory errors never count as shutdown.
  Stopping the capture process loses its RAM history. Helper failure is visible
  and does not automatically restart or claim continuing coverage.
- HTTP/3, WebSockets, background transfers, helper attribution, and coexistence
  with other network extensions require measured results, not inferred support.

## Reproduce the synthetic checks

Use a separate, explicitly created simulator. Never reset or shut down other
devices. Keep all generated output outside Git.

```sh
python -m unittest discover -s experiments/network-capture -p 'test_*.py' -v
python experiments/network-capture/fixture.py --state /tmp/network-fixture
bash experiments/network-capture/build-probe.sh /tmp/network-build /tmp/network-fixture
xcrun simctl install SIMULATOR_UDID /tmp/network-build/NetworkProbe.app
xcrun simctl keychain SIMULATOR_UDID add-root-cert /tmp/network-fixture/root.pem
```

Use the installed environment's Python for these commands. The fixture binds
loopback port 19443, serves JSON, ordinary and gzip SSE, and a large body.
Its ordinary simulator client uses URLSession and WKWebView. The `/pinned`
request checks the exact fixture leaf certificate: it should work directly and
fail under interception. The other requests should continue to succeed.

Launch the probe once without capture for a baseline. Then terminate only the
probe and use `run --udid SIMULATOR_UDID --helpers --bundle
org.example.simportal.NetworkProbe --upstream-ca /tmp/network-fixture/root.pem`.
The extra upstream CA trusts only the synthetic endpoint's CA; normal server
certificate checks stay enabled. Compare client `Documents/probe.jsonl` timing
with the inspector's live events. Repeat with two explicitly selected
simulators to test isolation and shutdown cleanup.

## Sources

- [mitmproxy local capture](https://docs.mitmproxy.org/stable/concepts/modes/#local-capture)
- [macOS local capture implementation](https://www.mitmproxy.org/posts/local-capture/macos/)
- [mitmproxy certificate trust and pinning](https://docs.mitmproxy.org/stable/concepts/certificates/)
- [Streaming API](https://docs.mitmproxy.org/stable/api/mitmproxy/http.html)
- [Event hooks](https://docs.mitmproxy.org/stable/api/events.html)

The process-metadata adapter approach was informed by inspection of
[Quern](https://github.com/quern-dev/quern) and
[mitmproxy-rs](https://github.com/mitmproxy/mitmproxy_rs). The POC implementation
is independent; the macOS struct layout comes from the public Darwin headers.
