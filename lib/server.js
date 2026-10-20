// SimPortal server: REST API for people and agents, a WebSocket per viewer for live video and
// input, server-sent events for the shelf, and the static web UI. Binds to loopback only;
// `tailscale serve` is the (tailnet-only) way in from other devices.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, HOME, HELPER_PATH, LOG_PATH, loadConfig, loadState, updateState } from './config.js';
import * as defaultSim from './simctl.js';
import { PortalService, PortalError } from './portals.js';
import { createPortalAdapter } from './portal-runtime.js';
import { registerPortalRoutes } from './portal-http.js';
import { registerSimulatorRoutes } from './simulator-http.js';
import { createFleet } from './fleet.js';
import { resolveDevice, filterDevices, rank, aliasesFor, ResolveError } from './resolve.js';
import { SessionManager } from './bridge.js';
import { acceptWebSocket } from './ws.js';
import { usageForKeyName, usageForModifier } from './keys.js';
import * as tailscale from './tailscale.js';
import { NetworkCaptureService, parseNetworkQuery } from './network-capture.js';

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const WEB = path.join(ROOT, 'web');
const COOKIE = 'simportal_auth';
const QUALITY_SCALE = { high: 1, balanced: 0.75, low: 0.5 };

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export async function startServer({ port: portOverride, log = console.log, config: configOverride, simulator = defaultSim, portalAdapter, portalDir = path.join(HOME, 'portals'), tailnet = tailscale, fleet: fleetOverride, networkCapture: networkOverride, signals = true } = {}) {
  const sim = simulator;
  const config = configOverride || loadConfig();
  let port = portOverride ?? config.port;
  // Pin the running server, not whichever Xcode a later CLI happens to select.
  if (!portalAdapter && !process.env.DEVELOPER_DIR) process.env.DEVELOPER_DIR = (await sim.run('xcode-select', ['-p'])).toString().trim();
  const sessionCookie = crypto.createHmac('sha256', config.token).update('simportal-session-v1').digest('base64url');
  let tsInfo = await tailnet.identity();
  let serve = tsInfo ? await tailnet.serveState(config.tailscale.httpsPort, port) : { configured: false };
  let tsCheckedAt = Date.now();
  const refreshTailscale = async () => {
    tsCheckedAt = Date.now();
    tsInfo = await tailnet.identity();
    serve = tsInfo ? await tailnet.serveState(config.tailscale.httpsPort, port) : { configured: false };
  };
  const tailscaleTimer = setInterval(() => refreshTailscale().catch(() => {}), 60_000).unref();

  const logLine = (msg) => log(`${new Date().toISOString()} ${msg}`);
  const network = networkOverride || new NetworkCaptureService({
    sim,
    // Injected simulators are synthetic test adapters. They never authorize a real
    // local-capture extension or reads from the operator's private runtime.
    enabled: simulator === defaultSim && config.networkCapture?.enabled !== false,
    readyWaitMs: config.networkCapture?.readyWaitMs ?? 3000,
    upstreamCAFiles: config.networkCapture?.upstreamCAFiles || [],
    log: logLine,
  });
  const sessions = new SessionManager({
    helperPath: HELPER_PATH,
    idleMs: config.sessionIdleSeconds * 1000,
    log: logLine,
    onExit: (s, reason) => onSessionExit(s, reason),
  });
  const sseClients = new Set();
  const viewersByUdid = new Map(); // udid -> Set<viewer>
  const pendingViewers = new Set(); // viewers not attached to a running session yet
  const settings = config.lifecycle || {};
  const captureAwareSim = Object.create(sim, {
    launch: {
      value: async (...args) => {
        await network.beforeLaunch(args[0]);
        return sim.launch(...args);
      },
    },
  });
  const adapter = portalAdapter || createPortalAdapter({ sim: captureAwareSim, sessions, helperPath: HELPER_PATH, dir: portalDir, settings, releaseStream, forgetDevice, confirmShutdown: (udid) => network.confirmShutdown(udid) });
  const fleet = fleetOverride || createFleet({ config, tailnet, identity: () => tsInfo, file: path.join(HOME, 'fleet.json') });
  let portals;
  try { portals = new PortalService({ dir: portalDir, adapter, concurrency: settings.concurrency, maxQueued: settings.maxQueued, maxRecords: settings.maxRecords, maxBuilds: settings.maxBuilds, eventRetention: settings.eventRetention }); }
  catch (error) { clearInterval(tailscaleTimer); throw error; }

  // CoreSimulator keeps only the last boot time. Note every few minutes which devices are
  // running, so the Machines page doesn't call a device stale that ran for days and was
  // shut down recently. Only for the real host, never an injected test simulator.
  async function noteBooted() {
    try {
      const list = (await sim.inventory({ maxAgeMs: 60_000 })).devices;
      const known = new Set(list.map((d) => d.udid));
      const booted = list.filter((d) => d.booted).map((d) => d.udid);
      const gone = Object.keys(loadState().lastSeenBooted || {}).filter((u) => !known.has(u));
      if (!booted.length && !gone.length) return;
      const at = Date.now();
      updateState((s) => {
        s.lastSeenBooted = { ...(s.lastSeenBooted || {}) };
        for (const u of booted) s.lastSeenBooted[u] = at;
        for (const u of gone) delete s.lastSeenBooted[u];
      });
    } catch {}
  }
  const seenTimer = simulator === defaultSim ? setInterval(noteBooted, 5 * 60_000).unref() : null;
  if (seenTimer) noteBooted();

  /** After a confirmed deletion: drop aliases, pins, focus and recents that named the device. */
  function forgetDevice(udid) {
    const same = (u) => typeof u === 'string' && u.toUpperCase() === udid.toUpperCase();
    updateState((s) => {
      for (const [alias, target] of Object.entries(s.aliases)) if (same(target)) delete s.aliases[alias];
      s.pinned = (s.pinned || []).filter((u) => !same(u));
      for (const key of Object.keys(s.recent)) if (same(key)) delete s.recent[key];
      if (same(s.focus)) s.focus = null;
    });
    broadcastDevices();
  }

  async function releaseStream(udid) {
    for (const viewer of [...(viewersByUdid.get(udid) || []), ...pendingViewers]) {
      if (viewer.device?.udid !== udid) continue;
      detachViewer(viewer);
      viewer.ws.close(1000, 'portal stream released');
    }
    const session = sessions.peek(udid);
    if (!session) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { session.removeListener('exit', done); reject(new PortalError(422, 'stream_release_timeout', 'Helper exit was not confirmed.')); }, 5000);
      const done = () => { clearTimeout(timer); resolve(); };
      session.once('exit', done);
      session.close('portal stream released');
    });
  }

  // --- helpers -------------------------------------------------------------

  const tailnetBase = () => (tsInfo?.dnsName && serve.configured ? `https://${tsInfo.dnsName}:${config.tailscale.httpsPort}` : null);
  const localBase = () => `http://127.0.0.1:${port}`;
  const allowedLogins = () => {
    const list = config.tailscale.allowedLogins?.length ? config.tailscale.allowedLogins : [tsInfo?.ownerLogin].filter(Boolean);
    return list.map((l) => l.toLowerCase());
  };

  function links(device) {
    const p = `/d/${encodeURIComponent(device.slug)}`;
    return { tailnet: tailnetBase() ? tailnetBase() + p : null, local: localBase() + p, path: p };
  }

  function present(d, state) {
    const s = sessions.peek(d.udid);
    return {
      ...d,
      aliases: aliasesFor(d.udid, state),
      pinned: (state.pinned || []).includes(d.udid),
      focused: state.focus === d.udid,
      viewers: viewersByUdid.get(d.udid)?.size || 0,
      streaming: !!s,
      links: links(d),
    };
  }

  async function devices() {
    return (await sim.inventory()).devices;
  }

  async function resolve(query, { first = false } = {}) {
    const state = loadState();
    try {
      return resolveDevice(query, await devices(), state, { first });
    } catch (err) {
      if (err instanceof ResolveError) {
        const status = err.code === 'ambiguous' || err.code === 'no_focus' ? 409 : 404;
        throw new HttpError(status, err.message, {
          code: err.code,
          candidates: err.candidates.slice(0, 15).map((d) => summary(d, state)),
        });
      }
      throw err;
    }
  }

  function summary(d, state) {
    return { udid: d.udid, name: d.name, slug: d.slug, type: d.deviceType.name, os: d.runtime.name, state: d.state, aliases: aliasesFor(d.udid, state) };
  }

  function touchRecent(udid) {
    updateState((s) => {
      s.recent[udid] = Date.now();
    });
  }

  function setFocus(udid, source) {
    const state = loadState();
    if (state.focus === udid) return;
    updateState((s) => {
      s.focus = udid;
      s.recent[udid] = Date.now();
    });
    broadcastSSE('focus', { udid, source });
  }

  async function bootedDevice(ref) {
    const d = await resolve(ref);
    if (!d.booted) throw new HttpError(409, `${d.name} is not booted. Boot it first (POST /api/devices/${d.slug}/boot or \`simportal boot ${d.slug}\`).`, { code: 'not_booted' });
    return d;
  }

  /** Converts API coordinates (points by default) to the 0..1 space the helper uses. */
  function normalize(d, session, x, y, unit = 'points') {
    x = Number(x);
    y = Number(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new HttpError(400, 'x and y must be numbers');
    if (unit === 'normalized') return [x, y];
    const px = session.info || { width: d.screen?.width, height: d.screen?.height };
    if (unit === 'pixels') return [x / px.width, y / px.height];
    const pw = d.screen?.pointWidth || px.width / (d.screen?.scale || 1);
    const ph = d.screen?.pointHeight || px.height / (d.screen?.scale || 1);
    return [x / pw, y / ph];
  }

  function activity(udid, action) {
    for (const v of viewersByUdid.get(udid) || []) v.ws.sendJSON({ type: 'activity', source: 'agent', ...action });
  }

  async function typeText(session, udid, text) {
    if (/^[\x20-\x7e\n\t]*$/.test(text)) {
      return session.command({ cmd: 'text', text }, { timeoutMs: 10_000 + text.length * 60 });
    }
    // Emoji, accents, CJK: go through the simulator pasteboard and paste with Cmd+V.
    await sim.pbcopy(udid, text);
    await session.command({ cmd: 'key', usage: 0x19, modifiers: [0xe3] });
  }

  // --- auth ----------------------------------------------------------------

  function safeEqual(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  function parseCookies(header = '') {
    return Object.fromEntries(
      header
        .split(';')
        .map((c) => c.trim().split('='))
        .filter(([k]) => k)
        .map(([k, ...v]) => {
          try {
            return [k, decodeURIComponent(v.join('='))];
          } catch {
            return [k, ''];
          }
        }),
    );
  }

  /** 'local' for loopback, 'tailnet' for our `tailscale serve` name, else null (DNS rebinding). */
  function hostKind(req) {
    const host = String(req.headers.host || '').toLowerCase();
    if ([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return 'local';
    const dns = tsInfo?.dnsName?.toLowerCase();
    if (dns && (host === dns || host === `${dns}:${config.tailscale.httpsPort}`)) return 'tailnet';
    if ((config.allowedHosts || []).map((x) => String(x).toLowerCase()).includes(host)) return 'tailnet';
    return null;
  }

  function authenticate(req) {
    const h = req.headers;
    const bearer = (h.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1] || h['x-simportal-token'];
    if (bearer && safeEqual(bearer, config.token)) return { via: 'token' };
    const cookie = parseCookies(h.cookie)[COOKIE];
    if (cookie && safeEqual(cookie, sessionCookie)) return { via: 'cookie' };
    const login = String(h['tailscale-user-login'] || '').toLowerCase();
    // Identity headers only count on requests that came through `tailscale serve`.
    if (login && config.tailscale.trustIdentityHeaders && hostKind(req) === 'tailnet' && allowedLogins().includes(login)) {
      return { via: 'tailscale', user: login, name: h['tailscale-user-name'] || login };
    }
    return null;
  }

  /** Cookie- and identity-authenticated writes must come from our own pages (CSRF). */
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] ? req.headers['sec-fetch-site'] === 'same-origin' : true;
    try {
      const host = new URL(origin).host;
      return [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean).some((h) => h === host);
    } catch {
      return false;
    }
  }

  const isSecure = (req) => req.headers['x-forwarded-proto'] === 'https' || !!req.headers['tailscale-user-login'];

  function setAuthCookie(req, res) {
    res.setHeader('Set-Cookie', `${COOKIE}=${sessionCookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${isSecure(req) ? '; Secure' : ''}`);
  }

  // --- HTTP plumbing -------------------------------------------------------

  function sendJSON(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  }

  async function readBody(req, limit = 2 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new HttpError(413, 'request body too large');
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  async function readJSON(req) {
    const buf = await readBody(req);
    if (!buf.length) return {};
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid JSON body');
    }
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

  function serveFile(res, file) {
    fs.readFile(file, (err, data) => {
      if (err) return sendJSON(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  // --- routes --------------------------------------------------------------

  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, ...opts });
  };

  route('GET', '/api/health', (req, res) => sendJSON(res, 200, { ok: true, name: 'simportal', version: VERSION }), { public: true });
  const pathLinks = (p) => ({ path: p, local: localBase() + p, tailnet: tailnetBase() ? tailnetBase() + p : null });
  registerPortalRoutes({ route, readJSON, sendJSON, service: portals, adapter, sim, sessions, settings, network, links: pathLinks });
  registerSimulatorRoutes({
    route, readJSON, sendJSON, service: portals, adapter, sim, sessions, loadState, fleet, links: pathLinks,
    // Named as the tailnet names it, so this Mac reads the same here as on its peers' pages.
    machine: () => ({ id: (tsInfo?.dnsName || 'local').toLowerCase(), name: String(tsInfo?.hostName || os.hostname().replace(/\.local$|\.lan$/, '')).slice(0, 80), tailnetUrl: tailnetBase(), version: VERSION }),
    // Token and cookie sessions are the operator's; a tailnet visitor must be this Mac's owner.
    ownerLevel: (auth) => auth?.via === 'token' || auth?.via === 'cookie' || (auth?.via === 'tailscale' && !!tsInfo?.ownerLogin && auth.user === tsInfo.ownerLogin),
  });

  route('GET', '/api/session', async (req, res) => {
    if (Date.now() - tsCheckedAt > 5000) await refreshTailscale();
    const auth = authenticate(req);
    sendJSON(res, 200, {
      authenticated: !!auth,
      via: auth?.via || null,
      user: auth?.user || null,
      host: os.hostname().replace(/\.local$|\.lan$/, ''),
      tailnetUrl: tailnetBase(),
      localUrl: localBase(),
      version: VERSION,
      cliPath: auth ? path.join(ROOT, 'bin', 'simportal.js') : undefined,
    });
  }, { public: true });

  route('POST', '/api/login', async (req, res) => {
    const { token } = await readJSON(req);
    if (!token || !safeEqual(String(token).trim(), config.token)) throw new HttpError(401, 'That token is not right. Run `simportal token` on the host to see it.');
    setAuthCookie(req, res);
    sendJSON(res, 200, { ok: true });
  }, { public: true });

  route('POST', '/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
    sendJSON(res, 200, { ok: true });
  });

  const requireNetworkOwner = (auth) => {
    const ok = auth?.via === 'token' || auth?.via === 'cookie' || (auth?.via === 'tailscale' && !!tsInfo?.ownerLogin && auth.user === tsInfo.ownerLogin);
    if (!ok) throw new HttpError(403, 'Network capture is available only to this SimPortal owner.');
  };
  route('GET', '/api/network/status', (req, res, { auth }) => {
    requireNetworkOwner(auth);
    sendJSON(res, 200, { ...network.status(), serverId: portals.state.serverId });
  });
  route('GET', '/api/devices/:udid/network', (req, res, { params, query, auth }) => {
    requireNetworkOwner(auth);
    try {
      const result = network.snapshot(params.udid, parseNetworkQuery(query));
      sendJSON(res, 200, { ...result, serverId: portals.state.serverId });
    } catch (error) {
      if (error.status) throw new HttpError(error.status, error.message, { code: error.code });
      throw error;
    }
  });
  route('POST', '/api/devices/:udid/network/retry', async (req, res, { params, auth }) => {
    requireNetworkOwner(auth);
    try {
      const result = await network.retry(params.udid);
      sendJSON(res, 200, { ...result, serverId: portals.state.serverId });
    } catch (error) {
      if (error.status) throw new HttpError(error.status, error.message, { code: error.code });
      throw error;
    }
  });

  route('GET', '/api/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': hello\n\n');
    const client = { res };
    sseClients.add(client);
    sendDevicesTo(client).catch(() => {});
    const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ka);
      sseClients.delete(client);
    });
  });

  route('GET', '/api/devices', async (req, res, { query }) => {
    const state = loadState();
    let list = await devices();
    if (query.get('q')) list = filterDevices(query.get('q'), list, state);
    if (query.get('booted') === '1' || query.get('booted') === 'true') list = list.filter((d) => d.booted);
    if (query.get('family')) list = list.filter((d) => d.family === query.get('family'));
    sendJSON(res, 200, { devices: rank(list, state).map((d) => present(d, state)), focus: state.focus });
  });

  route('POST', '/api/devices', async (req, res) => {
    const body = await readJSON(req);
    const inv = await sim.inventory({ maxAgeMs: 0 });
    const match = (list, q) => {
      if (!q) return null;
      const lower = String(q).toLowerCase();
      return list.find((x) => x.id.toLowerCase() === lower) || list.find((x) => x.name.toLowerCase() === lower) || list.find((x) => x.name.toLowerCase().includes(lower));
    };
    const byVersion = (a, b) => b.version.localeCompare(a.version, undefined, { numeric: true });
    let type = match(inv.deviceTypes, body.deviceType);
    if (!body.deviceType) {
      // Default: the first iPhone the newest iOS runtime supports (simctl lists newest first).
      const newestIOS = inv.runtimes.filter((r) => r.platform === 'iOS').sort(byVersion)[0];
      type = inv.deviceTypes.find((t) => t.family === 'iphone' && newestIOS?.supportedDeviceTypes.includes(t.id));
    }
    if (!type) throw new HttpError(400, `Unknown device type "${body.deviceType}".`);
    const runtimes = inv.runtimes.filter((r) => r.supportedDeviceTypes.includes(type.id));
    const runtime = body.runtime ? match(runtimes, body.runtime) : runtimes.sort(byVersion)[0];
    if (!runtime) throw new HttpError(400, `No installed runtime supports ${type.name}${body.runtime ? ` matching "${body.runtime}"` : ''}.`);
    const name = String(body.name || `${type.name} (${runtime.name})`);
    const udid = await sim.create(name, type.id, runtime.id);
    if (body.alias) updateState((s) => { s.aliases[String(body.alias)] = udid; });
    if (body.boot) await sim.boot(udid, { wait: true });
    const d = (await sim.inventory({ maxAgeMs: 0 })).devices.find((x) => x.udid === udid);
    broadcastDevices();
    sendJSON(res, 201, { device: present(d, loadState()) });
  });

  route('GET', '/api/device-types', async (req, res) => {
    const inv = await sim.inventory();
    sendJSON(res, 200, { deviceTypes: inv.deviceTypes, runtimes: inv.runtimes.map(({ supportedDeviceTypes, ...r }) => r) });
  });

  route('GET', '/api/resolve', async (req, res, { query }) => {
    const d = await resolve(query.get('q') || '', { first: query.get('first') === '1' });
    sendJSON(res, 200, { device: present(d, loadState()) });
  });

  route('GET', '/api/focus', async (req, res) => {
    const state = loadState();
    const d = (await devices()).find((x) => x.udid === state.focus);
    sendJSON(res, 200, { device: d ? present(d, state) : null });
  });

  route('PUT', '/api/focus', async (req, res) => {
    const body = await readJSON(req);
    const d = await resolve(body.device ?? body.query ?? '', { first: !!body.first });
    setFocus(d.udid, body.source || 'api');
    sendJSON(res, 200, { device: present(d, loadState()) });
  });

  route('POST', '/api/aliases', async (req, res) => {
    const { alias, device } = await readJSON(req);
    if (!alias || !/^[\w.-]{1,40}$/.test(alias)) throw new HttpError(400, 'Aliases are 1-40 letters, digits, dot, dash or underscore.');
    const d = await resolve(device);
    updateState((s) => { s.aliases[alias] = d.udid; });
    broadcastDevices();
    sendJSON(res, 200, { alias, device: present(d, loadState()) });
  });

  route('DELETE', '/api/aliases/:alias', async (req, res, { params }) => {
    let removed = false;
    updateState((s) => {
      removed = params.alias in s.aliases;
      delete s.aliases[params.alias];
    });
    broadcastDevices();
    sendJSON(res, removed ? 200 : 404, { removed });
  });

  route('GET', '/api/devices/:ref', async (req, res, { params }) => {
    const d = await resolve(params.ref);
    sendJSON(res, 200, { device: present(d, loadState()) });
  });

  route('PUT', '/api/devices/:ref/pin', async (req, res, { params }) => {
    const { pinned = true } = await readJSON(req);
    const d = await resolve(params.ref);
    updateState((s) => {
      s.pinned = s.pinned.filter((u) => u !== d.udid);
      if (pinned) s.pinned.push(d.udid);
    });
    broadcastDevices();
    sendJSON(res, 200, { device: present(d, loadState()) });
  });

  route('POST', '/api/devices/:ref/boot', async (req, res, { params }) => {
    const body = await readJSON(req);
    const d = await resolve(params.ref);
    if (!d.booted) {
      const done = sim.boot(d.udid, { wait: true }).then(() => broadcastDevices());
      broadcastDevices();
      if (body.wait !== false) await done;
      else done.catch((e) => logLine(`boot ${d.udid}: ${e.message}`));
    }
    if (body.focus !== false) setFocus(d.udid, 'boot');
    const fresh = (await sim.inventory({ maxAgeMs: 0 })).devices.find((x) => x.udid === d.udid) || d;
    sendJSON(res, 200, { device: present(fresh, loadState()) });
  });

  route('POST', '/api/devices/:ref/shutdown', async (req, res, { params }) => {
    const d = await resolve(params.ref);
    sessions.peek(d.udid)?.close('shutdown requested');
    await sim.shutdown(d.udid);
    const after = (await sim.inventory({ maxAgeMs: 0 })).devices.find((device) => device.udid === d.udid);
    if (!after || after.state !== 'Shutdown') throw new HttpError(409, 'Shutdown was not confirmed by a fresh exact-device inventory.');
    await network.confirmShutdown?.(d.udid);
    broadcastDevices();
    sendJSON(res, 200, { ok: true });
  });

  const inputRoute = (name, fn) =>
    route('POST', `/api/devices/:ref/${name}`, async (req, res, { params }) => {
      const body = await readJSON(req);
      const d = await bootedDevice(params.ref);
      const session = await sessions.get(d);
      const result = await fn(d, session, body);
      touchRecent(d.udid);
      sendJSON(res, 200, { ok: true, ...(result || {}) });
    });

  inputRoute('tap', async (d, s, b) => {
    const [x, y] = normalize(d, s, b.x, b.y, b.unit);
    activity(d.udid, { action: 'tap', x, y });
    await s.command({ cmd: 'tap', x, y, duration: Number(b.duration) || 0.06 });
  });

  inputRoute('swipe', async (d, s, b) => {
    const [x1, y1] = normalize(d, s, b.x1, b.y1, b.unit);
    const [x2, y2] = normalize(d, s, b.x2, b.y2, b.unit);
    activity(d.udid, { action: 'swipe', x: x1, y: y1, x2, y2 });
    await s.command({ cmd: 'swipe', x1, y1, x2, y2, duration: Number(b.duration) || 0.3 });
  });

  inputRoute('touch', async (d, s, b) => {
    const [x, y] = normalize(d, s, b.x, b.y, b.unit);
    if (!['began', 'moved', 'ended', 'cancelled'].includes(b.phase)) throw new HttpError(400, 'phase must be began, moved, ended or cancelled');
    activity(d.udid, { action: 'touch', phase: b.phase, x, y });
    await s.command({ cmd: 'touch', phase: b.phase, x, y });
  });

  inputRoute('type', async (d, s, b) => {
    const text = String(b.text ?? '');
    activity(d.udid, { action: 'type', text: text.slice(0, 40) });
    await typeText(s, d.udid, text);
    if (b.submit) await s.command({ cmd: 'key', usage: 0x28 });
  });

  inputRoute('key', async (d, s, b) => {
    const usage = usageForKeyName(b.key);
    if (usage == null) throw new HttpError(400, `Unknown key "${b.key}". Use names like Enter, Backspace, Tab, Escape, ArrowUp, a, 7, F5.`);
    const modifiers = (Array.isArray(b.modifiers) ? b.modifiers : String(b.modifiers || '').split(/[,+ ]/).filter(Boolean)).map((m) => {
      const u = usageForModifier(m);
      if (u == null) throw new HttpError(400, `Unknown modifier "${m}". Use cmd, shift, alt/option, ctrl.`);
      return u;
    });
    activity(d.udid, { action: 'key', key: String(b.key) });
    await s.command({ cmd: 'key', usage, modifiers, phase: b.phase || 'press' });
  });

  inputRoute('button', async (d, s, b) => {
    const button = String(b.button || 'home').toLowerCase();
    activity(d.udid, { action: 'button', button });
    await s.command({ cmd: 'button', button, duration: Number(b.duration) || 0 });
  });

  route('GET', '/api/devices/:ref/screenshot', async (req, res, { params, query }) => {
    const d = await bootedDevice(params.ref);
    const s = await sessions.get(d);
    const format = query.get('format') === 'jpeg' ? 'jpeg' : 'png';
    const want = query.get('scale') || 'points';
    const scale = want === 'pixels' ? 1 : want === 'points' ? 1 / (d.screen?.scale || 1) : Math.min(1, Math.max(0.1, Number(want) || 1));
    const image = await s.screenshot({ format, scale, quality: Number(query.get('quality')) || 0.85 });
    const width = Math.round((s.info?.width || d.screen?.width || 0) * scale);
    const height = Math.round((s.info?.height || d.screen?.height || 0) * scale);
    res.writeHead(200, {
      'Content-Type': format === 'png' ? 'image/png' : 'image/jpeg',
      'Cache-Control': 'no-store',
      'X-Image-Width': String(width),
      'X-Image-Height': String(height),
      'X-Coordinate-Space': want === 'points' ? 'points' : 'pixels',
      'Content-Disposition': `inline; filename="${d.slug}-${new Date().toISOString().replace(/[:.]/g, '-')}.${format === 'png' ? 'png' : 'jpg'}"`,
    });
    res.end(image);
  });

  const thumbs = new Map(); // udid -> { at, data }
  route('GET', '/api/devices/:ref/thumb', async (req, res, { params }) => {
    const d = await bootedDevice(params.ref);
    const cached = thumbs.get(d.udid);
    let data = cached && Date.now() - cached.at < 4000 ? cached.data : null;
    if (!data) {
      const s = await sessions.get(d);
      data = await s.screenshot({ format: 'jpeg', scale: Math.min(1, 360 / (s.info?.height || 2000)), quality: 0.7 });
      thumbs.set(d.udid, { at: Date.now(), data });
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    res.end(data);
  });

  route('POST', '/api/devices/:ref/openurl', async (req, res, { params }) => {
    const { url } = await readJSON(req);
    if (!url) throw new HttpError(400, 'url is required');
    const d = await bootedDevice(params.ref);
    await sim.openURL(d.udid, String(url));
    activity(d.udid, { action: 'openurl', url: String(url) });
    sendJSON(res, 200, { ok: true });
  });

  route('GET', '/api/devices/:ref/apps', async (req, res, { params, query }) => {
    const d = await bootedDevice(params.ref);
    let apps = await sim.listApps(d.udid);
    if (query.get('all') !== '1') apps = apps.filter((a) => a.type === 'user');
    sendJSON(res, 200, { apps });
  });

  route('POST', '/api/devices/:ref/launch', async (req, res, { params }) => {
    const { bundleId, relaunch = true } = await readJSON(req);
    if (!bundleId) throw new HttpError(400, 'bundleId is required');
    const d = await bootedDevice(params.ref);
    const networkCapture = await network.beforeLaunch(d.udid);
    const r = await sim.launch(d.udid, String(bundleId), { relaunch });
    activity(d.udid, { action: 'launch', bundleId });
    sendJSON(res, 200, { ok: true, ...r, networkCapture });
  });

  route('POST', '/api/devices/:ref/terminate', async (req, res, { params }) => {
    const { bundleId } = await readJSON(req);
    const d = await bootedDevice(params.ref);
    await sim.terminate(d.udid, String(bundleId));
    sendJSON(res, 200, { ok: true });
  });

  route('POST', '/api/devices/:ref/install', async (req, res, { params, query }) => {
    const d = await bootedDevice(params.ref);
    let file;
    let cleanup = null;
    if ((req.headers['content-type'] || '').startsWith('application/json')) {
      const { path: p } = await readJSON(req);
      if (!p || !fs.existsSync(p)) throw new HttpError(400, `No such file on the host: ${p}`);
      file = p;
    } else {
      const name = path.basename(String(req.headers['x-filename'] || 'upload.zip'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-upload-'));
      file = path.join(dir, name.endsWith('.app') ? `${name}.zip` : name);
      fs.writeFileSync(file, await readBody(req, 2 * 1024 * 1024 * 1024));
      cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    }
    try {
      const app = await sim.install(d.udid, file);
      if (query.get('launch') === '1') { await network.beforeLaunch(d.udid); await sim.launch(d.udid, app.bundleId, { relaunch: true }); }
      activity(d.udid, { action: 'install', bundleId: app.bundleId });
      sendJSON(res, 200, { ok: true, app });
    } finally {
      cleanup?.();
    }
  });

  route('POST', '/api/devices/:ref/uninstall', async (req, res, { params }) => {
    const { bundleId } = await readJSON(req);
    if (!bundleId) throw new HttpError(400, 'bundleId is required');
    const d = await bootedDevice(params.ref);
    await sim.uninstall(d.udid, String(bundleId));
    sendJSON(res, 200, { ok: true });
  });

  route('POST', '/api/devices/:ref/appearance', async (req, res, { params }) => {
    const { mode } = await readJSON(req);
    if (!['dark', 'light'].includes(mode)) throw new HttpError(400, 'mode must be dark or light');
    const d = await bootedDevice(params.ref);
    await sim.setAppearance(d.udid, mode);
    sendJSON(res, 200, { ok: true });
  });

  route('GET', '/api/devices/:ref/pasteboard', async (req, res, { params }) => {
    const d = await bootedDevice(params.ref);
    sendJSON(res, 200, { text: (await sim.simctl(['pbpaste', d.udid])).toString() });
  });

  route('POST', '/api/devices/:ref/pasteboard', async (req, res, { params }) => {
    const { text = '', paste = false } = await readJSON(req);
    const d = await bootedDevice(params.ref);
    await sim.pbcopy(d.udid, String(text));
    if (paste) {
      const s = await sessions.get(d);
      await s.command({ cmd: 'key', usage: 0x19, modifiers: [0xe3] });
    }
    sendJSON(res, 200, { ok: true });
  });

  route('GET', '/api/devices/:ref/links', async (req, res, { params }) => {
    const d = await resolve(params.ref);
    sendJSON(res, 200, links(d));
  });

  // --- request dispatch ----------------------------------------------------

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!hostKind(req)) {
      res.writeHead(421, { 'Content-Type': 'text/plain' });
      return res.end('Unknown host. Use http://127.0.0.1:' + port + ' or the tailnet URL.');
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
        if (!r) throw new HttpError(404, `No route for ${req.method} ${url.pathname}`);
        let auth = null;
        if (!r.public) {
          auth = authenticate(req);
          if (!auth) throw new HttpError(401, 'Not signed in. Send "Authorization: Bearer <token>" (see `simportal token`).');
          if (r.privileged && auth.via !== 'token') throw new HttpError(403, 'Local artifact handoff requires the privileged service token, not browser or tailnet identity authentication.');
          if (auth.via !== 'token' && req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Cross-origin request refused.');
        }
        const m = url.pathname.match(r.re);
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        await r.handler(req, res, { params, query: url.searchParams, auth });
        return;
      }
      // Static UI. `?token=` signs a browser in once, then disappears from the URL.
      const token = url.searchParams.get('token');
      if (token) {
        if (safeEqual(token, config.token)) setAuthCookie(req, res);
        url.searchParams.delete('token');
        res.writeHead(302, { Location: url.pathname + (url.search || '') });
        return res.end();
      }
      if (url.pathname === '/keys.js') return serveFile(res, path.join(ROOT, 'lib', 'keys.js'));
      const file = path.join(WEB, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(WEB) && fs.existsSync(file) && fs.statSync(file).isFile()) return serveFile(res, file);
      return serveFile(res, path.join(WEB, 'index.html'));
    } catch (err) {
      const status = err instanceof HttpError || err instanceof PortalError ? err.status : err instanceof defaultSim.SimctlError ? 422 : 500;
      if (status === 500) logLine(`error ${req.method} ${url.pathname}: ${err.stack || err}`);
      if (!res.headersSent) sendJSON(res, status, { error: err.message, ...(err.extra || {}) });
      else res.end();
    }
  });

  // --- viewer WebSocket ----------------------------------------------------

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/ws\/devices\/([^/]+)$/);
    const auth = hostKind(req) ? authenticate(req) : null;
    if (!m || !auth || (auth.via !== 'token' && !sameOrigin(req))) {
      socket.end(`HTTP/1.1 ${!m ? 404 : 401} ${!m ? 'Not Found' : 'Unauthorized'}\r\n\r\n`);
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    // Listen before resolving the device: the client's hello can arrive while we wait.
    const viewer = { ws, device: null, codec: 'jpeg', scale: 1, session: null, attaching: false, observe: false, retries: 0, touch: null, keys: new Set(), wantsFocus: true };
    const early = [];
    const dispatch = (msg) =>
      onViewerMessage(viewer, msg).catch((err) => ws.sendJSON({ type: 'notice', level: 'error', message: err.message }));
    ws.on('message', (data, binary) => {
      if (binary) return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (viewer.device) dispatch(msg);
      else early.push(msg);
    });
    ws.on('close', () => viewer.device && detachViewer(viewer));
    try {
      viewer.device = await resolve(decodeURIComponent(m[1]));
    } catch (err) {
      ws.sendJSON({ type: 'error', message: err.message, candidates: err.extra?.candidates });
      return ws.close(4004, 'not found');
    }
    ws.sendJSON({ type: 'device', device: present(viewer.device, loadState()) });
    for (const msg of early.splice(0)) dispatch(msg);
  });

  async function attachViewer(viewer) {
    if (viewer.attaching || viewer.session || !viewer.ws.open) return;
    viewer.attaching = true;
    try {
      const fresh = (await devices()).find((d) => d.udid === viewer.device.udid);
      if (!fresh?.booted) {
        // Waits in pendingViewers until the simulator boots.
        pendingViewers.add(viewer);
        if (viewer.lastState !== fresh?.state) viewer.ws.sendJSON({ type: 'state', state: fresh?.state || 'Unknown' });
        viewer.lastState = fresh?.state;
        return;
      }
      viewer.device = fresh;
      const session = await sessions.get(fresh);
      if (!viewer.ws.open) return;
      viewer.session = session;
      viewer.retries = 0;
      viewer.lastState = 'Booted';
      pendingViewers.delete(viewer);
      let set = viewersByUdid.get(fresh.udid);
      if (!set) viewersByUdid.set(fresh.udid, (set = new Set()));
      set.add(viewer);
      viewer.ws.sendJSON({ type: 'ready', width: session.info.width, height: session.info.height, codec: viewer.codec, device: present(fresh, loadState()) });
      session.addViewer(viewer);
      // Only a page that just opened this simulator takes focus; reconnects don't.
      if (viewer.wantsFocus && !viewer.observe) setFocus(fresh.udid, 'viewer');
      viewer.wantsFocus = false;
      broadcastViewerCounts(fresh.udid);
    } catch (err) {
      const giveUp = viewer.retries++ >= 3;
      viewer.ws.sendJSON({ type: 'notice', level: 'error', message: `Could not start the stream: ${err.message}${giveUp ? ' Reload the page to try again.' : ''}` });
      if (giveUp) pendingViewers.delete(viewer);
      else pendingViewers.add(viewer);
    } finally {
      viewer.attaching = false;
    }
  }

  /** Lifts any finger or key a viewer still holds, so a dropped tab can't leave input stuck. */
  function releaseViewerInput(viewer) {
    const s = viewer.session;
    if (s && viewer.touch) s.input({ ...viewer.touch, phase: 'ended' });
    if (s) for (const usage of viewer.keys) s.input({ cmd: 'key', usage, phase: 'up' });
    viewer.touch = null;
    viewer.keys.clear();
  }

  function forgetViewer(udid, viewer) {
    const set = viewersByUdid.get(udid);
    set?.delete(viewer);
    if (set && !set.size) viewersByUdid.delete(udid);
  }

  function detachViewer(viewer) {
    pendingViewers.delete(viewer);
    releaseViewerInput(viewer);
    viewer.session?.removeViewer(viewer);
    viewer.session = null;
    forgetViewer(viewer.device.udid, viewer);
    broadcastViewerCounts(viewer.device.udid);
  }

  function broadcastViewerCounts(udid) {
    const set = viewersByUdid.get(udid) || new Set();
    for (const v of set) v.ws.sendJSON({ type: 'viewers', count: set.size });
  }

  function onSessionExit(session, reason) {
    const set = viewersByUdid.get(session.udid);
    if (!set) return;
    for (const v of [...set]) {
      if (v.session !== session) continue;
      v.session = null;
      v.touch = null;
      v.keys.clear();
      forgetViewer(session.udid, v);
      v.ws.sendJSON({ type: 'ended', reason });
      // A crashed helper on a still-booted simulator reconnects quietly; a shut-down one
      // waits in pendingViewers until it boots again.
      if (v.retries++ < 5) pendingViewers.add(v);
    }
  }

  async function onViewerMessage(viewer, msg) {
    const s = viewer.session;
    switch (msg.type) {
      case 'hello':
        if (viewer.session) detachViewer(viewer); // re-hello switches codec or quality
        viewer.codec = msg.codec === 'h264' ? 'h264' : 'jpeg';
        viewer.scale = QUALITY_SCALE[msg.quality] || (viewer.codec === 'jpeg' ? 0.5 : 1);
        viewer.observe = !!msg.observe;
        viewer.wantsFocus = msg.focus !== false;
        return attachViewer(viewer);
      case 'quality':
        viewer.scale = QUALITY_SCALE[msg.quality] || viewer.scale;
        s?.updateStream();
        s?.requestKeyframe(true);
        return;
      case 'keyframe':
        return s?.requestKeyframe(true);
      case 'ping':
        return viewer.ws.sendJSON({ type: 'pong', t: msg.t });
      case 'boot':
        viewer.ws.sendJSON({ type: 'state', state: 'Booting' });
        await sim.boot(viewer.device.udid, { wait: true });
        broadcastDevices();
        viewer.wantsFocus = true;
        return attachViewer(viewer);
      case 'focus':
        return setFocus(viewer.device.udid, 'viewer');
    }
    if (!s) return;
    switch (msg.type) {
      case 'touch': {
        const cmd = { cmd: 'touch', phase: msg.phase, x: +msg.x, y: +msg.y };
        if (msg.x2 != null) Object.assign(cmd, { x2: +msg.x2, y2: +msg.y2 });
        viewer.touch = msg.phase === 'ended' || msg.phase === 'cancelled' ? null : cmd;
        return s.input(cmd);
      }
      case 'key': {
        const usage = msg.usage | 0;
        const phase = msg.phase === 'up' ? 'up' : msg.phase === 'down' ? 'down' : 'press';
        if (phase === 'down') viewer.keys.add(usage);
        else viewer.keys.delete(usage);
        return s.input({ cmd: 'key', usage, phase });
      }
      case 'button':
        return s.input({ cmd: 'button', button: String(msg.button), phase: msg.phase || 'press' });
      case 'text':
        return typeText(s, viewer.device.udid, String(msg.text || ''));
      case 'paste':
        await sim.pbcopy(viewer.device.udid, String(msg.text || ''));
        return s.input({ cmd: 'key', usage: 0x19, modifiers: [0xe3] });
    }
  }

  // --- live device list ----------------------------------------------------

  let lastSignature = '';
  function broadcastSSE(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) c.res.write(payload);
  }

  async function devicesPayload() {
    const state = loadState();
    return { devices: rank(await devices(), state).map((d) => present(d, state)), focus: state.focus };
  }

  async function sendDevicesTo(client) {
    client.res.write(`event: devices\ndata: ${JSON.stringify(await devicesPayload())}\n\n`);
  }

  /** Fire-and-forget: callers don't await it, so it must never reject. */
  async function broadcastDevices() {
    try {
      sim.invalidate();
      if (sseClients.size) broadcastSSE('devices', await devicesPayload());
    } catch (err) {
      logLine(`devices: ${err.message}`);
    }
  }

  const inventoryTimer = setInterval(async () => {
    if (!sseClients.size && !viewersByUdid.size) return;
    try {
      const list = await sim.inventory({ maxAgeMs: 1000 });
      const state = loadState();
      const sig = JSON.stringify([list.devices.map((d) => `${d.udid}:${d.state}:${d.name}`), state]);
      if (sig !== lastSignature) {
        lastSignature = sig;
        if (sseClients.size) broadcastSSE('devices', await devicesPayload());
      }
    } catch (err) {
      logLine(`inventory: ${err.message}`);
    }
  }, 2000).unref();

  // Viewers waiting for a boot (or a helper restart) re-attach as soon as they can.
  const viewerTimer = setInterval(() => {
    for (const v of pendingViewers) {
      if (!v.ws.open) pendingViewers.delete(v);
      else if (!v.session && !v.attaching) attachViewer(v).catch(() => {});
    }
  }, 2000).unref();

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(tailscaleTimer); clearInterval(inventoryTimer); clearInterval(viewerTimer); if (seenTimer) clearInterval(seenTimer);
    process.removeListener('SIGINT', shutdown); process.removeListener('SIGTERM', shutdown);
    portals.close(); // Any in-flight effect remains an intent; recovery will not replay it.
    for (const client of sseClients) client.res.end();
    sessions.closeAll();
    const networkClosing = network.close().catch((error) => logLine(`network close: ${error.message}`));
    server.close();
    server.closeAllConnections();
    return networkClosing;
  };
  const shutdown = () => {
    close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  };
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, config.host, resolve);
    });
    port = server.address().port;
  } catch (error) { close(); throw error; }
  portals.start();
  network.start().catch((error) => logLine(`network start: ${error.message}`));
  if (signals) { process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown); }

  return { server, port, config, portals, network, close, tailnetBase, localBase, refreshTailscale };
}

export { LOG_PATH };
