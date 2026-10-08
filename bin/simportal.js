#!/usr/bin/env node
// simportal CLI: one command surface for people and coding agents.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT, HOME, LOG_PATH, HELPER_PATH, CONFIG_PATH, loadConfig, saveConfig } from '../lib/config.js';
import { api, dev, ensureServer, healthy, ApiError, PID_PATH, baseUrl } from '../lib/client.js';

const HELP = `SimPortal: your Mac's iOS simulators, in any browser on your tailnet, and in your agents' hands.

Pick a simulator (any of these works everywhere a <sim> is accepted):
  name or part of it      "17 pro", "checkout ipad", "Checkout QA — iPhone 17"
  alias                   checkout            (simportal alias checkout "17 pro")
  UDID or a 4+ char prefix 5F3A
  @focus (default)        the simulator last opened in the browser or chosen with \`use\`
  @booted                 the only booted simulator
  Ambiguous names fail with the candidate list (exit 2) instead of guessing.

Find and pick
  list [query] [--booted] [--json]      simulators, focused/booted first
  use <sim>                             focus a simulator for later commands (and the "watch" page)
  focus                                 show the focused simulator
  resolve <sim> [--json]                show what <sim> resolves to
  open [sim] [--browser] [--no-boot]    boot if needed, focus, print the viewer link
  url [sim]                             print the viewer link
  alias <name> <sim> | unalias <name>   name a simulator
  pin <sim> | unpin <sim>               keep a simulator at the top of the shelf
  create <name> [--type "iPhone 17 Pro"] [--runtime "iOS 26.2"] [--alias a] [--boot]

Drive (all accept -s/--sim <sim>; coordinates are iOS points unless --pixels/--normalized)
  screenshot [sim] [-o file.png] [--pixels] [--jpeg]   image pixels == tap points by default
  tap <x> <y> [--duration s]           swipe <x1> <y1> <x2> <y2> [--duration s]
  type <text…> [--submit]              key <Enter|Tab|Backspace|Escape|ArrowUp|a…> [--mod cmd,shift]
  button <home|lock|siri|side>         openurl <url>
  apps [--all]  launch <bundle-id>  terminate <bundle-id>  uninstall <bundle-id>
  install <path.app|.zip> [--launch]
  appearance <dark|light>              boot <sim> [--no-wait]   shutdown <sim>

Durable portals (compiled simulator apps on this host; configure lifecycle.artifactRoots)
  capabilities [--json]              includes approved artifact roots and disk admission
  storage [--json]                           Machine disk space, managed builds and 14-day cleanup candidates
  network status [--json]                    Capture readiness, coverage and bounded-retention limits
  network setup                              Install the pinned private runtime and CA, then guide macOS approval
  simulators [--stale] [--json]              Every simulator on this Mac with size, last use and 7-day staleness
  simulators delete <udid> --request-id <uuid> --last-used <reviewed lastUsedAt|none> --confirm [--json]
                                            Delete one shut-down simulator and its data; the Machines page does this too
  build delete <id> --request-id <uuid> --digest <digest|none> --confirm [--json]
                                            Delete managed copy only; never simulator data or intake output
  build register --build-id <uuid> --app <path.app> --name <name> --project <id> --feature <id> --session <id> --checkpoint <id> --request-id <uuid> [--label text] [--revision rev] [--working-tree clean|dirty|unknown] [--configuration name] [--target name] [--json]
  build list [--project id] [--feature id] [--session id] [--checkpoint id] [--after id] [--limit n] [--json]
  build status <build-id> [--json]
  portal start (--app <path.app> | --build-id <uuid>) --name <name> --type <exact-id> --runtime <exact-id> --request-id <uuid> [--reference ref] [--revision rev] [--json]
  portal list [--build-id uuid] [--reference ref] [--after id] [--limit n] [--json]
  portal status <portal-id> [--json]
  portal stop <portal-id> --request-id <uuid> [--mode stream|shutdown] [--json]
  operation status <operation-id> [--json]
  operation watch <operation-id> [--after sequence] [--timeout seconds] [--jsonl]
  operation cancel <operation-id> --request-id <uuid> [--json]
  Reuse the same request ID and payload after a lost response. Watching never owns/cancels work.

Run it
  start | stop | status                background server (auto-started by any command)
  serve [--port n]                     run the server in the foreground
  tailscale enable|disable|status [--https-port n]   tailnet-only HTTPS via \`tailscale serve\`
  service install|uninstall            start at login with launchd
  token                                print the access token (for other devices/agents)
  doctor                               check Xcode, the private APIs, simulators and Tailscale
  selftest [--keep] [--type t] [--runtime r]   end-to-end check on a throwaway simulator (use after Xcode updates)
  mcp                                  MCP server over stdio for coding agents

Add --json to any command for machine-readable output.`;

// --- args ------------------------------------------------------------------

const BOOL_FLAGS = new Set(['confirm', 'keep', 'json', 'jsonl', 'booted', 'all', 'browser', 'no-boot', 'no-wait', 'pixels', 'normalized', 'jpeg', 'submit', 'launch', 'first', 'boot', 'quiet', 'stale', 'help', 'h']);
function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    const m = a.match(/^--?([\w-]+)(?:=(.*))?$/);
    if (m && isNaN(Number(a))) {
      const key = { s: 'sim', o: 'output' }[m[1]] || m[1];
      if (m[2] !== undefined) flags[key] = m[2];
      else if (BOOL_FLAGS.has(key)) flags[key] = true;
      else flags[key] = argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos.shift();
const JSON_OUT = !!flags.json;

function out(human, data) {
  if (JSON_OUT) process.stdout.write(JSON.stringify(data ?? human, null, 2) + '\n');
  else if (human !== undefined && human !== null) process.stdout.write(String(human).replace(/\n?$/, '\n'));
}

function fail(message, code = 1, data) {
  if (JSON_OUT) process.stdout.write(JSON.stringify({ error: message, ...(data || {}) }, null, 2) + '\n');
  else process.stderr.write(`simportal: ${message}\n`);
  process.exit(code);
}

const pad = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s).padEnd(n));
const dot = (d) => (d.booted ? '●' : d.state === 'Booting' ? '◐' : '○');

function line(d) {
  const tags = [d.focused && 'focus', d.pinned && 'pinned', ...(d.aliases || []).map((a) => `@${a}`)].filter(Boolean).join(' ');
  return `${d.focused ? '▶' : ' '} ${dot(d)} ${pad(d.name, 34)} ${pad(d.deviceType.name, 22)} ${pad(d.runtime.name, 13)} ${d.udid.slice(0, 8)}  ${tags}`;
}

function describe(d) {
  const link = d.links?.tailnet || d.links?.local;
  return `${d.name} (${d.deviceType.name}, ${d.runtime.name}, ${d.state})\n  udid ${d.udid}\n  link ${link}`;
}

function candidatesText(err) {
  const c = err.body?.candidates || [];
  if (!c.length) return '';
  const rows = c.map((x) => `  ${x.state === 'Booted' ? '●' : '○'} ${pad(x.name, 34)} ${pad(x.type, 22)} ${pad(x.os, 13)} ${x.udid.slice(0, 8)}${x.aliases?.length ? '  @' + x.aliases.join(' @') : ''}`);
  return `\nCandidates:\n${rows.join('\n')}`;
}

const simArg = () => flags.sim ?? '@focus';
const unit = () => (flags.pixels ? 'pixels' : flags.normalized ? 'normalized' : 'points');
const num = (v, name) => {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n)) fail(`${name} must be a number`);
  return n;
};

// --- commands --------------------------------------------------------------

const commands = {
  async network() {
    const action = pos[0] || 'status';
    if (pos.length > 1 || !['setup', 'status'].includes(action)) fail('usage: simportal network setup | status [--json]');
    if (action === 'status') {
      const r = await api('GET', '/api/network/status');
      return out(JSON.stringify(r, null, 2), r);
    }
    const { installNetworkRuntime } = await import('../lib/network-setup.js');
    const result = installNetworkRuntime();
    const message = result.changed
      ? 'Network capture runtime installed. Start or restart SimPortal. If macOS opens Login Items & Extensions, approve Mitmproxy Redirector, then run `simportal network status`.'
      : 'Network capture runtime is already installed. If status says approval_required, approve Mitmproxy Redirector in macOS Login Items & Extensions and restart SimPortal.';
    out(message, { ...result, next: 'simportal start', approval: 'Approve Mitmproxy Redirector in macOS Login Items & Extensions if prompted.' });
  },

  async storage() {
    const r = await api('GET', '/api/storage');
    out(JSON.stringify(r, null, 2), r);
  },

  async capabilities() {
    const r = await api('GET', '/api/capabilities');
    out(JSON.stringify(r, null, 2), r);
  },

  async simulators() {
    const [action, udid] = pos;
    if (action === 'delete') {
      if (!udid || pos.length !== 2 || !flags['request-id'] || !flags['last-used'] || !(flags.confirm === true || flags.confirm === 'true')) fail('usage: simportal simulators delete <udid> --request-id <uuid> --last-used <reviewed lastUsedAt|none> --confirm');
      const r = await api('POST', `/api/simulators/${encodeURIComponent(udid)}/delete`, { requestId: flags['request-id'], expectedLastUsedAt: flags['last-used'] === 'none' ? null : flags['last-used'], confirm: true });
      return out(`Deletion accepted: operation ${r.operationId}. Follow it with: simportal operation watch ${r.operationId}`, r);
    }
    if (action) fail('usage: simportal simulators [--stale] [--json] | simulators delete <udid> ... (see --help)');
    const r = await api('GET', '/api/simulators');
    const rows = flags.stale ? r.simulators.filter((s) => s.stale) : r.simulators;
    if (JSON_OUT) return out(null, { ...r, simulators: rows });
    const gb = (n) => (Number.isFinite(n) ? `${(n / 1e9).toFixed(n < 1e10 ? 2 : 1)} GB` : '?');
    const lines = rows.map((s) => `${s.stale ? '!' : ' '} ${dot({ booted: s.state === 'Booted', state: s.state })} ${pad(s.name, 34)} ${pad(s.runtime.name, 13)} ${pad(gb(s.dataBytes), 9)} ${pad(s.idleDays === null ? 'unused' : `${s.idleDays}d idle`, 10)} ${s.udid}${s.blockers.length ? `  (${s.blockers[0]})` : ''}`);
    out([`${r.totals.count} simulators, ${gb(r.totals.bytes)}; ${r.totals.staleCount} stale (${r.staleDays}+ days), ${gb(r.totals.staleBytes)}`, ...lines].join('\n'));
  },

  async build() {
    const [action, id] = pos;
    let r;
    if (action === 'register') {
      for (const f of ['build-id', 'app', 'name', 'project', 'feature', 'session', 'checkpoint', 'request-id']) if (!flags[f]) fail(`build register requires --${f}`);
      r = await api('POST', '/api/builds', { requestId: flags['request-id'], buildId: flags['build-id'], name: flags.name, appPath: path.resolve(flags.app), scope: { projectId: flags.project, featureId: flags.feature, sessionId: flags.session, checkpointId: flags.checkpoint, checkpointLabel: flags.label }, source: { revision: flags.revision, workingTree: flags['working-tree'], configuration: flags.configuration, target: flags.target } });
    } else if (action === 'list') {
      const q = new URLSearchParams();
      for (const [flag, field] of Object.entries({ project: 'projectId', feature: 'featureId', session: 'sessionId', checkpoint: 'checkpointId', after: 'after', limit: 'limit' })) if (flags[flag]) q.set(field, flags[flag]);
      r = await api('GET', `/api/builds?${q}`);
    } else if (action === 'status' && id) r = await api('GET', `/api/builds/${encodeURIComponent(id)}`);
    else if (action === 'delete' && id && pos.length === 2 && flags['request-id'] && (flags.confirm === true || flags.confirm === 'true') && flags.digest) {
      r = await api('POST', `/api/builds/${encodeURIComponent(id)}/delete`, { requestId: flags['request-id'], expectedDigest: flags.digest === 'none' ? null : flags.digest, confirm: true });
    } else fail('usage: simportal build register|list|status|delete (delete requires --request-id, --digest <digest|none>, --confirm; see --help)');
    out(JSON.stringify(r, null, 2), r);
  },

  async portal() {
    const [action, id] = pos;
    let r;
    if (action === 'start') {
      for (const f of ['name', 'type', 'runtime', 'request-id']) if (!flags[f]) fail(`portal start requires --${f}`);
      if (!!flags.app === !!flags['build-id']) fail('portal start requires exactly one of --app or --build-id');
      if (flags['build-id'] && (flags.reference || flags.revision)) fail('Registered build provenance cannot be replaced; omit --reference/--revision');
      r = await api('POST', '/api/portals', { requestId: flags['request-id'], name: flags.name, deviceType: flags.type, runtime: flags.runtime, ...(flags['build-id'] ? { buildId: flags['build-id'] } : { appPath: path.resolve(flags.app), source: { reference: flags.reference, revision: flags.revision } }) });
    } else if (action === 'list') {
      const query = new URLSearchParams();
      for (const f of ['reference', 'after', 'limit']) if (flags[f]) query.set(f, flags[f]);
      if (flags['build-id']) query.set('buildId', flags['build-id']);
      r = await api('GET', `/api/portals?${query}`);
    } else if (action === 'status' && id) r = await api('GET', `/api/portals/${encodeURIComponent(id)}`);
    else if (action === 'stop' && id && flags['request-id']) r = await api('POST', `/api/portals/${encodeURIComponent(id)}/stop`, { requestId: flags['request-id'], mode: flags.mode || 'stream' });
    else fail('usage: simportal portal start|list|status|stop (see --help)');
    out(JSON.stringify(r, null, 2), r);
  },

  async operation() {
    const [action, id] = pos;
    if (!id) fail('operation requires an exact operation ID');
    const route = `/api/operations/${encodeURIComponent(id)}`;
    if (action === 'watch') {
      const { watchOperation } = await import('../lib/operation-client.js');
      const result = await watchOperation(id, { after: Number(flags.after || 0), timeoutMs: Number(flags.timeout || 300) * 1000, onEvent: (event) => {
        process.stdout.write(flags.jsonl || JSON_OUT ? JSON.stringify(event) + '\n' : `${event.sequence} ${event.data.status} ${event.data.step || ''}: ${event.data.detail || 'snapshot reset'}\n`);
      } });
      if (flags.jsonl || JSON_OUT) process.stdout.write(JSON.stringify(result) + '\n');
      else if (result.timedOut) out(`Watch timed out at event ${result.lastEventId}; the server operation was NOT cancelled.`);
      process.exitCode = result.timedOut ? 3 : ['failed', 'interrupted', 'outcome_unknown'].includes(result.status) ? 1 : 0;
      return;
    }
    let r;
    if (action === 'status') r = await api('GET', route);
    else if (action === 'cancel' && flags['request-id']) r = await api('POST', `${route}/cancel`, { requestId: flags['request-id'] });
    else fail('usage: simportal operation status|watch|cancel <id> (cancel requires --request-id)');
    out(JSON.stringify(r, null, 2), r);
  },

  async list() {
    const q = new URLSearchParams();
    if (pos[0]) q.set('q', pos.join(' '));
    if (flags.booted) q.set('booted', '1');
    const { devices } = await api('GET', `/api/devices?${q}`);
    const shown = flags.all || flags.booted || pos[0] ? devices : devices.filter((d) => d.family === 'iphone' || d.family === 'ipad' || d.booted);
    if (JSON_OUT) return out(null, shown);
    if (!shown.length) return out('No simulators match.');
    const hidden = devices.length - shown.length;
    out(shown.map(line).join('\n') + (hidden ? `\n  (+${hidden} watch/TV/Vision simulators; --all to show)` : ''));
  },

  async resolve() {
    const { device } = await api('GET', `/api/resolve?q=${encodeURIComponent(pos.join(' '))}${flags.first ? '&first=1' : ''}`);
    out(describe(device), device);
  },

  async use() {
    if (!pos.length && !flags.sim) fail('usage: simportal use <sim>');
    const { device } = await api('PUT', '/api/focus', { device: pos.join(' ') || flags.sim, first: !!flags.first, source: 'cli' });
    out(`Focused ${describe(device)}`, device);
  },

  async focus() {
    const { device } = await api('GET', '/api/focus');
    if (!device) return out('No simulator is focused. Pick one with `simportal use <sim>`.', { device: null });
    out(describe(device), device);
  },

  async open() {
    const ref = pos.join(' ') || simArg();
    let device;
    try {
      ({ device } = await api('GET', `${dev(ref)}`));
    } catch (err) {
      // Nothing named or focused yet: open the shelf so the person can pick.
      if (pos.length || flags.sim || !(err instanceof ApiError)) throw err;
      const config = loadConfig();
      const shelf = `${baseUrl(config)}/`;
      if (flags.browser) spawnSync('open', [`${shelf}?token=${encodeURIComponent(config.token)}`]);
      return out(shelf, { url: shelf });
    }
    if (!device.booted && !flags['no-boot']) {
      if (!JSON_OUT) process.stderr.write(`Booting ${device.name}…\n`);
      ({ device } = await api('POST', `${dev(device.udid)}/boot`, { wait: true }));
    } else {
      await api('PUT', '/api/focus', { device: device.udid, source: 'cli' });
    }
    const link = device.links.tailnet || device.links.local;
    if (flags.browser) {
      const config = loadConfig();
      spawnSync('open', [`${device.links.local}?token=${encodeURIComponent(config.token)}`]);
    }
    out(link, { device, url: link, links: device.links });
  },

  async url() {
    const { device } = await api('GET', dev(pos.join(' ') || simArg()));
    const link = device.links.tailnet || device.links.local;
    out(link, { url: link, links: device.links });
  },

  async alias() {
    if (pos.length < 2) fail('usage: simportal alias <name> <sim>');
    const [alias, ...rest] = pos;
    const r = await api('POST', '/api/aliases', { alias, device: rest.join(' ') });
    out(`@${alias} → ${r.device.name} (${r.device.udid.slice(0, 8)})`, r);
  },

  async unalias() {
    const r = await api('DELETE', `/api/aliases/${encodeURIComponent(pos[0] || '')}`).catch((e) => (e.status === 404 ? { removed: false } : Promise.reject(e)));
    out(r.removed ? `Removed @${pos[0]}` : `No alias @${pos[0]}`, r);
  },

  async pin() {
    const { device } = await api('PUT', `${dev(pos.join(' ') || simArg())}/pin`, { pinned: true });
    out(`Pinned ${device.name}`, device);
  },

  async unpin() {
    const { device } = await api('PUT', `${dev(pos.join(' ') || simArg())}/pin`, { pinned: false });
    out(`Unpinned ${device.name}`, device);
  },

  async create() {
    if (!pos.length) fail('usage: simportal create <name> [--type "iPhone 17 Pro"] [--runtime "iOS 26.2"] [--alias a] [--boot]');
    const { device } = await api('POST', '/api/devices', { name: pos.join(' '), deviceType: flags.type, runtime: flags.runtime, alias: flags.alias, boot: !!flags.boot });
    out(`Created ${describe(device)}`, device);
  },

  async boot() {
    const ref = pos.join(' ') || simArg();
    const { device } = await api('POST', `${dev(ref)}/boot`, { wait: !flags['no-wait'] });
    out(`${flags['no-wait'] ? 'Booting' : 'Booted'} ${describe(device)}`, device);
  },

  async shutdown() {
    const ref = pos.join(' ') || simArg();
    const { device } = await api('GET', dev(ref));
    await api('POST', `${dev(device.udid)}/shutdown`, {});
    out(`Shut down ${device.name}`, { ok: true, udid: device.udid });
  },

  async screenshot() {
    const ref = pos.join(' ') || simArg();
    const { device } = await api('GET', dev(ref));
    const format = flags.jpeg ? 'jpeg' : 'png';
    const res = await api('GET', `${dev(device.udid)}/screenshot?format=${format}&scale=${flags.pixels ? 'pixels' : 'points'}`, undefined, { raw: true });
    const file = path.resolve(flags.output || `${device.slug}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${format === 'png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const w = res.headers.get('x-image-width');
    const h = res.headers.get('x-image-height');
    const space = res.headers.get('x-coordinate-space');
    out(`${file}\n${w}x${h} ${space}${space === 'points' ? ' (tap coordinates map 1:1 to this image)' : ''}`, { file, width: +w, height: +h, coordinateSpace: space, device: device.udid });
  },

  async tap() {
    const x = num(pos[0], 'x');
    const y = num(pos[1], 'y');
    await api('POST', `${dev(simArg())}/tap`, { x, y, unit: unit(), duration: flags.duration ? Number(flags.duration) : undefined });
    out(`Tapped ${x},${y}`, { ok: true });
  },

  async swipe() {
    const [x1, y1, x2, y2] = [0, 1, 2, 3].map((i) => num(pos[i], ['x1', 'y1', 'x2', 'y2'][i]));
    await api('POST', `${dev(simArg())}/swipe`, { x1, y1, x2, y2, unit: unit(), duration: flags.duration ? Number(flags.duration) : undefined });
    out(`Swiped ${x1},${y1} → ${x2},${y2}`, { ok: true });
  },

  async type() {
    const text = pos.join(' ');
    await api('POST', `${dev(simArg())}/type`, { text, submit: !!flags.submit });
    out(`Typed ${JSON.stringify(text)}${flags.submit ? ' + Enter' : ''}`, { ok: true });
  },

  async key() {
    if (!pos[0]) fail('usage: simportal key <name> [--mod cmd,shift]');
    await api('POST', `${dev(simArg())}/key`, { key: pos[0], modifiers: flags.mod || flags.modifiers || [] });
    out(`Pressed ${flags.mod ? flags.mod + '+' : ''}${pos[0]}`, { ok: true });
  },

  async button() {
    const button = pos[0] || 'home';
    await api('POST', `${dev(simArg())}/button`, { button });
    out(`Pressed ${button}`, { ok: true });
  },

  async openurl() {
    if (!pos[0]) fail('usage: simportal openurl <url>');
    await api('POST', `${dev(simArg())}/openurl`, { url: pos[0] });
    out(`Opened ${pos[0]}`, { ok: true });
  },

  async apps() {
    const ref = pos.join(' ') || simArg();
    const { apps } = await api('GET', `${dev(ref)}/apps${flags.all ? '?all=1' : ''}`);
    out(apps.map((a) => `${pad(a.name, 30)} ${pad(a.bundleId, 44)} ${a.version}${a.build ? ` (${a.build})` : ''}`).join('\n') || 'No user apps installed.', apps);
  },

  async launch() {
    if (!pos[0]) fail('usage: simportal launch <bundle-id>');
    const r = await api('POST', `${dev(simArg())}/launch`, { bundleId: pos[0], relaunch: true });
    out(`Launched ${pos[0]}${r.pid ? ` (pid ${r.pid})` : ''}`, r);
  },

  async terminate() {
    await api('POST', `${dev(simArg())}/terminate`, { bundleId: pos[0] });
    out(`Terminated ${pos[0]}`, { ok: true });
  },

  async install() {
    if (!pos[0]) fail('usage: simportal install <path.app|build.zip> [--launch]');
    const file = path.resolve(pos[0]);
    if (!fs.existsSync(file)) fail(`No such file: ${file}`);
    const r = await api('POST', `${dev(simArg())}/install${flags.launch ? '?launch=1' : ''}`, { path: file });
    out(`Installed ${r.app.name || r.app.bundleId} (${r.app.bundleId})${flags.launch ? ' and launched it' : ''}`, r);
  },

  async uninstall() {
    if (!pos[0]) fail('usage: simportal uninstall <bundle-id>');
    await api('POST', `${dev(simArg())}/uninstall`, { bundleId: pos[0] });
    out(`Uninstalled ${pos[0]}`, { ok: true });
  },

  async appearance() {
    if (!['dark', 'light'].includes(pos[0])) fail('usage: simportal appearance <dark|light>');
    await api('POST', `${dev(simArg())}/appearance`, { mode: pos[0] });
    out(`Appearance: ${pos[0]}`, { ok: true });
  },

  async token() {
    const config = loadConfig();
    out(config.token, { token: config.token });
  },

  async serve() {
    const { startServer } = await import('../lib/server.js');
    const quiet = !!flags.quiet;
    const s = await startServer({ port: flags.port ? Number(flags.port) : undefined, log: (m) => console.log(m) });
    fs.writeFileSync(PID_PATH, String(process.pid));
    process.on('exit', () => {
      try {
        if (fs.readFileSync(PID_PATH, 'utf8') === String(process.pid)) fs.unlinkSync(PID_PATH);
      } catch {}
    });
    const banner = [
      `SimPortal ${s.port === s.config.port ? '' : `(port ${s.port}) `}is running`,
      `  local   ${s.localBase()}/?token=${s.config.token}`,
      `  tailnet ${s.tailnetBase() || 'not enabled (simportal tailscale enable)'}`,
    ].join('\n');
    console.log(quiet ? `${new Date().toISOString()} listening on ${s.localBase()}` : banner);
  },

  async start() {
    await ensureServer();
    return commands.status();
  },

  async stop() {
    let pid = null;
    try {
      pid = Number(fs.readFileSync(PID_PATH, 'utf8'));
    } catch {}
    if (!pid) return out('The server is not running (no pid file).', { stopped: false });
    try {
      process.kill(pid, 'SIGTERM');
      out(`Stopped the server (pid ${pid}).`, { stopped: true, pid });
    } catch {
      out('The server was not running.', { stopped: false });
    }
  },

  async status() {
    const config = loadConfig();
    if (!(await healthy(config))) return out('Server: not running (any command starts it).', { running: false });
    const session = await (await fetch(`${baseUrl(config)}/api/session`)).json();
    const { devices } = await api('GET', '/api/devices?booted=1');
    const focus = devices.find((d) => d.focused);
    out(
      [
        `Server:  running at ${session.localUrl}`,
        `Tailnet: ${session.tailnetUrl || 'off (simportal tailscale enable)'}`,
        `Focus:   ${focus ? `${focus.name} (${focus.udid.slice(0, 8)})` : 'none'}`,
        `Booted:  ${devices.map((d) => d.name).join(', ') || 'none'}`,
      ].join('\n'),
      { running: true, ...session, booted: devices.map((d) => ({ udid: d.udid, name: d.name, viewers: d.viewers })) },
    );
  },

  async tailscale() {
    const ts = await import('../lib/tailscale.js');
    const config = loadConfig();
    const sub = pos[0] || 'status';
    if (flags['https-port']) {
      config.tailscale.httpsPort = Number(flags['https-port']);
      saveConfig(config);
    }
    const id = await ts.identity();
    if (!id?.online) fail('Tailscale is not running on this Mac.');
    if (sub === 'enable') {
      await ts.enableServe(config.tailscale.httpsPort, config.port);
    } else if (sub === 'disable') {
      await ts.disableServe(config.tailscale.httpsPort, config.port);
    }
    const st = await ts.serveState(config.tailscale.httpsPort, config.port);
    const url = `https://${id.dnsName}:${config.tailscale.httpsPort}`;
    if (st.configured && (await healthy(config))) {
      // Let a running server notice the change without a restart.
      await api('GET', '/api/session').catch(() => {});
    }
    out(
      st.configured && !st.persistent
        ? `Tailnet access is TEMPORARY (a foreground \`tailscale serve\` session). Make it permanent with: simportal tailscale enable`
        : st.configured
        ? `Tailnet access is ON: ${url}\n  Only devices on your tailnet can reach it. Signed-in owner: ${id.ownerLogin} (no token needed).\n  Other people or agents: use the token from \`simportal token\`.`
        : `Tailnet access is OFF.${st.portInUse ? ` (HTTPS port ${config.tailscale.httpsPort} is used by ${st.proxy})` : ''} Turn it on with: simportal tailscale enable`,
      { enabled: !!(st.configured && st.persistent), temporary: !!(st.configured && !st.persistent), url: st.configured ? url : null, httpsPort: config.tailscale.httpsPort, owner: id.ownerLogin },
    );
  },

  async service() {
    const sub = pos[0] || 'status';
    const label = 'dev.simportal.server';
    const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
    if (sub === 'install') {
      // Prefer Homebrew's stable symlink over the versioned Cellar path, so upgrading Node
      // doesn't leave the service pointing at a deleted binary.
      const sameBinary = (p) => { try { return fs.realpathSync(p) === fs.realpathSync(process.execPath); } catch { return false; } };
      const node = ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find(sameBinary) || process.execPath;
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${path.join(ROOT, 'bin', 'simportal.js')}</string><string>serve</string><string>--quiet</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${LOG_PATH}</string>
  <key>StandardErrorPath</key><string>${LOG_PATH}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string></dict>
</dict></plist>
`;
      await commands.stop().catch(() => {});
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(plist, xml);
      spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`]);
      const r = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], { encoding: 'utf8' });
      if (r.status !== 0) fail(`launchctl bootstrap failed: ${r.stderr.trim()}`);
      out(`Installed ${plist}\nThe server now starts at login and restarts if it exits.`, { installed: true, plist });
    } else if (sub === 'uninstall') {
      spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`]);
      fs.rmSync(plist, { force: true });
      out('Removed the launchd service.', { installed: false });
    } else {
      const loaded = spawnSync('launchctl', ['print', `gui/${process.getuid()}/${label}`]).status === 0;
      out(`launchd service: ${loaded ? 'installed and loaded' : fs.existsSync(plist) ? 'installed, not loaded' : 'not installed'}`, { installed: fs.existsSync(plist), loaded });
    }
  },

  async doctor() {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });
    try {
      add('Xcode', true, execFileSync('xcodebuild', ['-version'], { encoding: 'utf8' }).split('\n')[0]);
    } catch {
      add('Xcode', false, 'xcodebuild not found');
    }
    const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
    add('Node', nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13), `${process.version} (requires 22.13+)`);
    if (!fs.existsSync(HELPER_PATH)) add('Helper', false, `not built; run ${path.join(ROOT, 'native/build.sh')}`);
    else {
      const r = helperDoctor();
      if (!r) add('Helper', false, 'could not run the helper');
      else {
        add('Helper', r.frameworks === 'ok', `Xcode ${r.xcode}, CoreSimulator ${r.coreSimulator}; verified against ${r.verifiedAgainst}`);
        for (const c of r.checks.filter((c) => c.name.startsWith('api'))) add(`  ${c.name.replace(/^api /, '')}`, c.ok, c.detail);
      }
    }
    try {
      const list = JSON.parse(execFileSync('xcrun', ['simctl', 'list', '-j', 'devices', 'booted'], { encoding: 'utf8' }));
      const booted = Object.values(list.devices).flat();
      add('Booted simulators', true, booted.length ? '' : 'none booted');
      for (const d of booted) {
        try {
          const st = JSON.parse(execFileSync(HELPER_PATH, ['status', d.udid], { encoding: 'utf8' }));
          add(`  ${d.name}`, !!(st.framebuffer && st.hidPort), `${st.framebuffer ? `${st.framebuffer.width}x${st.framebuffer.height}` : 'no framebuffer'}, input ${st.hidPort ? 'ready' : 'NOT connected: reboot this simulator'}`);
        } catch (e) {
          add(`  ${d.name}`, false, e.message.split('\n')[0]);
        }
      }
    } catch (e) {
      add('simctl', false, e.message);
    }
    const ts = await import('../lib/tailscale.js');
    const id = await ts.identity();
    const config = loadConfig();
    if (!id?.online) add('Tailscale', false, 'not running (remote access unavailable)');
    else {
      const st = await ts.serveState(config.tailscale.httpsPort, config.port);
      add('Tailscale', true, `${id.dnsName} (owner ${id.ownerLogin})`);
      add('Tailnet HTTPS', st.configured, st.configured ? `https://${id.dnsName}:${config.tailscale.httpsPort}` : `off; run \`simportal tailscale enable\`${st.portInUse ? ` (port ${config.tailscale.httpsPort} busy)` : ''}`);
    }
    add('Server', await healthy(config), (await healthy(config)) ? baseUrl(config) : 'not running (starts on demand)');
    add('Config', true, CONFIG_PATH);
    const ok = checks.every((c) => c.ok || c.name === 'Server' || c.name === 'Tailnet HTTPS');
    out(checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name.padEnd(22)} ${c.detail || ''}`).join('\n'), { ok, checks });
    if (!ok) process.exitCode = 1;
  },

  async selftest() {
    // Proves video, touch, keyboard and buttons on a throwaway simulator, then deletes it.
    const results = [];
    const record = (name, ok, detail = '') => {
      results.push({ name, ok, detail });
      if (!JSON_OUT) process.stderr.write(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}\n`);
    };
    const doc = helperDoctor();
    record('private API shapes', !!doc?.ok, doc ? `Xcode ${doc.xcode}` : 'helper failed to run');
    if (doc && !doc.ok) for (const c of doc.checks.filter((c) => !c.ok)) record(`  ${c.name}`, false, c.detail);
    if (!doc || doc.frameworks !== 'ok') return finish();

    const crashDir = path.join(os.homedir(), 'Library/Logs/DiagnosticReports');
    const crashes = () => {
      try {
        return new Set(fs.readdirSync(crashDir).filter((f) => /^(SimRenderServer|backboardd|CoreSimulatorBridge|SpringBoard|simbridge)/.test(f)));
      } catch {
        return new Set();
      }
    };
    const before = crashes();
    const config = await ensureServer({ quiet: true });
    let device = null;
    let ws = null;
    try {
      if (!JSON_OUT) process.stderr.write('Creating and booting a throwaway simulator (the first boot can take a minute)…\n');
      ({ device } = await api('POST', '/api/devices', { name: 'SimPortal selftest', deviceType: flags.type, runtime: flags.runtime, boot: true }));
      record('create and boot', true, `${device.deviceType.name}, ${device.runtime.name}`);

      // Watch the stream like a browser would, counting H.264 frames.
      let frames = 0;
      let lastFrameAt = Date.now();
      let config264 = null;
      let ready = null;
      let inputError = null;
      ws = new WebSocket(`ws://127.0.0.1:${config.port}/ws/devices/${device.udid}`, { headers: { Authorization: `Bearer ${config.token}` } });
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', codec: 'h264', quality: 'high', observe: true, focus: false }));
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') {
          const m = JSON.parse(e.data);
          if (m.type === 'ready') ready = m;
          if (m.type === 'notice' && m.level === 'error') inputError = m.message;
          return;
        }
        const b = new Uint8Array(e.data);
        if (b[0] === 2) config264 = new TextDecoder().decode(b.subarray(3, 3 + ((b[1] << 8) | b[2])));
        if (b[0] === 3) (frames++, (lastFrameAt = Date.now()));
      };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const settle = async (maxMs) => {
        const start = Date.now();
        while (Date.now() - start < maxMs && Date.now() - lastFrameAt < 1500) await sleep(100);
      };
      const framesAfter = async (label, action) => {
        await settle(20_000);
        const start = frames;
        const t0 = Date.now();
        await action();
        while (frames === start && Date.now() - t0 < 4000) await sleep(20);
        record(label, frames > start, frames > start ? `screen changed ${Date.now() - t0} ms after the request` : 'no screen change');
      };
      // Cold DTUHID readiness can outlast guest launchd's respawn throttle.
      for (let i = 0; i < 450 && (!ready || !frames); i++) await sleep(100);
      record('video stream', !!ready && frames > 0 && !!config264, ready ? `${ready.width}x${ready.height}, ${config264}` : 'no stream');

      // An unsupported button has no device effect. It exercises the same native
      // failure path as a timed-out HID send, with no mutation request ID.
      ws.send(JSON.stringify({ type: 'button', button: 'selftest_invalid_button' }));
      for (let i = 0; i < 100 && !inputError; i++) await sleep(20);
      record('viewer input errors', inputError?.includes("unknown button 'selftest_invalid_button'") === true,
        inputError ? 'native input failure reaches the viewer' : 'native input failure was silent');

      const shot = await api('GET', `/api/devices/${device.udid}/screenshot?scale=points`, undefined, { raw: true });
      const w = Number(shot.headers.get('x-image-width'));
      const hgt = Number(shot.headers.get('x-image-height'));
      record('screenshot', w > 0 && Math.abs(w - (device.screen?.pointWidth || w)) <= 1, `${w}x${hgt} points`);

      const pw = device.screen?.pointWidth || 400;
      const ph = device.screen?.pointHeight || 870;
      await framesAfter('touch (swipe down opens Spotlight)', () => api('POST', `/api/devices/${device.udid}/swipe`, { x1: pw / 2, y1: ph * 0.35, x2: pw / 2, y2: ph * 0.7, duration: 0.35 }));
      await framesAfter('keyboard (typing into search)', () => api('POST', `/api/devices/${device.udid}/type`, { text: 'simportal' }));
      await framesAfter('hardware button (home)', () => api('POST', `/api/devices/${device.udid}/button`, { button: 'home' }));
    } catch (err) {
      record('selftest', false, err.message);
    } finally {
      ws?.close();
      if (device && !flags.keep) {
        await api('POST', `/api/devices/${device.udid}/shutdown`, {}).catch(() => {});
        // Only ever deletes the simulator this command just created.
        spawnSync('xcrun', ['simctl', 'delete', device.udid]);
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    const fresh = [...crashes()].filter((f) => !before.has(f));
    record('no simulator crashes', fresh.length === 0, fresh.join(', '));
    return finish();

    function finish() {
      const ok = results.every((r) => r.ok);
      out(ok ? 'Self-test passed.' : 'Self-test FAILED.', { ok, results, keptDevice: flags.keep ? device?.udid : undefined });
      if (!ok) process.exitCode = 1;
    }
  },

  async mcp() {
    const { runMcpServer } = await import('../lib/mcp.js');
    await runMcpServer();
  },

  async help() {
    out(HELP);
  },
};

function helperDoctor() {
  try {
    const r = spawnSync(HELPER_PATH, ['doctor'], { encoding: 'utf8' });
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

// --- main ------------------------------------------------------------------

if (!cmd || flags.help || flags.h || !commands[cmd]) {
  if (cmd && !commands[cmd] && !flags.help) {
    process.stderr.write(`simportal: unknown command "${cmd}"\n\n`);
    process.stdout.write(HELP + '\n');
    process.exit(64);
  }
  out(HELP);
} else {
  try {
    await commands[cmd]();
  } catch (err) {
    if (err instanceof ApiError) {
      const code = err.status === 409 ? 2 : err.status === 404 ? 3 : 1;
      if (JSON_OUT) fail(err.message, code, err.body);
      fail(err.message + candidatesText(err), code);
    }
    fail(err.message || String(err));
  }
}
