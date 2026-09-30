// The other Macs on this tailnet that run SimPortal. Discovery asks Tailscale for online macOS
// peers owned by this Mac's owner and probes their public health route. Requests to a peer go
// through that peer's `tailscale serve`, which authenticates this Mac's owner by tailnet
// identity. No token leaves this host, and a machine ID from a client only ever selects a
// discovered or configured record; it is never turned into a URL.
import fs from 'node:fs';
import path from 'node:path';
import { problem } from './portal-contract.js';

const PROBE_TIMEOUT_MS = 2500;
const REQUEST_TIMEOUT_MS = 12_000;
const DISCOVERY_TTL_MS = 5 * 60_000;
const SEEN_RETENTION_MS = 30 * 86_400_000;
const MAX_BODY = 4 * 1024 * 1024;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
export const DEFAULT_PORTS = [8530, 8531];

/** An https origin with a DNS host, no path, query or credentials. */
export function peerOrigin(value) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || !HOST.test(url.hostname)) return null;
  return url.origin;
}

async function readLimited(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) { await reader.cancel().catch(() => {}); throw new Error('response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createFleet({ config, tailnet, identity, file, fetchImpl = (...args) => globalThis.fetch(...args), now = Date.now }) {
  const settings = { discover: true, peers: [], ports: [], ...(config.fleet || {}) };
  let cache = null;
  let inflight = null;

  const ports = () => [...new Set([config.tailscale?.httpsPort, ...(settings.ports || []), ...DEFAULT_PORTS])].filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  const selfHost = () => String(identity()?.dnsName || '').toLowerCase();

  function readSeen() {
    try {
      const machines = JSON.parse(fs.readFileSync(file, 'utf8')).machines;
      return machines && typeof machines === 'object' && !Array.isArray(machines) ? machines : {};
    } catch {
      return {};
    }
  }

  function writeSeen(machines) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, machines }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {}
  }

  async function probe(origin) {
    try {
      const r = await fetchImpl(`${origin}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!r.ok) return null;
      const body = JSON.parse(await readLimited(r));
      return body?.name === 'simportal' ? { version: String(body.version || '').slice(0, 40) } : null;
    } catch {
      return null;
    }
  }

  /** Online macOS peers with the same owner as this Mac. Tagged devices carry no identity. */
  async function candidates() {
    if (settings.discover === false || !tailnet.status) return [];
    let status;
    try { status = await tailnet.status(); } catch { return []; }
    const owner = status?.Self?.UserID;
    const out = [];
    for (const peer of Object.values(status?.Peer || {})) {
      const host = String(peer?.DNSName || '').replace(/\.$/, '').toLowerCase();
      if (!peer?.Online || peer.OS !== 'macOS' || peer.Tags?.length || owner === undefined || peer.UserID !== owner) continue;
      if (!HOST.test(host) || host === selfHost()) continue;
      out.push({ host, name: String(peer.HostName || host.split('.')[0]).slice(0, 80) });
    }
    return out;
  }

  async function discover({ force = false } = {}) {
    if (!force && cache && now() - cache.at < DISCOVERY_TTL_MS) return cache.machines;
    if (inflight) return inflight;
    inflight = (async () => {
      const found = new Map();
      const configured = (settings.peers || []).map(peerOrigin).filter(Boolean);
      await Promise.all(configured.map(async (origin) => {
        const host = new URL(origin).hostname.toLowerCase();
        if (host === selfHost()) return;
        const health = await probe(origin);
        if (health) found.set(host, { id: host, name: host.split('.')[0], url: origin, version: health.version, configured: true });
      }));
      await Promise.all((await candidates()).map(async (peer) => {
        if (found.has(peer.host)) return;
        for (const port of ports()) {
          const origin = `https://${peer.host}:${port}`;
          const health = await probe(origin);
          if (health) { found.set(peer.host, { id: peer.host, name: peer.name, url: origin, version: health.version, configured: false }); return; }
        }
      }));
      const at = new Date(now()).toISOString();
      const seen = readSeen();
      for (const machine of found.values()) seen[machine.id] = { name: machine.name, url: machine.url, lastSeenAt: at };
      for (const [id, machine] of Object.entries(seen)) {
        if (!(now() - Date.parse(machine?.lastSeenAt) <= SEEN_RETENTION_MS) || !peerOrigin(machine?.url)) delete seen[id];
      }
      writeSeen(seen);
      const online = [...found.values()].map((m) => ({ ...m, online: true, lastSeenAt: at }));
      const offline = Object.entries(seen)
        .filter(([id]) => !found.has(id) && id !== selfHost())
        .map(([id, m]) => ({ id, name: String(m.name || id).slice(0, 80), url: peerOrigin(m.url), version: null, configured: false, online: false, lastSeenAt: m.lastSeenAt }));
      const machines = [...online, ...offline].sort((a, b) => a.name.localeCompare(b.name));
      cache = { at: now(), machines };
      return machines;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  /**
   * One JSON request to a discovered, online peer. Peer authentication failures become 502s
   * so a browser session on this Mac is never mistaken for signed out.
   */
  async function request(machineId, method, route, body) {
    const machine = (await discover()).find((m) => m.id === String(machineId).toLowerCase());
    if (!machine) throw problem('machine_not_found', 'That Mac is not a SimPortal machine on this tailnet.', 404);
    if (!machine.online) throw problem('machine_offline', `${machine.name} is offline.`, 502);
    let response, text;
    try {
      response = await fetchImpl(machine.url + route, {
        method,
        redirect: 'error',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await readLimited(response);
    } catch {
      throw problem('machine_unreachable', `${machine.name} did not respond. Nothing was assumed.`, 502);
    }
    if (response.status === 401 || response.status === 403) throw problem('machine_unauthorized', `SimPortal on ${machine.name} did not accept this Mac's tailnet sign-in. Open it directly.`, 502);
    if (response.status === 421) throw problem('machine_misconfigured', `SimPortal on ${machine.name} rejected its tailnet host name. Check its tailscale settings.`, 502);
    let data;
    try { data = JSON.parse(text); } catch { throw problem('machine_invalid_response', `${machine.name} returned an unexpected response.`, 502); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw problem('machine_invalid_response', `${machine.name} returned an unexpected response.`, 502);
    return { status: response.status, data, machine };
  }

  return { discover, request, settings: () => ({ discover: settings.discover !== false, ports: ports(), configuredPeers: (settings.peers || []).map(peerOrigin).filter(Boolean) }) };
}
