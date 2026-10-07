import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PortalService, TERMINAL } from '../lib/portals.js';
import { createPortalAdapter } from '../lib/portal-runtime.js';
import { buildPayload } from '../lib/portal-contract.js';
import { oldBuild, measureBuild, removeBuild } from '../lib/build-storage.js';

const id = () => crypto.randomUUID();
const scope = { projectId: 'project-a', featureId: 'feature-a', sessionId: 'session-a', checkpointId: 'checkpoint-a', checkpointLabel: 'Before refactor' };
const info = { CFBundleExecutable: 'Example', CFBundleIdentifier: 'example.App', CFBundlePackageType: 'APPL', CFBundleSupportedPlatforms: ['iPhoneSimulator'], MinimumOSVersion: '26.0', CFBundleVersion: '1' };
const wait = (ms = 2) => new Promise((r) => setTimeout(r, ms));
async function completed(service, operationId) {
  for (let i = 0; i < 1000; i++) {
    const op = service.operation(operationId);
    if (TERMINAL.has(op.status)) return op;
    await wait();
  }
  throw new Error('operation did not settle');
}
function fixture(t, options = {}, adapterSettings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-build-test-'));
  const app = path.join(root, 'Input.app'), dir = path.join(root, 'ledger'), helper = path.join(root, 'helper');
  fs.mkdirSync(app); fs.writeFileSync(path.join(app, 'Info.plist'), JSON.stringify(info));
  fs.writeFileSync(path.join(app, 'Example'), 'checkpoint-a', { mode: 0o700 });
  fs.writeFileSync(helper, 'fixture-helper');
  const devices = [], installs = [], effects = [];
  let inventories = 0;
  const runtime = { id: 'runtime', platform: 'iOS', version: '27.0', supportedDeviceTypes: ['type'] };
  const sim = {
    async run(cmd, args) {
      if (cmd === helper) return Buffer.from(JSON.stringify({ ok: true, developerDir: '/fixture/Xcode', xcode: 'fixture', coreSimulator: 'fixture' }));
      if (cmd === 'plutil') return fs.readFileSync(args.at(-1));
      if (args[0] === 'lipo') return Buffer.from(process.arch === 'arm64' ? 'arm64' : 'x86_64');
      if (args[0] === 'vtool') return Buffer.from('platform IOSSIMULATOR\nminos 26.0\nsdk 27.0');
      throw new Error('Unexpected command');
    },
    async inventory() { inventories++; return { devices, deviceTypes: [{ id: 'type' }], runtimes: [runtime] }; },
    async create(name) { effects.push('create'); const udid = id(); devices.push({ udid, name, runtime, deviceType: { id: 'type' }, state: 'Shutdown', booted: false }); return udid; },
    async boot(udid) { effects.push('boot'); Object.assign(devices.find((d) => d.udid === udid), { booted: true, state: 'Booted' }); },
    async install(udid, file) { effects.push('install'); installs.push(fs.readFileSync(path.join(file, 'Example'), 'utf8')); return { bundleId: info.CFBundleIdentifier }; },
    async launch() { effects.push('launch'); return { pid: 42 }; },
    async shutdown(udid) { effects.push('shutdown'); Object.assign(devices.find((d) => d.udid === udid), { booted: false, state: 'Shutdown' }); },
  };
  const real = createPortalAdapter({ sim, sessions: {}, helperPath: helper, dir, settings: { artifactRoots: [root], minFreeBytes: 0, ...adapterSettings }, releaseStream: async () => {} });
  const adapter = { ...real, perform: (step, context) => step === 'checking_stream' ? Promise.resolve({ kind: 'fixture_frame' }) : real.perform(step, context) };
  let service = new PortalService({ dir, adapter, ...options });
  t.after(async () => { service.close(); await wait(5); fs.rmSync(root, { recursive: true, force: true }); });
  const request = (changes = {}) => ({ requestId: id(), buildId: id(), name: 'Checkpoint build', appPath: app, scope, source: { revision: 'reported-source', workingTree: 'dirty', configuration: 'Debug', target: 'Example' }, ...changes });
  const preview = (buildId, changes = {}) => ({ requestId: id(), buildId, name: 'Preview', deviceType: 'type', runtime: 'runtime', ...changes });
  return { root, dir, app, effects, installs, adapter, request, preview, get inventories() { return inventories; }, get service() { return service; }, restart() { service.close(); service = new PortalService({ dir, adapter, ...options }); service.start(); } };
}

test('a refused staging leaves no build directory behind', async (t) => {
  const f = fixture(t, {}, { maxAppBytes: 1 }), request = f.request();
  const op = await completed(f.service, f.service.registerBuild(request).operationId);
  assert.equal(op.status, 'failed');
  assert.equal(op.error.code, 'artifact_too_large');
  assert.equal(f.service.build(request.buildId).status, 'failed');
  assert.equal(fs.existsSync(path.join(f.dir, 'artifacts/builds', request.buildId)), false);
});

test('checkpoint registration is durable, immutable, and does not query/create/boot a simulator', async (t) => {
  const f = fixture(t), request = f.request();
  const first = f.service.registerBuild(request);
  assert.equal(first.portalId, null);
  assert.equal(first.buildId, request.buildId);
  const duplicate = f.service.registerBuild(request);
  assert.equal(duplicate.operationId, first.operationId);
  assert.equal((await completed(f.service, first.operationId)).status, 'succeeded');
  assert.deepEqual(f.effects, []); assert.equal(f.inventories, 0);
  const build = f.service.build(first.buildId);
  assert.equal(build.status, 'ready'); assert.equal(build.artifact.minimumOS, '26.0');
  assert.deepEqual(build.scope, scope); assert.equal(build.source.provenance, 'caller_reported');
  const manifest = JSON.parse(fs.readFileSync(path.join(f.dir, 'artifacts/builds', build.id, 'manifest.json')));
  assert.equal(manifest.buildId, build.id); assert.equal(manifest.artifact.digest, build.artifact.digest);
  fs.rmSync(f.app, { recursive: true });
  f.restart();
  assert.equal(f.service.registerBuild(request).operationId, first.operationId);
  assert.equal(f.service.build(build.id).artifact.digest, build.artifact.digest);
  assert.deepEqual(f.effects, []);
});

test('one session retains multiple checkpoints and multiple builds within a checkpoint', async (t) => {
  const f = fixture(t), a = f.service.registerBuild(f.request());
  await completed(f.service, a.operationId);
  fs.writeFileSync(path.join(f.app, 'Example'), 'checkpoint-b');
  const b = f.service.registerBuild(f.request({ scope: { ...scope, checkpointId: 'checkpoint-b', checkpointLabel: 'After refactor' } }));
  await completed(f.service, b.operationId);
  fs.writeFileSync(path.join(f.app, 'Example'), 'checkpoint-b-second-attempt');
  const c = f.service.registerBuild(f.request({ scope: { ...scope, checkpointId: 'checkpoint-b', checkpointLabel: 'After refactor' } }));
  await completed(f.service, c.operationId);
  const d = f.service.registerBuild(f.request({ scope: { ...scope, sessionId: 'successor-session' } }));
  await completed(f.service, d.operationId);
  assert.equal(f.service.builds({ featureId: scope.featureId }).builds.length, 4);
  assert.equal(f.service.builds({ sessionId: scope.sessionId }).builds.length, 3);
  assert.equal(f.service.builds({ checkpointId: 'checkpoint-b' }).builds.length, 2);
  assert.notEqual(f.service.build(a.buildId).artifact.digest, f.service.build(b.buildId).artifact.digest);
  assert.equal(fs.readFileSync(path.join(f.dir, 'artifacts/builds', a.buildId, 'App.app/Example'), 'utf8'), 'checkpoint-a');
  const page = f.service.builds({ projectId: scope.projectId, featureId: scope.featureId, limit: 2 });
  assert.equal(f.service.builds({ projectId: scope.projectId, featureId: scope.featureId, after: page.nextCursor, limit: 2 }).builds[0].id, c.buildId);
  assert.equal(f.service.builds({ featureId: 'other-feature' }).builds.length, 0);
  assert.throws(() => f.service.builds({ featureId: 'other-feature', after: page.nextCursor }), { code: 'invalid_cursor' });
  assert.throws(() => f.service.builds({ feature: scope.featureId }), { code: 'invalid_request' });
  assert.deepEqual(f.effects, []);
});

test('registered build previews reuse exact staged bytes, preserve scope and never replace the input', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request());
  await completed(f.service, saved.operationId);
  fs.writeFileSync(path.join(f.app, 'Example'), 'newer-unregistered-build');
  const a = f.service.submit(f.preview(saved.buildId));
  assert.equal((await completed(f.service, a.operationId)).status, 'succeeded');
  fs.rmSync(f.app, { recursive: true });
  const b = f.service.submit(f.preview(saved.buildId));
  assert.equal((await completed(f.service, b.operationId)).status, 'succeeded');
  assert.deepEqual(f.installs, ['checkpoint-a', 'checkpoint-a']);
  assert.notEqual(f.service.portal(a.portalId).udid, f.service.portal(b.portalId).udid);
  assert.equal(f.service.portal(a.portalId).buildId, saved.buildId);
  assert.deepEqual(f.service.portal(a.portalId).scope, scope);
  assert.equal(f.service.list({ buildId: saved.buildId }).portals.length, 2);
  assert.equal(fs.existsSync(path.join(f.dir, 'artifacts', a.portalId)), false, 'no second artifact copy per preview');
  assert.throws(() => f.service.submit({ ...f.preview(saved.buildId), appPath: '/other/App.app' }), { code: 'invalid_request' });
  assert.throws(() => f.service.submit({ ...f.preview(saved.buildId), source: { revision: 'relabelled' } }), { code: 'invalid_request' });
});

test('changed or missing registered artifact cannot create a new simulator', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request());
  await completed(f.service, saved.operationId);
  const executable = path.join(f.dir, 'artifacts/builds', saved.buildId, 'App.app/Example');
  fs.chmodSync(executable, 0o700); fs.writeFileSync(executable, 'tampered');
  const preview = f.service.submit(f.preview(saved.buildId));
  const op = await completed(f.service, preview.operationId);
  assert.equal(op.status, 'failed'); assert.equal(op.error.code, 'artifact_changed');
  assert.deepEqual(f.effects, []);
});

test('build and request IDs are immutable; pending/failed/cancelled builds cannot be previewed', async (t) => {
  const f = fixture(t), request = f.request(), first = f.service.registerBuild(request);
  assert.throws(() => f.service.registerBuild({ ...request, name: 'Different' }), { code: 'request_conflict' });
  assert.throws(() => f.service.registerBuild({ ...request, requestId: id() }), { code: 'build_conflict' });
  assert.throws(() => f.service.submit(f.preview(first.buildId)), { code: 'build_not_ready' });
  const cancel = f.service.cancel(first.operationId, { requestId: id() });
  assert.equal(cancel.build.status, 'cancelled');
  assert.equal(f.service.operation(first.operationId).resources.owned, false);
  assert.throws(() => f.service.submit(f.preview(first.buildId)), { code: 'build_not_ready' });
  f.restart(); assert.equal(f.service.build(first.buildId).status, 'cancelled');
  assert.throws(() => f.service.registerBuild({ ...request, requestId: id(), scope: { ...scope, featureId: 'new-feature' } }), { code: 'build_conflict' });
  await wait(); assert.deepEqual(f.effects, []);
});

test('strict metadata validation prevents unknown fields and path-like scope IDs', () => {
  const base = { requestId: id(), buildId: id(), appPath: '/build/App.app', name: 'Build', scope };
  assert.throws(() => buildPayload({ ...base, scope: { ...scope, featureId: '../other' } }), { code: 'invalid_request' });
  assert.throws(() => buildPayload({ ...base, scope: { ...scope, authorized: true } }), { code: 'invalid_request' });
  assert.throws(() => buildPayload({ ...base, source: { verified: true } }), { code: 'invalid_request' });
  assert.throws(() => buildPayload({ ...base, source: { workingTree: 'verified' } }), { code: 'invalid_request' });
  assert.throws(() => buildPayload({ ...base, buildId: 'constructor' }), { code: 'invalid_request' });
});

test('catalog limits preserve existing records and leave preview/control capacity', async (t) => {
  const f = fixture(t, { maxBuilds: 1 }), saved = f.service.registerBuild(f.request());
  await completed(f.service, saved.operationId);
  assert.throws(() => f.service.registerBuild(f.request()), { code: 'ledger_full' });
  const preview = f.service.submit(f.preview(saved.buildId));
  assert.equal((await completed(f.service, preview.operationId)).status, 'succeeded');
});

test('schema-1 migration retains server identity, old portals and retry receipts', async (t) => {
  const f = fixture(t);
  const request = { requestId: id(), name: 'Legacy preview', appPath: f.app, deviceType: 'type', runtime: 'runtime' };
  const old = f.service.submit(request); await completed(f.service, old.operationId);
  const state = structuredClone(f.service.state), serverId = state.serverId;
  state.version = 1; delete state.builds;
  for (const p of Object.values(state.portals)) { delete p.buildId; delete p.scope; }
  for (const o of Object.values(state.operations)) delete o.buildId;
  f.service.close();
  const db = new DatabaseSync(path.join(f.dir, 'ledger.sqlite'));
  db.prepare('UPDATE ledger SET json=? WHERE id=1').run(JSON.stringify(state)); db.close();
  f.restart();
  assert.equal(f.service.state.version, 3); assert.equal(f.service.state.serverId, serverId);
  assert.equal(f.service.submit(request).operationId, old.operationId);
  const saved = f.service.registerBuild(f.request());
  assert.equal((await completed(f.service, saved.operationId)).status, 'succeeded');
});

for (const step of ['validating_build', 'staging_build']) test(`restart during ${step} never registers another build or creates a simulator`, async (t) => {
  const f = fixture(t);
  const perform = f.adapter.perform;
  let entered = false, release;
  const gate = new Promise((r) => { release = r; });
  f.adapter.perform = async (name, context) => { if (name === step) { entered = true; await gate; return {}; } return perform(name, context); };
  const request = f.request(), saved = f.service.registerBuild(request);
  for (let i = 0; i < 1000 && !entered; i++) await wait();
  assert.equal(entered, true);
  f.restart(); release(); await wait();
  assert.equal(f.service.registerBuild(request).operationId, saved.operationId);
  assert.equal(f.service.build(saved.buildId).status, 'interrupted');
  assert.equal(f.service.builds().builds.length, 1);
  assert.deepEqual(f.effects, []);
});

const deletion = (f, buildId) => ({ requestId: id(), expectedDigest: f.service.build(buildId).artifact?.digest || null, confirm: true });

test('storage groups old/recent builds without deleting and reports measured bytes and disk capacity', async (t) => {
  const f = fixture(t), a = f.service.registerBuild(f.request()), b = f.service.registerBuild(f.request());
  await completed(f.service, a.operationId); await completed(f.service, b.operationId);
  f.service.transaction((s) => { s.builds[a.buildId].createdAt = new Date(Date.now() - 15 * 86400000).toISOString(); });
  const report = await f.service.storage();
  assert.ok(report.disk.totalBytes > report.disk.freeBytes);
  assert.equal(report.cleanupAgeDays, 14);
  assert.equal(report.builds.find((b) => b.id === a.buildId).cleanupCandidate, true);
  assert.equal(report.builds.find((row) => row.id === b.buildId).olderThanTwoWeeks, false);
  assert.ok(report.managedBytes > 0); assert.equal(report.sizesComplete, true);
  assert.deepEqual(f.effects, []);
  const at = Date.now();
  assert.equal(oldBuild({ createdAt: new Date(at - 14 * 86400000).toISOString() }, at), true);
  assert.equal(oldBuild({ createdAt: new Date(at - 14 * 86400000 + 1).toISOString() }, at), false);
  assert.equal(oldBuild({ createdAt: 'invalid' }, at), false);
});

test('explicit deletion works below admission floor, keeps input/history and survives lost-response replay', async (t) => {
  const f = fixture(t), request = f.request(), saved = f.service.registerBuild(request);
  await completed(f.service, saved.operationId);
  f.service.adapter = createPortalAdapter({ dir: f.dir, settings: { minFreeBytes: Number.MAX_SAFE_INTEGER }, sessions: {}, sim: { inventory: () => { throw new Error('No simulator access expected'); } } });
  assert.equal((await f.service.storage()).disk.admissionAllowed, false);
  const body = deletion(f, saved.buildId);
  await assert.rejects(f.service.deleteBuild(saved.buildId, { ...body, confirm: false }), { code: 'invalid_request' });
  await assert.rejects(f.service.deleteBuild(saved.buildId, { ...body, appPath: f.app }), { code: 'invalid_request' });
  await assert.rejects(f.service.deleteBuild(saved.buildId, { ...body, expectedDigest: 'other' }), { code: 'build_changed' });
  const accepted = await f.service.deleteBuild(saved.buildId, body);
  assert.throws(() => f.service.submit(f.preview(saved.buildId)), { code: 'build_not_ready' });
  assert.throws(() => f.service.cancel(accepted.operationId, { requestId: id() }), { code: 'not_cancellable' });
  assert.equal((await completed(f.service, accepted.operationId)).status, 'succeeded');
  const deleted = f.service.build(saved.buildId);
  assert.equal(deleted.status, 'deleted'); assert.equal(deleted.registrationOperationId, saved.operationId);
  assert.equal(deleted.deletionReceipt.physicalBytesReclaimed, null);
  assert.ok(deleted.deletionReceipt.observedBytesBefore > 0);
  assert.equal(fs.existsSync(path.join(f.dir, 'artifacts/builds', saved.buildId)), false);
  assert.equal(fs.existsSync(f.app), true);
  assert.equal(f.service.registerBuild(request).build.status, 'deleted');
  assert.deepEqual(f.effects, []);
  f.restart();
  assert.equal((await f.service.deleteBuild(saved.buildId, body)).operationId, accepted.operationId);
  await assert.rejects(f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId)), { code: 'build_in_use' });
  assert.equal((await f.service.storage()).deletedRecords, 1);
  assert.equal((await f.service.storage()).managedBytes, 0);
});

test('booted previews protect shared bytes; explicit shutdown permits cleanup without deleting device data', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  const preview = f.service.submit(f.preview(saved.buildId)); await completed(f.service, preview.operationId);
  await assert.rejects(f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId)), { code: 'build_in_use' });
  assert.equal((await f.service.storage()).builds[0].cleanupEligible, false);
  const stop = f.service.stop(preview.portalId, { requestId: id(), mode: 'shutdown' }); await completed(f.service, stop.operationId);
  // A simulator booted outside the portal ledger still protects the saved copy.
  await f.adapter.perform('booting', { portal: f.service.portal(preview.portalId), payload: {} });
  await assert.rejects(f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId)), { code: 'build_in_use' });
  const stopAgain = f.service.stop(preview.portalId, { requestId: id(), mode: 'shutdown' }); await completed(f.service, stopAgain.operationId);
  const effectsBefore = [...f.effects];
  const cleanup = await f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId)); await completed(f.service, cleanup.operationId);
  assert.equal(f.service.build(saved.buildId).status, 'deleted');
  assert.equal(f.service.portal(preview.portalId).status, 'stopped');
  assert.deepEqual(f.effects, effectsBefore, 'no simulator action during cleanup');
});

test('restart during deletion is unknown, not replayed; an explicit new reviewed request can reconcile', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  const original = f.adapter.perform;
  let entered = false, release;
  const gate = new Promise((r) => { release = r; });
  f.adapter.perform = async (step, context) => { if (step === 'deleting_build') { entered = true; await gate; return {}; } return original(step, context); };
  const body = deletion(f, saved.buildId), accepted = await f.service.deleteBuild(saved.buildId, body);
  for (let i = 0; i < 1000 && !entered; i++) await wait();
  assert.equal(entered, true);
  f.restart(); release(); await wait(); f.adapter.perform = original;
  assert.equal((await f.service.deleteBuild(saved.buildId, body)).operation.status, 'outcome_unknown');
  assert.ok(fs.existsSync(path.join(f.dir, 'artifacts/builds', saved.buildId)));
  const retry = await f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId));
  assert.equal((await completed(f.service, retry.operationId)).status, 'succeeded');
  assert.equal(f.service.operation(accepted.operationId).status, 'outcome_unknown');
});

test('cleanup rechecks operation admission after asynchronous measurement', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  const measure = f.adapter.measureBuild, perform = f.adapter.perform;
  let releaseScan, releaseCreate, scanning = false;
  const scan = new Promise((r) => { releaseScan = r; }), create = new Promise((r) => { releaseCreate = r; });
  f.adapter.measureBuild = async (...args) => { scanning = true; await scan; return measure(...args); };
  f.adapter.perform = async (step, context) => { if (step === 'creating_simulator') await create; return perform(step, context); };
  const deleting = f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId));
  const rejection = assert.rejects(deleting, { code: 'build_in_use' });
  while (!scanning) await wait();
  const preview = f.service.submit(f.preview(saved.buildId));
  releaseScan(); await rejection; releaseCreate(); await completed(f.service, preview.operationId);
  assert.equal(f.service.build(saved.buildId).status, 'ready');
});

test('cleanup rejects symlinked targets and namespaces, traversal and bounded scan overflow', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  const target = path.join(f.dir, 'artifacts/builds', saved.buildId);
  const unrelated = path.join(f.root, 'unrelated'); fs.mkdirSync(unrelated); fs.writeFileSync(path.join(unrelated, 'keep'), 'keep');
  fs.symlinkSync(unrelated, path.join(target, 'linked'));
  await assert.rejects(removeBuild(f.dir, saved.buildId), { code: 'unsafe_artifact' });
  fs.unlinkSync(path.join(target, 'linked'));
  await assert.rejects(measureBuild(f.dir, saved.buildId, { remaining: 1, deadline: Date.now() + 5000 }), { code: 'scan_limit' });
  await assert.rejects(removeBuild(f.dir, '../unrelated'), { code: 'invalid_request' });
  fs.renameSync(target, target + '.hold'); fs.symlinkSync(unrelated, target);
  await assert.rejects(f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId)), { code: 'unsafe_artifact' });
  fs.unlinkSync(target); fs.renameSync(target + '.hold', target);
  const parent = path.join(f.dir, 'artifacts/builds'); fs.renameSync(parent, parent + '.hold'); fs.symlinkSync(unrelated, parent);
  await assert.rejects(removeBuild(f.dir, saved.buildId), { code: 'unsafe_artifact' });
  assert.equal(fs.readFileSync(path.join(unrelated, 'keep'), 'utf8'), 'keep');
});

test('schema-2 upgrade preserves registered builds, IDs and retry receipts', async (t) => {
  const f = fixture(t), request = f.request(), saved = f.service.registerBuild(request); await completed(f.service, saved.operationId);
  const state = structuredClone(f.service.state); state.version = 2;
  f.service.close();
  const db = new DatabaseSync(path.join(f.dir, 'ledger.sqlite'));
  db.prepare('UPDATE ledger SET json=? WHERE id=1').run(JSON.stringify(state)); db.close();
  f.restart();
  assert.equal(f.service.state.version, 3); assert.equal(f.service.state.serverId, state.serverId);
  assert.equal(f.service.registerBuild(request).operationId, saved.operationId);
  assert.deepEqual(f.service.build(saved.buildId), state.builds[saved.buildId]);
});

test('cleanup retains reserved receipt capacity after ordinary receipts fill', async (t) => {
  const f = fixture(t, { maxRecords: 1, maxBuilds: 1 }), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  f.service.transaction((s) => {
    while (Object.keys(s.requests).length < f.service.limits.maxRequestReceipts) s.requests[id()] = { operationId: saved.operationId, payload: {} };
  });
  const cleanup = await f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId));
  assert.equal((await completed(f.service, cleanup.operationId)).status, 'succeeded');
  assert.equal(Object.keys(f.service.state.requests).length, f.service.limits.maxRequestReceipts + 1);
});

test('receipt persistence failure after physical deletion stays fenced and requires explicit reconciliation', async (t) => {
  const f = fixture(t), saved = f.service.registerBuild(f.request()); await completed(f.service, saved.operationId);
  const save = f.service.store.save.bind(f.service.store);
  f.service.store.save = (state) => {
    if (Object.values(state.operations).some((o) => o.kind === 'delete_build' && o.steps[0].state === 'succeeded')) throw new Error('Injected persistence failure');
    return save(state);
  };
  const body = deletion(f, saved.buildId), cleanup = await f.service.deleteBuild(saved.buildId, body);
  for (let i = 0; i < 1000 && !f.service.faulted; i++) await wait();
  assert.equal(f.service.faulted, true);
  assert.equal(fs.existsSync(path.join(f.dir, 'artifacts/builds', saved.buildId)), false);
  f.restart();
  assert.equal((await f.service.deleteBuild(saved.buildId, body)).operationId, cleanup.operationId);
  assert.equal(f.service.operation(cleanup.operationId).status, 'outcome_unknown');
  assert.throws(() => f.service.submit(f.preview(saved.buildId)), { code: 'build_not_ready' });
  const explicit = await f.service.deleteBuild(saved.buildId, deletion(f, saved.buildId));
  assert.equal((await completed(f.service, explicit.operationId)).status, 'succeeded');
  assert.equal(f.service.build(saved.buildId).deletionReceipt.observedBytesBefore, 0);
});
