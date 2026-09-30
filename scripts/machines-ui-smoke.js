#!/usr/bin/env node
// Opt-in real-browser check of the Machines page: two isolated servers with synthetic device
// lists (this Mac and a peer reached through a stand-in for its `tailscale serve`), an isolated
// Chrome profile, and no simulator commands. Deletions only remove synthetic list entries.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-machines-ui-'));
process.env.SIMPORTAL_HOME = path.join(root, 'home');
const { startServer } = await import('../lib/server.js');
const { createFleet } = await import('../lib/fleet.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label) {
  for (let n = 0; n < 300; n++) { if (await fn()) return; await wait(50); }
  throw new Error(`Timed out: ${label}`);
}
const OWNER = 'owner@example.com';
const day = 86_400_000;
const ago = (days) => new Date(Date.now() - days * day).toISOString();
let serial = 0;
const device = (name, { family = 'iphone', type = 'iPhone 17 Pro', os = 'iOS 26.2', state = 'Shutdown', used = 20, created = 60, gb = 2.4, available = true } = {}) => ({
  udid: crypto.randomUUID().toUpperCase(), name, state, available, availabilityError: available ? null : 'runtime profile not found',
  runtime: { id: `rt-${os}`, name: os, platform: os.split(' ')[0], version: os.split(' ')[1] || '' }, deviceType: { id: `type-${type}`, name: type }, family,
  dataBytes: Math.round(gb * 1e9) + serial++, logBytes: null, lastUsedAt: used === null ? null : ago(used), createdAt: ago(created),
});
const selfDevices = [
  device('Checkout QA', { used: 23 }), device('Onboarding iPad', { family: 'ipad', type: 'iPad Pro 11-inch (M5)', used: 41, gb: 3.6 }),
  device('Receipts · Round 1', { used: 9, gb: 1.9 }), device('Old runtime phone', { os: 'iOS 17.5', available: false, used: 200, gb: 0.8 }),
  device('Release candidate <img src=x onerror=alert(1)>', { used: 2 }), device('Nightly smoke', { state: 'Booted', used: 0, gb: 3.1 }),
  device('Apple TV', { family: 'other', type: 'Apple TV 4K (3rd generation)', os: 'tvOS 26.2', used: null, created: 3, gb: 0.02 }),
];
const peerDevices = [
  device('Feature · Round 2: export sheet [7b0c]', { used: 12, gb: 2.2 }), device('Payments QA', { used: 33, gb: 2.9 }),
  device('Accessibility audit', { used: 1, gb: 2.6 }), device('iPhone 17', { used: null, created: 18, gb: 0.02 }),
];
function simulator(devices) {
  return {
    run: async () => Buffer.from('/fixture/Xcode'),
    inventory: async () => ({ devices: [], deviceTypes: [], runtimes: [] }),
    invalidate() {},
    deviceRecords: async () => devices.map((d) => ({ ...d })),
    async deleteDevice(udid) { await wait(150); devices.splice(devices.findIndex((d) => d.udid === udid), 1); },
  };
}
const disk = (free) => ({ storage: async () => ({ totalBytes: 994_662_584_320, usedOrReservedBytes: 994_662_584_320 - free, freeBytes: free, minFreeBytes: 20_000_000_000, admissionAllowed: free >= 20_000_000_000, observedAt: new Date().toISOString() }) });

async function machine(name, dnsName, devices, free, fleet) {
  const token = crypto.randomBytes(24).toString('hex');
  const dir = path.join(root, name);
  const tailnet = { identity: async () => ({ dnsName, hostName: name === 'self' ? 'atlas' : 'buildmac', ownerLogin: OWNER, online: true }), serveState: async () => ({ configured: true, persistent: true }) };
  const config = { token, port: 0, host: '127.0.0.1', tailscale: { httpsPort: 8531, trustIdentityHeaders: true, allowedLogins: [] }, sessionIdleSeconds: 90, lifecycle: { artifactRoots: [] }, fleet: { discover: false } };
  const server = await startServer({ port: 0, config, simulator: simulator(devices), portalDir: dir, tailnet, fleet, signals: false, log: () => {} });
  // Synthetic disk figures instead of this host's volume.
  Object.assign(server.portals.adapter, disk(free));
  return { server, token };
}

let peer, self, chrome, socket;
const results = [];
try {
  peer = await machine('peer', 'buildmac.example.ts.net', peerDevices, 12_400_000_000);
  const serve = (url, init = {}) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: '127.0.0.1', port: peer.server.port, path: u.pathname, method: init.method || 'GET', headers: { ...(init.headers || {}), Host: `${u.hostname}:${u.port}`, 'Tailscale-User-Login': OWNER } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject); req.end(init.body);
  });
  const status = { Self: { DNSName: 'atlas.example.ts.net.', UserID: 1 }, Peer: { a: { HostName: 'buildmac', DNSName: 'buildmac.example.ts.net.', OS: 'macOS', Online: true, UserID: 1 } } };
  const fleet = createFleet({ config: { tailscale: { httpsPort: 8531 } }, tailnet: { status: async () => status }, identity: () => ({ dnsName: 'atlas.example.ts.net' }), file: path.join(root, 'fleet.json'), fetchImpl: serve });
  self = await machine('self', 'atlas.example.ts.net', selfDevices, 4_600_000_000, fleet);
  // Remember an offline Mac, as discovery would after seeing it earlier.
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ version: 1, machines: { 'work.example.ts.net': { name: 'work', url: 'https://work.example.ts.net:8531', lastSeenAt: ago(2) } } }));
  const base = `http://127.0.0.1:${self.server.port}`;

  const profile = path.join(root, 'chrome');
  const executable = process.env.SIMPORTAL_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.ok(fs.existsSync(executable), 'Provide SIMPORTAL_TEST_CHROME for an installed Chrome/Chromium; this script installs nothing');
  chrome = spawn(executable, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-extensions', '--use-mock-keychain', '--password-store=basic', '--disk-cache-size=1', 'about:blank'], { stdio: 'ignore' });
  chrome.on('error', () => {});
  await until(() => fs.existsSync(path.join(profile, 'DevToolsActivePort')), 'browser startup');
  const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0, dialog = null, dropDelete = false;
  const pendingCalls = new Map(), exceptions = [];
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) { const w = pendingCalls.get(msg.id); pendingCalls.delete(msg.id); if (msg.error) w?.reject(new Error(msg.error.message)); else w?.resolve(msg.result); }
    if (msg.method === 'Fetch.requestPaused') {
      const drop = dropDelete && msg.params.responseStatusCode === 202;
      if (drop) dropDelete = false;
      call(drop ? 'Fetch.failRequest' : 'Fetch.continueResponse', { requestId: msg.params.requestId, ...(drop ? { errorReason: 'Aborted' } : {}) }).catch(() => {});
    }
    if (msg.method === 'Page.javascriptDialogOpening') dialog = msg.params;
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++sequence; pendingCalls.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  const evidence = process.env.SIMPORTAL_UI_EVIDENCE;
  const shot = async (name) => {
    if (!evidence) return;
    fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
    const image = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(evidence, `${name}.png`), Buffer.from(image.data, 'base64'));
  };
  await call('Page.enable'); await call('Runtime.enable'); await call('Network.enable');
  await call('Network.setCookie', { name: 'simportal_auth', value: crypto.createHmac('sha256', self.token).update('simportal-session-v1').digest('base64url'), url: base, httpOnly: true, sameSite: 'Strict' });
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: base + '/machines' });
  const row = (name) => `[...document.querySelectorAll('.sim-row')].find(r => r.querySelector('.name').textContent === ${JSON.stringify(name)})`;
  await until(() => evaluate(`!!document.querySelector('[data-machine="buildmac.example.ts.net"] .sim-row')`), 'peer simulators');
  await until(() => evaluate(`!!document.querySelector('[data-machine="self"] .sim-row')`), 'this Mac simulators');
  const text = await evaluate('document.body.innerText');
  assert.match(text, /Machines & simulators/);
  assert.match(text, /This Mac/);
  assert.match(text, /buildmac\.example\.ts\.net/);
  assert.match(text, /Offline\. Last seen 2 days ago/);
  assert.match(text, /Below the 20\.0 GB free-space floor/);
  assert.equal(await evaluate(`${row('Checkout QA')}.closest('.sim-group').querySelector('h3').textContent.startsWith('Stale')`), true);
  assert.equal(await evaluate(`${row('Old runtime phone')}.closest('.sim-group').querySelector('h3').textContent.startsWith('Stale')`), true, 'unavailable runtime counts as stale');
  assert.equal(await evaluate(`${row('Nightly smoke')}.querySelector('button').disabled`), true, 'booted simulators cannot be deleted');
  assert.equal(await evaluate(`${row('Nightly smoke')}.closest('details') !== null`), true, 'in-use simulators sit in the collapsed group');
  assert.equal(await evaluate(`document.querySelector('.sim-row img') === null`), true, 'names are text, never markup');
  assert.equal(await evaluate(`[...document.querySelector('main').childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim())`), false, 'no stray text such as "null"');
  assert.match(await evaluate(`document.querySelector('[data-machine="self"] h2').textContent`), /^atlas$/);
  results.push('this Mac, a peer and an offline Mac render; stale, unavailable, booted and low-disk states are distinct');
  for (const scheme of ['light', 'dark']) {
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    await wait(100);
    await shot(`machines-desktop-${scheme}`);
  }
  await call('Emulation.setEmulatedMedia', { features: [] });

  // Dismissing the confirmation deletes nothing.
  dialog = null;
  const dismissed = evaluate(`${row('Payments QA')}.querySelector('button').click()`);
  await until(() => dialog, 'confirmation');
  assert.match(dialog.message, /Permanently delete “Payments QA” on buildmac\?/);
  assert.match(dialog.message, /cannot be undone/);
  await call('Page.handleJavaScriptDialog', { accept: false }); await dismissed;
  assert.equal(peerDevices.length, 4);
  results.push('a dismissed confirmation deletes nothing');

  // A lost 202 is resolved by resending the same saved request: one deletion on the peer.
  dropDelete = true;
  await call('Fetch.enable', { patterns: [{ urlPattern: '*/simulators/*/delete', requestStage: 'Response' }] });
  dialog = null;
  const accepted = evaluate(`${row('Payments QA')}.querySelector('button').click()`);
  await until(() => dialog, 'second confirmation'); await call('Page.handleJavaScriptDialog', { accept: true }); await accepted;
  await until(() => peerDevices.every((d) => d.name !== 'Payments QA'), 'peer deletion');
  await until(() => evaluate(`document.body.innerText.includes('Resolve saved request')`), 'saved request after a lost response');
  await call('Fetch.disable');
  await call('Page.reload');
  await until(() => evaluate(`document.body.innerText.includes('Resolve saved request')`), 'saved request survives reload');
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Resolve saved request').click()`);
  await until(() => evaluate(`!document.querySelector('.storage-pending')`), 'replay settled');
  const peerOps = Object.values(peer.server.portals.state.operations).filter((o) => o.kind === 'delete_simulator');
  assert.equal(peerOps.length, 1);
  assert.equal(peerOps[0].status, 'succeeded');
  results.push('a lost response survives reload and resolves with the same request, deleting once');

  // Delete every stale simulator on this Mac in one confirmed pass.
  await until(() => evaluate(`!!document.querySelector('[data-machine="self"] [data-control^="stale-"]')`), 'bulk action');
  dialog = null;
  const bulk = evaluate(`document.querySelector('[data-machine="self"] [data-control^="stale-"]').click()`);
  await until(() => dialog, 'bulk confirmation');
  assert.match(dialog.message, /Permanently delete 4 stale simulators on /);
  await call('Page.handleJavaScriptDialog', { accept: true }); await bulk;
  await until(() => selfDevices.length === 3, 'bulk deletion');
  assert.deepEqual(selfDevices.map((d) => d.name).sort(), ['Apple TV', 'Nightly smoke', 'Release candidate <img src=x onerror=alert(1)>']);
  await until(() => evaluate(`document.querySelector('[data-machine="self"]').innerText.includes('Nothing stale here.')`), 'updated list');
  const toasts = await evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent)`);
  assert.deepEqual(toasts.filter((t) => t.includes('on atlas')), ['Deleted 4 of 4 stale simulators on atlas, about 8.70 GB.'], 'one summary for a batch, not a toast per simulator');
  results.push('bulk deletion removes exactly the confirmed stale simulators, keeps booted and recent ones and reports once');
  await shot('machines-after');

  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await wait(150);
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await shot('machines-mobile');
  results.push('mobile viewport has no horizontal overflow');
  assert.deepEqual(exceptions, []);
  await call('Browser.close').catch(() => {});
  console.log(JSON.stringify({ ok: true, checks: results, evidence: evidence || null }, null, 2));
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGTERM');
    await Promise.race([new Promise((r) => chrome.once('exit', r)), wait(3000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
  }
  self?.server.close(); peer?.server.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
