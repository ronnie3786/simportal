import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Isolate config/state before any module reads SIMPORTAL_HOME.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-simulators-home-'));
process.env.SIMPORTAL_HOME = home;
const { PortalService, TERMINAL } = await import('../lib/portals.js');
const { createPortalAdapter } = await import('../lib/portal-runtime.js');
const { simulatorRow, sortRows, totals, STALE_DAYS } = await import('../lib/simulator-storage.js');
const { recordsFromListing } = await import('../lib/simctl.js');
const { startServer } = await import('../lib/server.js');
const { loadState, saveState } = await import('../lib/config.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-09-30T12:00:00Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const udidA = 'AAAAAAAA-1111-4111-8111-111111111111';
const udidB = 'BBBBBBBB-2222-4222-8222-222222222222';
const record = (overrides = {}) => ({ udid: udidA, name: 'Old QA', state: 'Shutdown', available: true, availabilityError: null, runtime: { id: 'rt', name: 'iOS 26.2', platform: 'iOS', version: '26.2' }, deviceType: { id: 'type', name: 'iPhone 17 Pro' }, family: 'iphone', dataBytes: 2_000_000_000, logBytes: null, lastUsedAt: iso(20), createdAt: iso(40), ...overrides });
const tick = () => new Promise((r) => setImmediate(r));
async function settled(service, id) {
  for (let i = 0; i < 1000; i++) { const op = service.operation(id); if (TERMINAL.has(op.status)) return op; await tick(); }
  throw new Error('operation did not settle');
}

test('staleness uses last use, falls back to creation, and never marks in-use, pinned or booted devices', () => {
  const row = (r, opts = {}) => simulatorRow(record(r), { now: NOW, ...opts });
  assert.equal(STALE_DAYS, 7);
  assert.deepEqual([row({}).stale, row({}).staleReason, row({}).idleDays], [true, 'unused', 20]);
  assert.equal(row({ lastUsedAt: iso(3) }).stale, false);
  assert.equal(row({ lastUsedAt: null, createdAt: iso(9) }).stale, true, 'never used, created 9 days ago');
  assert.equal(row({ lastUsedAt: null, createdAt: iso(2) }).stale, false);
  // SimPortal's own recent use counts as use.
  assert.equal(row({}, { state: { recent: { [udidA]: NOW - 1 * DAY } } }).stale, false);
  assert.equal(row({}, { state: { pinned: [udidA] } }).stale, false);
  const booted = row({ state: 'Booted' });
  assert.equal(booted.stale, false); assert.equal(booted.deletable, false);
  assert.match(booted.blockers[0], /Booted\. Shut it down first/);
  const streaming = row({}, { session: { info: {}, viewers: new Set([{ probe: false }]) } });
  assert.equal(streaming.deletable, false); assert.equal(streaming.viewers, 1);
  assert.equal(row({}, { ledgerReasons: ['Preview X has an operation in progress.'] }).stale, false);
  // Named on purpose: aliased and focused devices are never suggested.
  assert.equal(row({}, { state: { aliases: { checkout: udidA } } }).stale, false);
  assert.equal(row({}, { state: { focus: udidA } }).stale, false);
  // Booted 20 days ago but seen running by SimPortal yesterday: in use, not stale.
  const seen = row({}, { state: { lastSeenBooted: { [udidA]: NOW - 1 * DAY } } });
  assert.deepEqual([seen.stale, seen.idleDays], [false, 1]);
  // A runtime that is only unmounted can come back: the idle rule applies to it too.
  assert.equal(row({ available: false, availabilityError: 'runtime profile not found', lastUsedAt: iso(1) }).stale, false);
  const unusable = row({ available: false, availabilityError: 'runtime profile not found' });
  assert.deepEqual([unusable.stale, unusable.staleReason], [true, 'unavailable']);
  const rows = sortRows([row({ udid: udidB, name: 'Recent', lastUsedAt: iso(1) }), row({ name: 'Older', lastUsedAt: iso(30) }), row({ udid: 'CCCCCCCC-3333-4333-8333-333333333333', name: 'Old', lastUsedAt: iso(10) })]);
  assert.deepEqual(rows.map((r) => r.name), ['Older', 'Old', 'Recent']);
  assert.deepEqual(totals(rows), { count: 3, bytes: 6_000_000_000, bootedCount: 0, staleCount: 2, staleBytes: 4_000_000_000, sizesComplete: true });
});

test('both CoreSimulator spellings of the last boot are read, so the reviewed-use check never compares nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-device-set-'));
  const listing = (device) => ({ devicetypes: [{ identifier: 'type', name: 'iPhone 17 Pro', productFamily: 'iPhone' }], runtimes: [{ identifier: 'rt', name: 'iOS 26.2', platform: 'iOS', version: '26.2' }], devices: { rt: [{ udid: udidA, name: 'QA', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'type', dataPathSize: 5, ...device }] } });
  fs.mkdirSync(path.join(dir, udidA));
  try {
    // Xcode 26.2's CoreSimulator: lastBootedAt. Newer: lastUsedAt.
    const [older] = await recordsFromListing(listing({ lastBootedAt: '2026-09-29T18:00:00Z' }), { deviceSet: dir });
    const [newer] = await recordsFromListing(listing({ lastUsedAt: '2026-09-29T19:00:00Z' }), { deviceSet: dir });
    assert.equal(older.lastUsedAt, '2026-09-29T18:00:00Z');
    assert.equal(newer.lastUsedAt, '2026-09-29T19:00:00Z');
    assert.ok(older.createdAt, 'the device directory birth time is read from the exact UDID');
    assert.equal(older.family, 'iphone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function ledger(t, { devices, perform, blockers } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-simulator-ledger-'));
  const list = devices || [record()];
  const calls = [];
  const adapter = {
    simulator: async (udid) => list.find((d) => d.udid === udid) || null,
    simulatorBlockers: async (r) => blockers?.(r) || (r.state === 'Shutdown' ? [] : [`${r.name} is ${r.state}. Shut it down first.`]),
    async perform(step, context) {
      calls.push(step);
      const result = await perform?.(step, context);
      if (result) return result;
      if (step === 'deleting_simulator') { list.splice(list.findIndex((d) => d.udid === context.payload.udid), 1); return { udid: context.payload.udid, removed: true, alreadyAbsent: false, observedBytesBefore: 1 }; }
      return {};
    },
  };
  let service = new PortalService({ dir, adapter });
  service.start();
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, list, calls, adapter, get service() { return service; }, restart() { service.close(); service = new PortalService({ dir, adapter }); service.start(); return service; } };
}
const confirm = (overrides = {}) => ({ requestId: crypto.randomUUID(), expectedLastUsedAt: iso(20), confirm: true, ...overrides });

test('deletion needs explicit confirmation of the reviewed device, replays exactly and bumps the ledger only when used', async (t) => {
  const f = ledger(t, { devices: [record({ lastUsedAt: '2026-09-10T12:00:00Z' })] });
  const body = confirm({ expectedLastUsedAt: '2026-09-10T12:00:00Z' });
  assert.equal(f.service.state.version, 3, 'no simulator record yet, so older servers can still open the ledger');
  await assert.rejects(f.service.deleteSimulator(udidA, { ...body, confirm: 'yes' }), { code: 'invalid_request' });
  await assert.rejects(f.service.deleteSimulator(udidA, { ...body, expectedLastUsedAt: undefined }), { code: 'invalid_request' });
  await assert.rejects(f.service.deleteSimulator('../etc', body), { code: 'invalid_request' });
  await assert.rejects(f.service.deleteSimulator(udidB, body), { code: 'not_found' });
  await assert.rejects(f.service.deleteSimulator(udidA, { ...body, expectedLastUsedAt: '2026-09-29T00:00:00Z' }), { code: 'simulator_changed' });
  const accepted = await f.service.deleteSimulator(udidA.toLowerCase(), body);
  assert.equal(accepted.simulator.udid, udidA);
  assert.equal(accepted.operation.kind, 'delete_simulator');
  assert.equal(accepted.operation.resources.udid, udidA);
  assert.equal(f.service.state.version, 4);
  const replay = await f.service.deleteSimulator(udidA, body);
  assert.deepEqual([replay.replayed, replay.operationId], [true, accepted.operationId]);
  await assert.rejects(f.service.deleteSimulator(udidA, { ...body, expectedLastUsedAt: null }), { code: 'request_conflict' });
  const done = await settled(f.service, accepted.operationId);
  assert.equal(done.status, 'succeeded');
  assert.equal(f.service.simulatorRecord(udidA).status, 'simulator_deleted');
  assert.ok(f.service.simulatorRecord(udidA).simulatorDeletedAt);
  assert.equal(f.list.length, 0);
  assert.equal(f.calls.filter((s) => s === 'deleting_simulator').length, 1);
  // Replay after completion returns the retained operation without another effect.
  assert.equal((await f.service.deleteSimulator(udidA, body)).operationId, accepted.operationId);
  f.restart();
  assert.equal(f.service.state.version, 4, 'reopening never lowers the version');
  assert.equal((await f.service.deleteSimulator(udidA, body)).operationId, accepted.operationId);
  assert.throws(() => f.service.cancel(accepted.operationId, { requestId: crypto.randomUUID() }), { code: 'not_cancellable' });
});

test('booted, streaming or busy devices are refused before anything is recorded', async (t) => {
  const f = ledger(t, { devices: [record({ state: 'Booted' })] });
  await assert.rejects(f.service.deleteSimulator(udidA, confirm()), { code: 'simulator_in_use', message: /Shut it down first/ });
  assert.equal(Object.keys(f.service.state.operations).length, 0);
  assert.equal(f.service.state.version, 3);
});

function withPortal(service, { status = 'stopped', opStatus = 'succeeded' } = {}) {
  const portalId = crypto.randomUUID(), opId = crypto.randomUUID();
  service.transaction((s) => {
    s.portals[portalId] = { id: portalId, serverId: s.serverId, name: 'Feature · Round 1', simulatorName: `Feature · Round 1 [${portalId}]`, buildId: null, scope: null, source: {}, status, operationId: opId, startOperationId: opId, udid: udidA, owned: true, device: { type: { id: 'type' }, runtime: { id: 'rt' } }, createdAt: iso(20), updatedAt: iso(20) };
    s.operations[opId] = { id: opId, portalId, buildId: null, serverId: s.serverId, kind: 'stop', requestId: crypto.randomUUID(), status: opStatus, step: null, createdAt: iso(20), updatedAt: iso(20), cancelRequestedAt: null, sequence: 1, events: [], error: null, steps: [] };
  });
  return { portalId, opId };
}

test('a preview’s own simulator: active work protects it, deletion marks the preview and stops are refused after', async (t) => {
  const f = ledger(t);
  const busy = withPortal(f.service, { status: 'booting', opStatus: 'running' });
  await assert.rejects(f.service.deleteSimulator(udidA, confirm()), { code: 'simulator_in_use', message: /operation in progress/ });
  f.service.transaction((s) => { s.operations[busy.opId].status = 'succeeded'; s.portals[busy.portalId].status = 'stopped'; });
  const accepted = await f.service.deleteSimulator(udidA, confirm());
  assert.equal(accepted.portalId, busy.portalId);
  assert.ok(accepted.portal, 'portal-owned deletions return the portal');
  await settled(f.service, accepted.operationId);
  const portal = f.service.portal(busy.portalId);
  assert.equal(portal.status, 'simulator_deleted');
  assert.equal(portal.udid, udidA, 'history keeps the exact device identity');
  assert.equal(portal.simulatorDeletionOperationId, accepted.operationId);
  assert.throws(() => f.service.stop(busy.portalId, { requestId: crypto.randomUUID(), mode: 'shutdown' }), { code: 'simulator_deleted' });
});

test('a refused attempt leaves a stopped preview stopped, not failed', async (t) => {
  const f = ledger(t, { perform: (step) => { if (step === 'deleting_simulator') throw Object.assign(new Error('changed'), { noEffect: true }); } });
  const { portalId, opId } = withPortal(f.service);
  const accepted = await f.service.deleteSimulator(udidA, confirm());
  const op = await settled(f.service, accepted.operationId);
  assert.equal(op.status, 'failed');
  const portal = f.service.portal(portalId);
  assert.deepEqual([portal.status, portal.operationId], ['stopped', opId]);
  assert.equal(portal.simulatorDeletionOperationId, accepted.operationId, 'the failed attempt stays discoverable');
  // The device is still there, so a new, separately confirmed request is allowed.
  const again = await f.service.deleteSimulator(udidA, confirm());
  assert.notEqual(again.operationId, accepted.operationId);
});

test('an uncertain simulator deletion does not block cleanup of its preview’s build', async (t) => {
  const f = ledger(t);
  const buildId = crypto.randomUUID();
  const { portalId, opId } = withPortal(f.service);
  f.service.transaction((s) => {
    s.builds[buildId] = { id: buildId, serverId: s.serverId, name: 'Build', scope: {}, source: {}, status: 'ready', operationId: crypto.randomUUID(), artifact: null, createdAt: iso(20), updatedAt: iso(20) };
    s.portals[portalId].buildId = buildId;
    Object.assign(s.operations[opId], { kind: 'delete_simulator', status: 'outcome_unknown', buildId });
  });
  assert.deepEqual(f.service.cleanupBlockers(buildId), []);
  f.service.transaction((s) => { Object.assign(s.operations[opId], { kind: 'start' }); });
  assert.match(f.service.cleanupBlockers(buildId).join(' '), /uncertain outcome/);
});

test('restart during deletion is recorded as unknown and never replayed', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = ledger(t, { perform: (step) => (step === 'deleting_simulator' ? gate : undefined) });
  const accepted = await f.service.deleteSimulator(udidA, confirm());
  for (let i = 0; i < 200 && f.service.operation(accepted.operationId).status !== 'running'; i++) await tick();
  f.restart();
  release({ udid: udidA, removed: true });
  const op = f.service.operation(accepted.operationId);
  assert.equal(op.status, 'outcome_unknown');
  assert.equal(f.service.simulatorRecord(udidA).status, 'outcome_unknown');
  await tick();
  assert.equal(f.calls.filter((s) => s === 'deleting_simulator').length, 1);
});

function realAdapter(t, devices, { session } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-simulator-adapter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deleted = [], forgotten = [];
  let failWith = null, ignoreDelete = false;
  const sim = {
    deviceRecords: async () => devices.map((d) => ({ ...d })),
    async deleteDevice(udid) {
      if (failWith) throw new Error(failWith);
      deleted.push(udid);
      if (!ignoreDelete) devices.splice(devices.findIndex((d) => d.udid === udid), 1);
    },
  };
  const adapter = createPortalAdapter({ sim, sessions: { peek: (udid) => (udid === session?.udid ? session : undefined) }, dir, settings: {}, forgetDevice: (udid) => forgotten.push(udid) });
  return { adapter, deleted, forgotten, fail(message) { failWith = message; }, ignoreDeletes() { ignoreDelete = true; } };
}
const payload = (overrides = {}) => ({ payload: { kind: 'delete_simulator', udid: udidA, expectedLastUsedAt: iso(20), confirm: true, ...overrides } });

test('the deletion step rechecks the exact device, confirms it is gone and forgets its aliases', async (t) => {
  const devices = [record(), record({ udid: udidB, name: 'Keep me' })];
  const a = realAdapter(t, devices);
  await assert.rejects(a.adapter.perform('deleting_simulator', payload({ expectedLastUsedAt: iso(1) })), (e) => e.code === 'simulator_changed' && e.noEffect === true);
  devices[0].state = 'Booted';
  await assert.rejects(a.adapter.perform('deleting_simulator', payload()), (e) => e.code === 'simulator_in_use' && e.noEffect === true);
  devices[0].state = 'Shutdown';
  a.fail('Unable to delete a device in the current state: Booted');
  await assert.rejects(a.adapter.perform('deleting_simulator', payload()), (e) => e.code === 'simulator_in_use' && e.noEffect === true);
  a.fail('CoreSimulator went away');
  await assert.rejects(a.adapter.perform('deleting_simulator', payload()), (e) => !e.noEffect, 'unknown failures are not claimed as no-effect');
  a.fail(null);
  const receipt = await a.adapter.perform('deleting_simulator', payload());
  assert.deepEqual(receipt, { udid: udidA, removed: true, alreadyAbsent: false, observedBytesBefore: 2_000_000_000 });
  assert.deepEqual(a.deleted, [udidA]);
  assert.deepEqual(devices.map((d) => d.name), ['Keep me']);
  assert.deepEqual(a.forgotten, [udidA]);
  assert.equal((await a.adapter.perform('deleting_simulator', payload())).alreadyAbsent, true);
  assert.deepEqual(a.forgotten, [udidA], 'a device that was already gone is not assumed to have taken its aliases');
});

test('housekeeping after a confirmed deletion cannot make the deletion uncertain', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-simulator-forget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const devices = [record()];
  const sim = { deviceRecords: async () => devices.map((d) => ({ ...d })), async deleteDevice() { devices.length = 0; } };
  const adapter = createPortalAdapter({ sim, sessions: { peek: () => undefined }, dir, settings: {}, forgetDevice: () => { throw new Error('disk full'); } });
  assert.equal((await adapter.perform('deleting_simulator', payload())).removed, true);
});

test('a device still listed after deletion is unconfirmed, and a streaming device is refused', async (t) => {
  const a = realAdapter(t, [record()]);
  a.ignoreDeletes();
  await assert.rejects(a.adapter.perform('deleting_simulator', payload()), (e) => e.code === 'deletion_unconfirmed' && !e.noEffect);
  const b = realAdapter(t, [record()], { session: { udid: udidA, viewers: new Set([{}]) } });
  await assert.rejects(b.adapter.perform('deleting_simulator', payload()), (e) => e.code === 'simulator_in_use' && /streaming/.test(e.message));
});

async function server(t, devices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-simulator-http-'));
  const sim = {
    run: async () => Buffer.from('/fixture/Xcode'),
    inventory: async () => ({ devices: [], deviceTypes: [], runtimes: [] }),
    invalidate() {},
    deviceRecords: async () => devices.map((d) => ({ ...d })),
    async deleteDevice(udid) { devices.splice(devices.findIndex((d) => d.udid === udid), 1); },
  };
  const token = crypto.randomBytes(24).toString('hex');
  const config = { token, port: 0, host: '127.0.0.1', tailscale: { httpsPort: 8531 }, sessionIdleSeconds: 90, lifecycle: { artifactRoots: [] }, fleet: { discover: false } };
  const s = await startServer({ port: 0, config, simulator: sim, portalDir: dir, tailnet: { identity: async () => null }, signals: false, log: () => {} });
  t.after(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${s.port}`;
  const request = (route, { method = 'GET', data, headers = { Authorization: `Bearer ${token}` } } = {}) => fetch(base + route, { method, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined });
  return { ...s, token, request, devices };
}

test('HTTP overview and confirmed deletion, with CSRF and authentication enforced', async (t) => {
  const devices = [record(), record({ udid: udidB, name: 'Fresh', lastUsedAt: new Date().toISOString() })];
  saveState({ aliases: { old: udidA, fresh: udidB }, pinned: [udidA], focus: udidA, recent: {} });
  const s = await server(t, devices);
  assert.equal((await s.request('/api/simulators', { headers: {} })).status, 401);
  const overview = await (await s.request('/api/simulators')).json();
  assert.equal(overview.staleDays, 7);
  assert.equal(overview.automaticDeletion, false);
  assert.equal(overview.machine.id, 'local');
  assert.equal(overview.simulators.length, 2);
  const old = overview.simulators.find((r) => r.udid === udidA);
  assert.equal(old.pinned, true); assert.equal(old.stale, false, 'pinned devices are never suggested');
  assert.deepEqual(old.aliases, ['old']);
  assert.ok(!JSON.stringify(overview).includes(s.token));
  const capabilities = await (await s.request('/api/capabilities')).json();
  assert.deepEqual([capabilities.simulatorCleanup.staleDays, capabilities.simulatorCleanup.automaticDeletion, capabilities.simulatorCleanup.uiPath], [7, false, '/machines']);
  const cookie = { Cookie: `simportal_auth=${crypto.createHmac('sha256', s.token).update('simportal-session-v1').digest('base64url')}` };
  const body = { requestId: crypto.randomUUID(), expectedLastUsedAt: old.lastUsedAt, confirm: true };
  assert.equal((await s.request(`/api/simulators/${udidA}/delete`, { method: 'POST', data: body, headers: { ...cookie, Origin: 'https://evil.example' } })).status, 403);
  const accepted = await s.request(`/api/fleet/self/simulators/${udidA}/delete`, { method: 'POST', data: body, headers: cookie });
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json();
  for (let i = 0; i < 200; i++) {
    const { operation } = await (await s.request(`/api/fleet/self/operations/${receipt.operationId}`)).json();
    if (TERMINAL.has(operation.status)) { assert.equal(operation.status, 'succeeded'); break; }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(devices.map((d) => d.udid), [udidB]);
  const state = loadState();
  assert.deepEqual([state.aliases, state.pinned, state.focus], [{ fresh: udidB }, [], null]);
  const after = await (await s.request('/api/fleet/self/simulators')).json();
  assert.deepEqual(after.simulators.map((r) => r.udid), [udidB]);
  assert.equal((await s.request('/api/fleet/elsewhere.example.ts.net/simulators')).status, 404);
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
