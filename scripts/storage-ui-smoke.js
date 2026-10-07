#!/usr/bin/env node
// Opt-in real-browser check with synthetic app files, an isolated ledger/server and
// Chrome profile. No native simulator commands, downloads or existing-build deletion.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-storage-ui-'));
process.env.SIMPORTAL_HOME = path.join(root, 'home');
const { startServer } = await import('../lib/server.js');
const { createPortalAdapter } = await import('../lib/portal-runtime.js');
const dir = path.join(root, 'ledger'), intake = path.join(root, 'Input.app');
fs.mkdirSync(intake); fs.writeFileSync(path.join(intake, 'keep'), 'Original output is not a cleanup target');
const token = crypto.randomBytes(24).toString('hex'), uuid = () => crypto.randomUUID();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label) {
  for (let n = 0; n < 300; n++) { if (await fn()) return; await wait(50); }
  throw new Error(`Timed out: ${label}`);
}
const device = { udid: uuid(), name: 'Synthetic active preview', state: 'Booted', booted: true, deviceType: { id: 'type', name: 'Phone' }, runtime: { id: 'runtime', name: 'iOS fixture' } };
const simulator = { inventory: async () => ({ devices: [device], deviceTypes: [], runtimes: [] }) };
const runtime = createPortalAdapter({ sim: simulator, sessions: {}, dir, settings: {} });
const adapter = {
  ...runtime,
  toolchain: async () => ({ xcode: 'synthetic-browser-fixture' }),
  storage: async () => ({ totalBytes: 1000000000000, usedOrReservedBytes: 995000000000, freeBytes: 5000000000, minFreeBytes: 20000000000, admissionAllowed: false, observedAt: new Date().toISOString() }),
  async perform(step, context) {
    if (step === 'validating_build') return { toolchain: await this.toolchain() };
    if (step === 'staging_build') {
      const app = path.join(dir, 'artifacts/builds', context.build.id, 'App.app');
      fs.mkdirSync(app, { recursive: true }); fs.writeFileSync(path.join(app, 'Example'), Buffer.alloc(4096, 'x'));
      return { digest: 'sha256:browser-fixture', bytes: 4096 };
    }
    if (step === 'deleting_build') return runtime.perform(step, context);
    throw new Error(`Unexpected native step: ${step}`);
  },
};
let server, chrome, socket;
const results = [];
try {
  server = await startServer({ port: 0, config: { token, port: 0, host: '127.0.0.1', tailscale: { httpsPort: 8530 }, lifecycle: { artifactRoots: [root] } }, simulator, portalAdapter: adapter, portalDir: dir, tailnet: { identity: async () => null }, signals: false, log: () => {} });
  const base = `http://127.0.0.1:${server.port}`;
  async function register(name, days) {
    const buildId = uuid();
    const accepted = server.portals.registerBuild({ requestId: uuid(), buildId, name, appPath: intake, scope: { projectId: 'sample-project', featureId: 'sample-feature', sessionId: 'sample-session', checkpointId: buildId, checkpointLabel: name } });
    await until(() => server.portals.operation(accepted.operationId).status === 'succeeded', 'registration');
    server.portals.transaction((s) => { s.builds[buildId].createdAt = new Date(Date.now() - days * 86400000).toISOString(); });
    return buildId;
  }
  const old = await register('Before refactor', 17);
  const recent = await register('New checkpoint <img src=x onerror=alert(1)>', 1);
  const protectedId = await register('Active preview build', 20);
  server.portals.transaction((s) => {
    const portalId = uuid(), opId = uuid();
    s.portals[portalId] = { id: portalId, buildId: protectedId, name: device.name, udid: device.udid, operationId: opId, status: 'ready', owned: true, source: {} };
    s.operations[opId] = { id: opId, portalId, buildId: protectedId, kind: 'start', status: 'succeeded', steps: [], events: [] };
  });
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
  let sequence = 0, dialog = null, dropDeleteResponse = false;
  const requests = new Map(), exceptions = [];
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const waiter = requests.get(msg.id); requests.delete(msg.id);
      if (msg.error) waiter?.reject(new Error(msg.error.message)); else waiter?.resolve(msg.result);
    }
    if (msg.method === 'Fetch.requestPaused') {
      const drop = dropDeleteResponse && msg.params.responseStatusCode === 202;
      if (drop) dropDeleteResponse = false;
      call(drop ? 'Fetch.failRequest' : 'Fetch.continueResponse', { requestId: msg.params.requestId, ...(drop ? { errorReason: 'Aborted' } : {}) }).catch(() => {});
    }
    if (msg.method === 'Page.javascriptDialogOpening') dialog = msg.params;
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.text);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence; requests.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result?.value;
  };
  await call('Page.enable'); await call('Runtime.enable'); await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['*fonts.googleapis.com*', '*fonts.gstatic.com*'] });
  await call('Network.setCookie', { name: 'simportal_auth', value: crypto.createHmac('sha256', token).update('simportal-session-v1').digest('base64url'), url: base, httpOnly: true, sameSite: 'Strict' });
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: base + '/storage' });
  await until(() => evaluate(`!!document.querySelector('[data-build-id="${old}"]')`), 'storage cards');
  assert.equal(await evaluate(`document.querySelector('[data-build-id="${old}"]').closest('section').querySelector('h2').textContent`), 'Potential cleanup · 14+ days old');
  assert.equal(await evaluate(`document.querySelector('[data-build-id="${recent}"]').closest('section').querySelector('h2').textContent`), 'Recent builds');
  assert.equal(await evaluate(`document.querySelector('[data-build-id="${protectedId}"] button.danger').disabled`), true);
  assert.equal(await evaluate(`document.querySelector('[data-build-id="${recent}"] img') === null`), true);
  assert.match(await evaluate('document.body.innerText'), /5.00 GB/);
  assert.equal(await evaluate(`Array.from(document.querySelector('main').childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim() === 'null')`), false);
  results.push('disk metrics, low-space floor, separate 14-day group, in-use protection and escaped metadata');
  dialog = null;
  const dismissClick = evaluate(`document.querySelector('[data-build-id="${old}"] button.danger').click()`);
  await until(() => dialog, 'confirmation');
  assert.match(dialog.message, /simulator devices\/app data/); assert.ok(dialog.message.includes(old));
  await call('Page.handleJavaScriptDialog', { accept: false }); await dismissClick;
  assert.equal(server.portals.build(old).status, 'ready');
  assert.equal(Object.values(server.portals.state.operations).filter((o) => o.kind === 'delete_build').length, 0);
  results.push('dismissed confirmation submits no mutation');
  const evidence = process.env.SIMPORTAL_UI_EVIDENCE;
  if (evidence) {
    fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
    const image = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(evidence, 'desktop.png'), Buffer.from(image.data, 'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  if (evidence) {
    const image = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(evidence, 'mobile.png'), Buffer.from(image.data, 'base64'));
  }
  results.push('mobile viewport has no horizontal overflow');
  dialog = null;
  dropDeleteResponse = true;
  await call('Fetch.enable', { patterns: [{ urlPattern: '*/api/builds/*/delete', requestStage: 'Response' }] });
  const acceptClick = evaluate(`document.querySelector('[data-build-id="${old}"] button.danger').click()`);
  await until(() => dialog, 'second confirmation'); await call('Page.handleJavaScriptDialog', { accept: true }); await acceptClick;
  await until(() => server.portals.build(old).status === 'deleted', 'actual synthetic artifact deletion');
  await until(() => evaluate(`document.body.innerText.includes('Resolve saved request')`), 'lost-response retry entry');
  await call('Fetch.disable');
  await call('Page.reload');
  await until(() => evaluate(`document.body.innerText.includes('Resolve saved request')`), 'retry receipt retained after reload');
  await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Resolve saved request').click()`);
  await until(() => evaluate(`!document.querySelector('.storage-pending')`), 'same-request replay settled');
  assert.equal(Object.values(server.portals.state.operations).filter((o) => o.kind === 'delete_build').length, 1);
  results.push('lost 202 response survives reload and resolves with the same request without another deletion');
  await until(() => evaluate(`!document.querySelector('[data-build-id="${old}"]')`), 'updated UI');
  assert.equal(fs.existsSync(path.join(dir, 'artifacts/builds', old)), false);
  assert.equal(fs.existsSync(path.join(intake, 'keep')), true);
  assert.equal(server.portals.build(recent).status, 'ready'); assert.equal(server.portals.build(protectedId).status, 'ready');
  assert.deepEqual(exceptions, []);
  results.push('confirmed deletion removes only selected synthetic copy; input, other builds and history retained');
  await call('Browser.close').catch(() => {});
  console.log(JSON.stringify({ ok: true, checks: results, evidence: evidence || null }, null, 2));
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGTERM');
    await Promise.race([new Promise((r) => chrome.once('exit', r)), wait(3000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
  }
  server?.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
