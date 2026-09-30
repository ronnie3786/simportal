import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { PortalService, START_STEPS, TERMINAL, problem } from '../lib/portals.js';

const udid = 'AA123456-1234-1234-1234-123456789ABC';
const body = (overrides = {}) => ({ requestId: crypto.randomUUID(), name: 'Preview', appPath: '/builds/Example.app', deviceType: 'type', runtime: 'runtime', ...overrides });
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn) { for (let i = 0; i < 500; i++) { if (fn()) return; await tick(); } throw new Error('condition not reached'); }
function fixture(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-ledger-test-'));
  const calls = [];
  const receipts = { validating: { device: { type: { id: 'type' }, runtime: { id: 'runtime' } }, toolchain: { xcode: 'fixture' } }, staging_app: { bundleId: 'example.App', digest: 'sha256:fixture' }, creating_simulator: { udid }, booting: { state: 'Booted' }, installing: { bundleId: 'example.App' }, launching: { pid: 123 }, checking_stream: { kind: 'encoded_h264_keyframe', clientDisplayed: false }, releasing_stream: { released: true }, shutting_down: { state: 'Shutdown', dataRetained: true } };
  const adapter = { async perform(step, context) { calls.push(step); const result = await opts.perform?.(step, context); return result || receipts[step]; } };
  let service = new PortalService({ dir, adapter, ...opts });
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, calls, adapter, get service() { return service; }, restart() { service.close(); service = new PortalService({ dir, adapter, ...opts }); service.start(); return service; } };
}
const completed = async (service, id) => { await until(() => TERMINAL.has(service.operation(id).status)); return service.operation(id); };

test('ordered durable happy path, request replay, retained artifact, no claimed client display', async (t) => {
  const f = fixture(t);
  const request = body();
  const first = f.service.submit(request);
  assert.equal(first.operation.status, 'queued');
  const duplicate = f.service.submit({ ...request, source: {} });
  assert.equal(duplicate.operationId, first.operationId);
  assert.equal(duplicate.replayed, true);
  const final = await completed(f.service, first.operationId);
  assert.equal(final.status, 'succeeded');
  assert.deepEqual(f.calls, START_STEPS);
  assert.ok(final.steps.every((s) => s.state === 'succeeded' && s.receipt));
  assert.equal(final.progress.fraction, null);
  const portal = f.service.portal(first.portalId);
  assert.equal(portal.viewerPath, `/d/${udid}`);
  assert.equal(portal.readyReceipt.clientDisplayed, false);
  const serverId = portal.serverId;
  f.restart();
  assert.equal(f.service.submit(request).operationId, first.operationId);
  assert.equal(f.service.state.serverId, serverId);
  assert.equal(f.calls.filter((x) => x === 'creating_simulator').length, 1);
});

test('concurrent retries and conflict never create another operation', async (t) => {
  const f = fixture(t);
  const request = body();
  const receipts = await Promise.all(Array.from({ length: 30 }, () => Promise.resolve().then(() => f.service.submit(request))));
  assert.equal(new Set(receipts.map((r) => r.operationId)).size, 1);
  assert.throws(() => f.service.submit({ ...request, name: 'Other' }), { code: 'request_conflict' });
  assert.throws(() => f.service.submit({ ...request, extra: true }), { code: 'invalid_request' });
  await completed(f.service, receipts[0].operationId);
  assert.equal(f.calls.filter((x) => x === 'creating_simulator').length, 1);
});

test('SQLite writer lock fences a second server; clean close releases it', (t) => {
  const f = fixture(t);
  assert.throws(() => new PortalService({ dir: f.dir, adapter: f.adapter }), { code: 'ledger_unavailable' });
  f.restart();
  assert.ok(f.service.state.serverId);
});

test('kernel writer lock is released on process crash without stale PID guessing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-crash-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = new URL('../lib/portals.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {PortalService} from ${JSON.stringify(moduleUrl)}; new PortalService({dir:process.argv[1],adapter:{}}); console.log('locked'); setInterval(()=>{},1000);`, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child did not acquire lock'))); });
  assert.throws(() => new PortalService({ dir, adapter: {} }), { code: 'ledger_unavailable' });
  const exit = new Promise((r) => child.once('exit', r)); child.kill('SIGKILL'); await exit;
  const recovered = new PortalService({ dir, adapter: {} });
  recovered.close();
});

for (const boundary of START_STEPS) test(`restart with ${boundary} intent never replays it`, async (t) => {
  const gate = defer();
  const f = fixture(t, { perform: (step) => step === boundary ? gate.promise : undefined });
  const accepted = f.service.submit(body());
  await until(() => f.calls.includes(boundary));
  const before = f.service.operation(accepted.operationId);
  assert.equal(before.steps.find((s) => s.name === boundary).state, 'running');
  f.restart();
  gate.resolve(); await tick();
  const after = f.service.operation(accepted.operationId);
  assert.equal(after.status, ['creating_simulator', 'booting', 'installing', 'launching'].includes(boundary) ? 'outcome_unknown' : 'interrupted');
  assert.equal(f.calls.filter((x) => x === boundary).length, 1);
  assert.equal(f.calls.length, START_STEPS.indexOf(boundary) + 1);
  if (START_STEPS.indexOf(boundary) > 2) assert.equal(f.service.portal(accepted.portalId).udid, udid);
});

test('queued work can resume after restart; known terminal failure is not retried', async (t) => {
  const f = fixture(t, { perform: () => { throw problem('invalid_app', 'Invalid app.'); } });
  const request = body();
  const { operationId } = f.service.submit(request);
  f.restart();
  assert.equal((await completed(f.service, operationId)).status, 'failed');
  f.restart();
  assert.equal(f.service.submit(request).operationId, operationId);
  await tick();
  assert.equal(f.calls.length, 1);
});

test('queued cancellation is durable and performs no steps', async (t) => {
  const f = fixture(t), accepted = f.service.submit(body()), request = { requestId: crypto.randomUUID() };
  assert.equal(f.service.cancel(accepted.operationId, request).operation.status, 'cancelled');
  assert.equal(f.service.cancel(accepted.operationId, request).replayed, true);
  await tick(); assert.deepEqual(f.calls, []);
  f.restart(); assert.equal(f.service.operation(accepted.operationId).status, 'cancelled');
});

test('cancellation waits for current effect receipt then retains device without rollback', async (t) => {
  const gate = defer(), f = fixture(t, { perform: (s) => s === 'booting' ? gate.promise : undefined });
  const accepted = f.service.submit(body());
  await until(() => f.calls.includes('booting'));
  assert.equal(f.service.cancel(accepted.operationId, { requestId: crypto.randomUUID() }).operation.status, 'cancel_requested');
  gate.resolve();
  const result = await completed(f.service, accepted.operationId);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.steps.find((s) => s.name === 'booting').state, 'succeeded');
  assert.equal(f.service.portal(accepted.portalId).udid, udid);
  assert.ok(!f.calls.includes('installing'));
});

test('failed effect during cancellation stays unknown, not cancelled or rolled back', async (t) => {
  const gate = defer(), f = fixture(t, { async perform(s) { if (s === 'installing') { await gate.promise; throw new Error('secret token in raw stderr'); } } });
  const accepted = f.service.submit(body());
  await until(() => f.calls.includes('installing'));
  f.service.cancel(accepted.operationId, { requestId: crypto.randomUUID() }); gate.resolve();
  assert.equal((await completed(f.service, accepted.operationId)).status, 'outcome_unknown');
  assert.ok(!JSON.stringify(f.service.state).includes('secret token'));
});

test('ready cancellation rejected; stop stream and shutdown are distinct durable actions', async (t) => {
  const f = fixture(t), r = f.service.submit(body());
  await completed(f.service, r.operationId);
  assert.throws(() => f.service.cancel(r.operationId, { requestId: crypto.randomUUID() }), { code: 'operation_terminal' });
  const stream = f.service.stop(r.portalId, { requestId: crypto.randomUUID(), mode: 'stream' });
  assert.equal((await completed(f.service, stream.operationId)).status, 'succeeded');
  assert.ok(!f.calls.includes('shutting_down'));
  const request = { requestId: crypto.randomUUID(), mode: 'shutdown' };
  const shutdown = f.service.stop(r.portalId, request);
  assert.equal((await completed(f.service, shutdown.operationId)).status, 'succeeded');
  assert.equal(f.service.portal(r.portalId).status, 'stopped');
  assert.equal(f.service.stop(r.portalId, request).operationId, shutdown.operationId);
  assert.equal(f.calls.filter((s) => s === 'shutting_down').length, 1);
});

test('bounded queue, concurrency, records, pagination and independent caller references', async (t) => {
  const gate = defer(), f = fixture(t, { maxQueued: 1, maxRecords: 3, perform: (s) => s === 'booting' ? gate.promise : undefined });
  const a = f.service.submit(body({ source: { reference: 'feature-a' } }));
  await until(() => f.calls.includes('booting'));
  const b = f.service.submit(body({ source: { reference: 'feature-b' } }));
  assert.equal(f.service.operation(b.operationId).status, 'queued');
  assert.throws(() => f.service.submit(body()), { code: 'queue_full' });
  assert.equal(f.service.list({ reference: 'feature-a' }).portals[0].id, a.portalId);
  const page = f.service.list({ limit: 1 });
  assert.equal(f.service.list({ after: page.nextCursor }).portals[0].id, b.portalId);
  gate.resolve(); await completed(f.service, b.operationId);
  const c = f.service.submit(body()); await completed(f.service, c.operationId);
  assert.throws(() => f.service.submit(body()), { code: 'ledger_full' });
});

test('event replay, expired and future cursors explicitly reset to persisted snapshot', async (t) => {
  const f = fixture(t, { eventRetention: 3 }), r = f.service.submit(body());
  await completed(f.service, r.operationId);
  const all = f.service.replay(r.operationId, 0);
  assert.equal(all.reset, true);
  const since = all.snapshot.sequence - 2;
  const replay = f.service.replay(r.operationId, since);
  assert.equal(replay.reset, false);
  assert.deepEqual(replay.events.map((e) => e.sequence), [since + 1, since + 2]);
  assert.equal(f.service.replay(r.operationId, 999).reset, true);
  assert.throws(() => f.service.replay(r.operationId, NaN), { code: 'invalid_cursor' });
});

test('intent persistence failure stops work before side effects and rejects further writes', async (t) => {
  const f = fixture(t), request = body();
  f.service.store.save = () => { throw new Error('disk full'); };
  assert.throws(() => f.service.submit(request), { code: 'ledger_unavailable' });
  await tick(); assert.deepEqual(f.calls, []);
  assert.throws(() => f.service.submit(request), { code: 'ledger_unavailable' });
});

test('corrupt ledger fails closed rather than replacing retained receipts', (t) => {
  const f = fixture(t); f.service.close();
  fs.writeFileSync(path.join(f.dir, 'ledger.sqlite'), 'corrupt');
  assert.throws(() => new PortalService({ dir: f.dir, adapter: f.adapter }), { code: 'ledger_unavailable' });
  assert.equal(fs.readFileSync(path.join(f.dir, 'ledger.sqlite'), 'utf8'), 'corrupt');
});

for (const boundary of ['creating_simulator', 'booting', 'installing', 'launching', 'checking_stream']) test(`restart after ${boundary} receipt retains evidence and never repeats the effect`, async (t) => {
  const f = fixture(t);
  const accepted = f.service.submit(body());
  let stopped = false;
  f.service.on('event', (event) => {
    if (event.step === boundary && event.state === 'succeeded') { stopped = true; f.service.close(); }
  });
  await until(() => stopped);
  f.restart(); await tick();
  const op = f.service.operation(accepted.operationId);
  assert.equal(op.status, 'interrupted');
  assert.equal(op.steps.find((s) => s.name === boundary).state, 'succeeded');
  assert.equal(op.resources.udid, udid);
  assert.equal(f.calls.filter((s) => s === boundary).length, 1);
});

test('receipt persistence failure after create recovers as unknown with no blind create retry', async (t) => {
  const f = fixture(t), save = f.service.store.save.bind(f.service.store);
  f.service.store.save = (state) => {
    if (Object.values(state.operations).some((o) => o.steps.find((s) => s.name === 'creating_simulator').state === 'succeeded')) throw new Error('disk full after create');
    save(state);
  };
  const request = body(), accepted = f.service.submit(request);
  await until(() => f.service.faulted);
  f.restart();
  assert.equal(f.service.submit(request).operation.status, 'outcome_unknown');
  assert.equal(f.service.operation(accepted.operationId).resources.udid, null);
  assert.equal(f.calls.filter((s) => s === 'creating_simulator').length, 1);
});

test('request control capacity remains available after the portal admission limit', async (t) => {
  const f = fixture(t, { maxRecords: 1 }), r = f.service.submit(body());
  await completed(f.service, r.operationId);
  assert.throws(() => f.service.submit(body()), { code: 'ledger_full' });
  const stop = f.service.stop(r.portalId, { requestId: crypto.randomUUID(), mode: 'shutdown' });
  assert.equal((await completed(f.service, stop.operationId)).status, 'succeeded');
});

test('bounded independent workers do not share portal/device identity', async (t) => {
  const gate = defer(), f = fixture(t, { concurrency: 2, perform: (s) => s === 'validating' ? gate.promise : s === 'creating_simulator' ? { udid: crypto.randomUUID() } : undefined });
  const a = f.service.submit(body()), b = f.service.submit(body());
  await until(() => f.calls.length === 2);
  assert.equal(f.service.active.size, 2);
  assert.notEqual(a.portalId, b.portalId);
  assert.notEqual(a.operationId, b.operationId);
  gate.resolve(); await completed(f.service, a.operationId); await completed(f.service, b.operationId);
  assert.notEqual(f.service.portal(a.portalId).udid, f.service.portal(b.portalId).udid);
});
