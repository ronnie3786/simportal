<!-- Bundled from docs/agent-skill.md; regenerate with npm run skill:sync in SimPortal. -->

# Portable SimPortal agent skill

`skills/simportal/` is a self-contained **Agent Skills-format** directory: YAML-frontmatter `SKILL.md`, progressive-disclosure references, an exact MCP input-schema catalog, a content manifest and the MIT license. It works outside this checkout. It contains documentation, not credentials, native binaries or an embedded service. It does not require a particular agent harness or project layout.

## Use it in another project

Copy the **whole directory**, not just `SKILL.md`, into a project-local skill discovery directory supported by your agent. Choose that directory using the agent's own configuration; not every agent automatically scans the same location. For example, Claude Code uses a project's `.claude/skills/`; agents configured to read `.agents/skills/` can use that location instead.

From a reviewed SimPortal checkout:

```sh
SIMPORTAL_REPO=/absolute/path/to/simportal
DEST=/absolute/path/to/project/.claude/skills  # select your agent's skill directory
# Stop rather than overwrite an existing customized installation.
if test -e "$DEST/simportal"; then
  printf '%s\n' 'An existing skill must be reviewed before replacement.' >&2
else
  mkdir -p "$DEST"
  cp -R "$SIMPORTAL_REPO/skills/simportal" "$DEST/simportal"
fi
```

No global installation, network download, server startup or simulator action happens merely by copying this skill. Do not run it as a way to bypass project trust or ASK/no-tool restrictions. For an agent without skill discovery, vendor the directory at a project-approved location and add this to its project instructions, replacing the path:

> For simulator builds, checkpoint previews, screenshots, UI control or SimPortal integration, read `path/to/simportal/SKILL.md` and the relevant bundled references. Preserve project build instructions, explicit resource identity and human approval requirements.

The agent still needs **one actual transport**: a configured local SimPortal CLI, its stdio MCP server, or an authenticated HTTP connection to the intended server. Copying a skill does not configure that connection or transfer build outputs between machines.

### MCP configuration

The existing MCP server is stdio and must execute on the simulator host. Generic MCP client configuration (adapt to your client's config format):

```json
{
  "mcpServers": {
    "simportal": {
      "command": "node",
      "args": ["/absolute/path/to/simportal/bin/simportal.js", "mcp"]
    }
  }
}
```

It reads that host's private SimPortal config; no token should be pasted into this example. MCP exposes `tools/list` and `tools/call`, not a remote HTTP MCP endpoint or downloadable skill resource. Use live `tools/list` for the installed tool catalog. The skill bundles a snapshot at `references/mcp-tools.json`, generated from implementation, for offline planning; deployed versions may differ.

## Contents and updates

| Bundle entry | Purpose |
|---|---|
| `SKILL.md` | Task routing, safe workflow, common CLI/MCP use and authority boundaries |
| `references/api.md` | HTTP auth, capabilities, endpoints, response models, SSE, errors |
| `references/integration.md` | App/Companion adapter design and acceptance tests |
| `references/builds.md`, `references/portals.md` | Checkpoints, lifecycle, provenance, recovery, limits and cleanup |
| `references/agents.md` | Device selection, CLI/MCP, screenshots/input and legacy HTTP routes |
| `references/viewer-protocol.md` | WebSocket handshake, binary framing, input and focus caveats |
| `references/setup.md`, `references/how-it-works.md`, `references/security.md` | Host setup, tested combinations, internals and security reporting |
| `references/agent-skill.md` | These installation/maintenance instructions |
| `references/mcp-tools.json` | Generated tool names/descriptions/input schemas; no executable handlers |
| `bundle-manifest.json`, `LICENSE` | Source-content hashes, bundle identity and license |

The bundle is checked into the repository so a project can vendor a reviewed snapshot directly. Record its manifest digest or reviewed source revision when updating. A digest detects changes; it is not a publisher signature, safety approval or proof that a deployed server runs that version. Review diffs and preserve project-specific overrides. Repository URLs/HEAD are not proof that uncommitted local changes have been published.

Maintainers edit canonical `docs/*.md`, `README.md`, and `skills/simportal/SKILL.md`, then run:

```sh
npm run skill:sync    # copies canonical references; rewrites links to stay in the bundle
npm run skill:check   # read-only drift, manifest and local-link checks
npm test             # includes portable-copy and packaging regression checks
```

To produce a local distributable archive from an already synchronized bundle:

```sh
node scripts/skill-bundle.js --archive /absolute/output/simportal-skill.tar.gz
```

The archive contains one `simportal/` directory. The command refuses an existing output and does not upload, publish or install anything. The output directory must already exist. It requires the system `tar` utility and no npm dependencies. Extract into a fresh staging directory, inspect it, then copy into the chosen project skill directory. Never extract over an existing customized skill without review. Regenerate a stale bundle before archiving; packaging checks do not silently update it.

This delivery documents SimPortal and packages an agent skill. It does not install it into another project, register a Companion integration, start background monitoring or change the host service.
