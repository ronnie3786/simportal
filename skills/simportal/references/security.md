<!-- Bundled from SECURITY.md; regenerate with npm run skill:sync in SimPortal. -->

# Security

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on this repository's Security tab, not in a public issue.

In scope: anything that lets someone reach or control simulators without the token or an allowed tailnet identity, cross-site attacks on the web UI, and ways to read files or run commands on the host.

The threat model is in the README's Security section. SimPortal trusts processes running as the same macOS user, because they can already drive the simulators directly.
