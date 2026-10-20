import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
import { EventEmitter } from 'node:events';
import { startServer } from '../lib/server.js';
import { operationEvents } from '../lib/portal-http.js';
import { watchOperation } from '../lib/operation-client.js';
import { TOOLS } from '../lib/mcp.js';

const udid = 'AA123456-1234-1234-1234-123456789ABC';
const body = () => ({ requestId: crypto.randomUUID(), name: 'Preview', appPath: '/builds/Example.app', deviceType: 'type', runtime: 'runtime' });
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, hook, networkCapture, readOnlySimulator = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-http-test-'));
  let booted = false;
  const simulator = {
    inventory: async () => ({ devices: [{ udid, name: 'Example', slug: 'example', booted, state: booted ? 'Booted' : 'Shutdown', deviceType: { id: 'type', name: 'Phone' }, runtime: { id: 'runtime', name: 'iOS fixture' } }], deviceTypes: [{ id: 'type', name: 'Phone', family: 'iphone' }], runtimes: [{ id: 'runtime', name: 'iOS fixture', platform: 'iOS', version: '26.2', supportedDeviceTypes: ['type'] }] }),
    create: async () => udid, boot: async () => { booted = true; }, shutdown: async () => { booted = false; }, launch: async (_udid, bundleId) => ({ bundleId, pid: 42 }), invalidate() {},
  };
  if (readOnlySimulator) Object.freeze(simulator);
  const calls = [];
  const portalAdapter = {
    toolchain: async () => ({ developerDir: '/fixture/Xcode', xcode: 'fixture' }),
    storage: async () => ({ totalBytes: 100000000000, freeBytes: 5000000000, minFreeBytes: 20000000000, admissionAllowed: false, observedAt: new Date().toISOString() }),
    measureBuild: async () => ({ bytes: 200, entries: 2, present: true }),
    cleanupBlockers: async () => [],
    async perform(step) {
      calls.push(step); await hook?.(step);
      if (step === 'validating_build') return { toolchain: await this.toolchain() };
      if (step === 'staging_build') return { bundleId: 'example.App', digest: 'sha256:fixture-build' };
      if (step === 'validating') return { device: { type: { id: 'type' }, runtime: { id: 'runtime' } }, toolchain: await this.toolchain() };
      if (step === 'staging_app') return { bundleId: 'example.App', digest: 'sha256:fixture' };
      if (step === 'creating_simulator') return { udid };
      if (step === 'booting') { booted = true; return { state: 'Booted' }; }
      if (step === 'launching') return { pid: 42 };
      if (step === 'checking_stream') return { kind: 'encoded_h264_keyframe', clientDisplayed: false };
      return {};
    },
  };
  const token = crypto.randomBytes(24).toString('hex');
  const config = { token, port: 0, host: '127.0.0.1', tailscale: { httpsPort: 8530 }, sessionIdleSeconds: 90, lifecycle: { artifactRoots: ['/builds'] } };
  const server = await startServer({ port: 0, config, simulator, portalAdapter, portalDir: dir, tailnet: { identity: async () => null }, networkCapture, signals: false, log: () => {} });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  async function request(route, { method = 'GET', data, auth = true, headers = {}, signal } = {}) {
    return fetch(url + route, { method, signal, headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined });
  }
  async function client(method, route, data, opts = {}) {
    const r = await request(route, { method, data, signal: AbortSignal.timeout(opts.timeoutMs || 1000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return opts.raw ? r : r.json();
  }
  return { ...server, request, client, calls, token };
}

test('server starts with a read-only simulator adapter', async (t) => {
  const f = await fixture(t, undefined, undefined, true);
  const response = await f.request('/api/health');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('authenticated HTTP start persists immediately, survives observer disconnect, replays and polls identically', async (t) => {
  const gate = defer(), f = await fixture(t, (s) => s === 'booting' ? gate.promise : undefined);
  const payload = body();
  const response = await f.request('/api/portals', { method: 'POST', data: payload });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.operation.status, 'queued');
  const same = await (await f.request('/api/portals', { method: 'POST', data: payload })).json();
  assert.equal(same.operationId, accepted.operationId);
  const events = await f.request(accepted.eventsPath);
  const reader = events.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /event: progress/);
  await reader.cancel();
  gate.resolve();
  const observed = [];
  const result = await watchOperation(accepted.operationId, { request: f.client, timeoutMs: 5000, onEvent: (e) => observed.push(e) });
  assert.equal(result.status, 'succeeded');
  const snapshot = await (await f.request(accepted.statusPath)).json();
  assert.equal(snapshot.operation.sequence, observed.at(-1).sequence);
  assert.equal(f.calls.filter((s) => s === 'creating_simulator').length, 1);
  const portal = await (await f.request(`/api/portals/${accepted.portalId}`)).json();
  assert.equal(portal.portal.links.path, `/d/${udid}`);
  assert.equal(portal.observation.deviceState, 'Booted');
  assert.equal(portal.observation.clientDisplayed, null);
  assert.ok(!JSON.stringify([snapshot, portal, observed]).includes(f.token));
  const resumed = await f.request(`${accepted.eventsPath}?after=${snapshot.operation.sequence - 1}`);
  const text = await resumed.text();
  assert.equal((text.match(/event: progress/g) || []).length, 1);
});

test('Host, authentication, CSRF and privileged local-artifact handoff remain enforced', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/capabilities', { auth: false })).status, 401);
  const badHost = await new Promise((resolve, reject) => {
    http.get(`${f.localBase()}/api/health`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(badHost, 421);
  const cookie = crypto.createHmac('sha256', f.token).update('simportal-session-v1').digest('base64url');
  const cookies = { Cookie: `simportal_auth=${cookie}` };
  assert.equal((await f.request('/api/portals', { method: 'POST', data: body(), auth: false, headers: cookies })).status, 403);
  assert.equal((await f.request(`/api/operations/${crypto.randomUUID()}/cancel`, { method: 'POST', data: { requestId: crypto.randomUUID() }, auth: false, headers: { ...cookies, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/api/portals', { method: 'POST', data: { ...body(), requestId: 'not-a-uuid' } })).status, 400);
  assert.equal((await f.request('/api/operations/constructor')).status, 404);
  const capabilities = await (await f.request('/api/capabilities')).json();
  assert.equal(capabilities.toolchain.developerDir, '/fixture/Xcode');
  assert.equal(capabilities.lifecycle.scopedViewerGrants, false);
  assert.equal(capabilities.lifecycle.limits.minFreeBytes, 20_000_000_000);
});

test('legacy create with boot:true returns the fresh Booted snapshot', async (t) => {
  const f = await fixture(t);
  const r = await f.request('/api/devices', { method: 'POST', data: { name: 'Example', deviceType: 'type', runtime: 'runtime', boot: true } });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).device.state, 'Booted');
});

test('network routes preserve auth, exact UDID scope, server identity, and launch degradation', async (t) => {
  const calls = [];
  const network = {
    capability: () => ({ schemaVersion: 1, available: true }),
    status: () => ({ schemaVersion: 1, enabled: true, state: 'capturing', capabilities: { https: true, sse: true, http2: true }, limits: {} }),
    snapshot: (requested) => {
      calls.push(['snapshot', requested]);
      if (requested !== udid) throw Object.assign(new Error('Network capture requires an exact simulator UDID.'), { status: 400, code: 'exact_udid_required' });
      return { schemaVersion: 1, udid: requested, epoch: crypto.randomUUID(), state: 'capturing', latest: 0, next: 0, reset: false, hasMore: false, evicted: 0, events: [] };
    },
    retry: async (requested) => ({ schemaVersion: 1, enabled: true, udid: requested, state: 'capturing' }),
    beforeLaunch: async (requested) => ({ schemaVersion: 1, enabled: true, udid: requested, state: 'setup_required', reason: 'runtime_not_installed' }),
    confirmShutdown: async (requested) => { calls.push(['confirmShutdown', requested]); },
    start: async () => {}, close: async () => {},
  };
  const f = await fixture(t, undefined, network);
  assert.equal((await f.request('/api/network/status', { auth: false })).status, 401);
  const status = await (await f.request('/api/network/status')).json();
  assert.equal(status.serverId, f.portals.state.serverId);
  const response = await (await f.request(`/api/devices/${udid}/network?after=0&limit=999`)).json();
  assert.equal(response.serverId, f.portals.state.serverId);
  assert.equal(response.udid, udid);
  assert.equal((await f.request('/api/devices/example/network')).status, 400);
  assert.equal((await f.request(`/api/devices/${udid}/boot`, { method: 'POST', data: { wait: true, focus: false } })).status, 200);
  const launch = await (await f.request(`/api/devices/${udid}/launch`, { method: 'POST', data: { bundleId: 'example.App' } })).json();
  assert.equal(launch.networkCapture.state, 'setup_required');
  assert.equal((await f.request(`/api/devices/${udid}/shutdown`, { method: 'POST' })).status, 200);
  assert.deepEqual(calls, [['snapshot', udid], ['snapshot', 'example'], ['confirmShutdown', udid]]);
});

test('unknown event cursor gives reset, malformed cursor rejected, and watch timeout never cancels', async (t) => {
  const gate = defer(), f = await fixture(t, () => gate.promise);
  const { operationId, eventsPath } = await (await f.request('/api/portals', { method: 'POST', data: body() })).json();
  assert.equal((await f.request(`${eventsPath}?after=nope`)).status, 400);
  const response = await f.request(eventsPath, { headers: { 'Last-Event-ID': '999' } });
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: reset/);
  await reader.cancel();
  const watched = await watchOperation(operationId, { request: f.client, timeoutMs: 20 });
  assert.equal(watched.timedOut, true);
  assert.equal(f.portals.operation(operationId).cancelRequestedAt, null);
  gate.resolve();
});

test('slow subscribers are detached and can replay without affecting the worker', () => {
  const service = new EventEmitter();
  service.replay = () => ({ reset: false, snapshot: { status: 'running' }, events: [{ sequence: 1 }] });
  const res = new EventEmitter();
  res.writeHead = () => {}; res.write = () => false; res.end = () => { res.ended = true; }; res.writableLength = 0;
  operationEvents(service, 'id', 0, {}, res);
  assert.equal(res.ended, true);
  assert.equal(service.listenerCount('event'), 0);
});

test('observer callback errors propagate instead of replaying duplicate events', async (t) => {
  const f = await fixture(t);
  const accepted = await (await f.request('/api/portals', { method: 'POST', data: body() })).json();
  let calls = 0;
  await assert.rejects(watchOperation(accepted.operationId, { request: f.client, timeoutMs: 1000, onEvent: () => { calls++; throw new TypeError('observer failed'); } }), /observer failed/);
  assert.equal(calls, 1);
  assert.equal(f.portals.operation(accepted.operationId).cancelRequestedAt, null);
});

test('build registration routes, strict scope filters, CLI and MCP share the same catalog', async (t) => {
  const f = await fixture(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-build-client-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: f.port, token: f.token }), { mode: 0o600 });
  const cli = path.resolve('bin/simportal.js');
  const env = { ...process.env, SIMPORTAL_HOME: home, SIMPORTAL_PORT: String(f.port) };
  const buildId = crypto.randomUUID(), requestId = crypto.randomUUID();
  const args = [cli, 'build', 'register', '--build-id', buildId, '--request-id', requestId, '--app', '/builds/Example.app', '--name', 'Checkpoint', '--project', 'project-a', '--feature', 'feature-a', '--session', 'session-a', '--checkpoint', 'before-refactor', '--label', 'Before refactor', '--json'];
  const accepted = JSON.parse((await exec(process.execPath, args, { env, timeout: 10000 })).stdout);
  assert.equal(accepted.buildId, buildId); assert.equal(accepted.portalId, null);
  assert.equal((await watchOperation(accepted.operationId, { request: f.client, timeoutMs: 1000 })).status, 'succeeded');
  const replay = JSON.parse((await exec(process.execPath, args, { env, timeout: 10000 })).stdout);
  assert.equal(replay.operationId, accepted.operationId);
  assert.equal(f.calls.filter((s) => s === 'staging_build').length, 1);
  const listing = JSON.parse((await exec(process.execPath, [cli, 'build', 'list', '--feature', 'feature-a', '--json'], { env, timeout: 10000 })).stdout);
  assert.equal(listing.builds[0].id, buildId);
  assert.equal((await (await f.request('/api/builds?featureId=other')).json()).builds.length, 0);
  assert.equal((await f.request('/api/builds?feature=typo')).status, 400);
  const cookie = crypto.createHmac('sha256', f.token).update('simportal-session-v1').digest('base64url');
  assert.equal((await f.request('/api/builds', { method: 'POST', auth: false, headers: { Cookie: `simportal_auth=${cookie}` }, data: {} })).status, 403);
  const preview = JSON.parse((await exec(process.execPath, [cli, 'portal', 'start', '--build-id', buildId, '--request-id', crypto.randomUUID(), '--name', 'Preview', '--type', 'type', '--runtime', 'runtime', '--json'], { env, timeout: 10000 })).stdout);
  assert.equal(preview.portal.buildId, buildId);
  assert.equal(preview.portal.scope.featureId, 'feature-a');
  const child = execFile(process.execPath, [cli, 'mcp'], { env, timeout: 10000 });
  const result = new Promise((resolve, reject) => {
    let out = ''; child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject); child.on('exit', (code) => code === 0 ? resolve(out) : reject(new Error('MCP child failed')));
  });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_build', arguments: { build_id: buildId } } }) + '\n');
  const rpc = JSON.parse((await result).trim());
  assert.equal(JSON.parse(rpc.result.content[0].text).build.id, buildId);
  const storage = JSON.parse((await exec(process.execPath, [cli, 'storage', '--json'], { env, timeout: 10000 })).stdout);
  assert.equal(storage.builds[0].id, buildId);
  const deletionArgs = [cli, 'build', 'delete', buildId, '--request-id', crypto.randomUUID(), '--digest', 'sha256:fixture-build', '--json'];
  await assert.rejects(exec(process.execPath, [...deletionArgs, '--confirm=false'], { env, timeout: 10000 }), (e) => e.code === 1);
  await assert.rejects(exec(process.execPath, [...deletionArgs, '--confirm', 'false'], { env, timeout: 10000 }), (e) => e.code === 1);
  const cleanup = JSON.parse((await exec(process.execPath, [...deletionArgs, '--confirm'], { env, timeout: 10000 })).stdout);
  assert.equal(cleanup.buildId, buildId);
  assert.equal((await watchOperation(cleanup.operationId, { request: f.client, timeoutMs: 2000 })).status, 'succeeded');
  assert.equal(f.calls.filter((s) => s === 'deleting_build').length, 1);
  const cap = await (await f.request('/api/capabilities')).json();
  assert.deepEqual(cap.buildCatalog.handoff.artifactRoots, ['/builds']);
  assert.equal(cap.buildCatalog.registrationCreatesSimulator, false);
});

test('storage and confirmed cleanup support authenticated browsers without relaxing CSRF or handoff rules', async (t) => {
  const f = await fixture(t);
  const buildId = crypto.randomUUID();
  const registration = await (await f.request('/api/builds', { method: 'POST', data: { requestId: crypto.randomUUID(), buildId, name: 'Cleanup checkpoint', appPath: '/builds/App.app', scope: { projectId: 'project', featureId: 'feature', sessionId: 'session', checkpointId: 'checkpoint' } } })).json();
  await watchOperation(registration.operationId, { request: f.client, timeoutMs: 2000 });
  const cookie = crypto.createHmac('sha256', f.token).update('simportal-session-v1').digest('base64url');
  const headers = { Cookie: `simportal_auth=${cookie}`, Origin: f.localBase() };
  assert.equal((await f.request('/api/storage', { auth: false })).status, 401);
  const report = await (await f.request('/api/storage', { auth: false, headers })).json();
  assert.equal(report.builds[0].id, buildId); assert.equal(report.disk.admissionAllowed, false);
  const route = `/api/builds/${buildId}/delete`;
  const body = { requestId: crypto.randomUUID(), expectedDigest: 'sha256:fixture-build', confirm: true };
  assert.equal((await f.request(route, { method: 'POST', data: body, auth: false })).status, 401);
  assert.equal((await f.request(route, { method: 'POST', data: body, auth: false, headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request(route, { method: 'POST', data: { ...body, confirm: false }, auth: false, headers })).status, 400);
  const deleted = await (await f.request(route, { method: 'POST', data: body, auth: false, headers })).json();
  assert.equal((await watchOperation(deleted.operationId, { request: f.client, timeoutMs: 2000 })).status, 'succeeded');
  assert.equal((await (await f.request(`/api/builds/${buildId}`)).json()).build.status, 'deleted');
  assert.equal((await (await f.request(route, { method: 'POST', data: body, auth: false, headers })).json()).operationId, deleted.operationId);
  assert.equal(f.calls.filter((s) => s === 'deleting_build').length, 1);
  assert.equal(f.calls.includes('creating_simulator'), false);
});

test('MCP advertises complete durable lifecycle tools with required request IDs', () => {
  for (const name of ['get_capabilities', 'get_storage', 'delete_build', 'register_build', 'list_builds', 'get_build', 'start_portal', 'get_portal', 'list_portals', 'get_operation', 'cancel_operation', 'stop_portal']) assert.ok(TOOLS.find((t) => t.name === name));
  for (const name of ['start_portal', 'cancel_operation', 'stop_portal']) assert.ok(TOOLS.find((t) => t.name === name).inputSchema.required.includes('request_id'));
});
