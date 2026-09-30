import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-fleet-home-'));
process.env.SIMPORTAL_HOME = home;
const { createFleet, peerOrigin } = await import('../lib/fleet.js');
const { startServer } = await import('../lib/server.js');
const { TERMINAL } = await import('../lib/portals.js');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const OWNER = 'owner@example.com';
const peer = (name, extra = {}) => ({ HostName: name, DNSName: `${name}.example.ts.net.`, OS: 'macOS', Online: true, UserID: 1, ...extra });
const status = (peers) => ({ Self: { DNSName: 'self.example.ts.net.', UserID: 1 }, Peer: Object.fromEntries(peers.map((p, i) => [`k${i}`, p])) });
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });

function fixture(t, { peers, routes, config = {}, clock } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-fleet-')), 'fleet.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {} });
    const handler = routes[url];
    if (!handler) throw new TypeError('fetch failed');
    return handler(init);
  };
  const fleet = createFleet({ config: { tailscale: { httpsPort: 8531 }, ...config }, tailnet: { status: async () => status(peers()) }, identity: () => ({ dnsName: 'self.example.ts.net' }), file, fetchImpl, now: clock });
  return { fleet, calls, file };
}

test('discovery probes only online macOS peers of the same owner and remembers machines that go offline', async (t) => {
  let online = true, now = Date.parse('2026-09-30T12:00:00Z');
  const peers = () => [
    peer('buildmac', { Online: online }), peer('work'), peer('phone', { OS: 'iOS' }), peer('family', { UserID: 2 }),
    peer('tagged', { Tags: ['tag:server'] }), peer('asleep', { Online: false }), peer('self'), peer('nosimportal'),
  ];
  const f = fixture(t, {
    peers, clock: () => now,
    routes: {
      'https://buildmac.example.ts.net:8531/api/health': () => json({ ok: true, name: 'simportal', version: '0.2.0' }),
      'https://work.example.ts.net:8530/api/health': () => json({ ok: true, name: 'simportal', version: '0.2.0' }),
      'https://nosimportal.example.ts.net:8531/api/health': () => json({ ok: true, name: 'something-else' }),
    },
  });
  const machines = await f.fleet.discover();
  assert.deepEqual(machines.map((m) => [m.id, m.url, m.online]), [
    ['buildmac.example.ts.net', 'https://buildmac.example.ts.net:8531', true],
    ['work.example.ts.net', 'https://work.example.ts.net:8530', true],
  ]);
  const probed = new Set(f.calls.map((c) => new URL(c.url).hostname.split('.')[0]));
  assert.deepEqual([...probed].sort(), ['buildmac', 'nosimportal', 'work'], 'never probes other owners, phones, tagged, offline or self');
  assert.ok(f.calls.every((c) => !JSON.stringify(c.headers).toLowerCase().includes('authorization')));
  // Cached until the TTL or an explicit refresh.
  const before = f.calls.length;
  await f.fleet.discover();
  assert.equal(f.calls.length, before);
  online = false; now += 60_000;
  const later = await f.fleet.discover({ force: true });
  assert.deepEqual(later.map((m) => [m.id, m.online]), [['buildmac.example.ts.net', false], ['work.example.ts.net', true]]);
  assert.equal(later[0].lastSeenAt, '2026-09-30T12:00:00.000Z');
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).machines['buildmac.example.ts.net'].url, 'https://buildmac.example.ts.net:8531');
});

test('configured peers must be plain https origins', () => {
  assert.equal(peerOrigin('https://mac.example.ts.net:8531'), 'https://mac.example.ts.net:8531');
  for (const bad of ['http://mac.example.ts.net:8531', 'https://user:pw@mac.example.ts.net', 'https://mac.example.ts.net/api', 'https://mac.example.ts.net?x=1', 'https://localhost', 'file:///etc/passwd', 'not a url']) {
    assert.equal(peerOrigin(bad), null, bad);
  }
});

test('peer requests go only to discovered machines and map their failures', async (t) => {
  let mode = 'ok';
  const f = fixture(t, {
    peers: () => [peer('buildmac')],
    routes: {
      'https://buildmac.example.ts.net:8531/api/health': () => json({ name: 'simportal' }),
      'https://buildmac.example.ts.net:8531/api/simulators': () => (mode === 'ok' ? json({ simulators: [] }) : mode === '401' ? json({ error: 'no' }, { status: 401 }) : mode === 'html' ? new Response('<html>') : json({ big: 'x'.repeat(5 * 1024 * 1024) })),
    },
  });
  assert.deepEqual((await f.fleet.request('buildmac.example.ts.net', 'GET', '/api/simulators')).data, { simulators: [] });
  await assert.rejects(f.fleet.request('evil.example.com', 'GET', '/api/simulators'), { code: 'machine_not_found', status: 404 });
  assert.ok(f.calls.every((c) => c.url.startsWith('https://buildmac.example.ts.net:8531/')));
  mode = '401';
  await assert.rejects(f.fleet.request('buildmac.example.ts.net', 'GET', '/api/simulators'), { code: 'machine_unauthorized', status: 502 });
  mode = 'html';
  await assert.rejects(f.fleet.request('buildmac.example.ts.net', 'GET', '/api/simulators'), { code: 'machine_invalid_response' });
  mode = 'huge';
  await assert.rejects(f.fleet.request('buildmac.example.ts.net', 'GET', '/api/simulators'), { code: 'machine_unreachable' });
});

// Two real servers. Requests to the peer go through a stand-in for its `tailscale serve`,
// which sets the peer's tailnet Host and this Mac's owner identity, like the real proxy.
const udid = 'AAAAAAAA-1111-4111-8111-111111111111';
const device = { udid, name: 'Old QA', state: 'Shutdown', available: true, availabilityError: null, runtime: { id: 'rt', name: 'iOS 26.2', platform: 'iOS', version: '26.2' }, deviceType: { id: 'type', name: 'iPhone 17 Pro' }, family: 'iphone', dataBytes: 3_000_000_000, logBytes: null, lastUsedAt: '2026-09-01T00:00:00Z', createdAt: '2026-08-01T00:00:00Z' };

async function machine(t, { dnsName, allowedLogins = [], fleet, devices = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-fleet-server-'));
  const sim = { run: async () => Buffer.from('/fixture/Xcode'), inventory: async () => ({ devices: [], deviceTypes: [], runtimes: [] }), invalidate() {}, deviceRecords: async () => devices.map((d) => ({ ...d })), async deleteDevice(id) { devices.splice(devices.findIndex((d) => d.udid === id), 1); } };
  const token = crypto.randomBytes(24).toString('hex');
  const config = { token, port: 0, host: '127.0.0.1', tailscale: { httpsPort: 8531, trustIdentityHeaders: true, allowedLogins }, sessionIdleSeconds: 90, lifecycle: { artifactRoots: [] }, fleet: { discover: false } };
  const tailnet = { identity: async () => ({ dnsName, ownerLogin: OWNER, online: true }), serveState: async () => ({ configured: true, persistent: true }) };
  const s = await startServer({ port: 0, config, simulator: sim, portalDir: dir, tailnet, fleet, signals: false, log: () => {} });
  t.after(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { ...s, token, devices, dnsName };
}

function serve(target, login, seen) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, headers: { ...(init.headers || {}) } });
    const req = http.request({ host: '127.0.0.1', port: target.port, path: u.pathname + u.search, method: init.method || 'GET', headers: { ...(init.headers || {}), Host: `${u.hostname}:${u.port}`, 'Tailscale-User-Login': login, 'X-Forwarded-Proto': 'https' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

test('the Machines view reads and deletes on another Mac through its tailnet identity, never with a token', async (t) => {
  const peerMac = await machine(t, { dnsName: 'buildmac.example.ts.net', devices: [{ ...device }] });
  const seen = [];
  const fleet = createFleet({ config: { tailscale: { httpsPort: 8531 } }, tailnet: { status: async () => status([peer('buildmac')]) }, identity: () => ({ dnsName: 'self.example.ts.net' }), file: path.join(home, 'fleet-e2e.json'), fetchImpl: serve(peerMac, OWNER, seen) });
  const self = await machine(t, { dnsName: 'self.example.ts.net', allowedLogins: [OWNER, 'guest@example.com'], fleet });
  const base = `http://127.0.0.1:${self.port}`;
  const asToken = { Authorization: `Bearer ${self.token}` };
  const call = (route, { method = 'GET', data, headers = asToken } = {}) => fetch(base + route, { method, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined });

  const list = await (await call('/api/fleet')).json();
  assert.equal(list.self.id, 'self.example.ts.net');
  assert.deepEqual(list.machines.map((m) => [m.id, m.online]), [['buildmac.example.ts.net', true]]);
  const remote = await (await call('/api/fleet/buildmac.example.ts.net/simulators')).json();
  assert.equal(remote.machine.id, 'buildmac.example.ts.net');
  assert.deepEqual(remote.simulators.map((r) => [r.udid, r.stale]), [[udid, true]]);

  const body = { requestId: crypto.randomUUID(), expectedLastUsedAt: device.lastUsedAt, confirm: true };
  // A tailnet guest of this Mac can see this Mac, but not other Macs, which would see its owner.
  const guest = { Host: `self.example.ts.net:8531`, 'Tailscale-User-Login': 'guest@example.com' };
  const guestGet = (route) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: self.port, path: route, headers: guest }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(await guestGet('/api/fleet/self/simulators'), 200);
  assert.equal(await guestGet('/api/fleet'), 403);
  assert.equal(await guestGet('/api/fleet/buildmac.example.ts.net/simulators'), 403);
  assert.equal(await guestGet(`/api/fleet/buildmac.example.ts.net/operations/${crypto.randomUUID()}`), 403);
  const refused = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: self.port, path: `/api/fleet/buildmac.example.ts.net/simulators/${udid}/delete`, method: 'POST', headers: { ...guest, 'Content-Type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  assert.equal(refused, 403);
  assert.equal(peerMac.devices.length, 1);

  const accepted = await call(`/api/fleet/buildmac.example.ts.net/simulators/${udid.toLowerCase()}/delete`, { method: 'POST', data: body });
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json();
  // A lost response is resolved by resending the same request: same operation, one deletion.
  const replay = await (await call(`/api/fleet/buildmac.example.ts.net/simulators/${udid}/delete`, { method: 'POST', data: body })).json();
  assert.equal(replay.operationId, receipt.operationId);
  let operation;
  for (let i = 0; i < 200; i++) {
    ({ operation } = await (await call(`/api/fleet/buildmac.example.ts.net/operations/${receipt.operationId}`)).json());
    if (TERMINAL.has(operation.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(operation.status, 'succeeded');
  assert.equal(peerMac.devices.length, 0);
  assert.ok(seen.length > 0);
  for (const request of seen) {
    const header = JSON.stringify(request.headers).toLowerCase();
    assert.ok(!header.includes('authorization') && !header.includes(self.token) && !header.includes('cookie'), `forwarded credentials to ${request.path}`);
  }
  // A machine ID is looked up, never used as an address.
  assert.equal((await call('/api/fleet/127.0.0.1:1/simulators')).status, 404);
});
