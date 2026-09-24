# Contributing

Thanks for helping. A few things keep this project easy to work on:

- **No runtime dependencies.** The server uses only Node's standard library, and the UI has no build step. Discuss a new dependency in an issue first.
- **Read [AGENTS.md](AGENTS.md)** before touching `native/simbridge.m`. In particular, never register CoreSimulator callbacks from the helper.
- **Test against a simulator you booted for the purpose**, not one you rely on. `simportal selftest` does exactly that.
- **Run the checks** before opening a pull request:

  ```bash
  native/build.sh
  npm test
  node bin/simportal.js doctor
  node bin/simportal.js selftest
  ```

- **New Xcode versions:** if `doctor` reports a changed API shape, open an issue with its output and your Xcode version (`xcodebuild -version`).
- **Keep private data out.** Don't commit screenshots, logs or test fixtures that show your own simulators, apps, hostnames or paths.
