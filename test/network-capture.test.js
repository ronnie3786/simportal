import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as spawnProcess } from 'node:child_process';
import { captureHelperCommand, DeviceCaptureRing, NetworkCaptureService, NETWORK_LIMITS, parseNetworkQuery, parseProcessFence } from '../lib/network-capture.js';

const A = 'AA123456-1234-1234-1234-123456789ABC';
const B = 'BB123456-1234-1234-1234-123456789ABC';
const defer = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const event = (udid, n, extra = {}) => ({ kind: 'request', time: 1_800_000_000 + n, udid, boot_pid: 10, boot_start: [1, 2], flow: `flow-${n}`, method: 'GET', url: `https://example.test/${n}`, ...extra });

test('device capture cursor retains history, resets gaps, bounds pages, and purges on shutdown', () => {
  const limits = { ...NETWORK_LIMITS, maxBytesPerDevice: 100_000, maxEventsPerDevice: 3, maxResponseBytes: 1600, maxBatchEvents: 256 };
  const ring = new DeviceCaptureRing(A, limits);
  ring.state = 'capturing';
  for (let n = 1; n <= 5; n++) assert.equal(ring.add(event(A, n), n), true);
  const initial = ring.response({ after: 0, limit: 256 });
  assert.equal(initial.reset, true);
  assert.deepEqual(initial.events.map((item) => item.seq), [3, 4, 5]);
  assert.equal(initial.evicted, 2);
  assert.equal(initial.next, 5);
  assert.equal(initial.hasMore, false);
  const current = ring.response({ after: 5, epoch: ring.epoch });
  assert.equal(current.reset, false);
  assert.equal(current.events.length, 0);
  assert.equal(current.next, current.latest);
  assert.equal(ring.response({ after: 4 }).reset, true);
  const oldEpoch = ring.epoch;
  ring.shutdown();
  const shutdown = ring.response({ after: 5, epoch: oldEpoch });
  assert.equal(shutdown.state, 'shutdown');
  assert.equal(shutdown.reset, true);
  assert.deepEqual(shutdown.events, []);
  assert.notEqual(shutdown.epoch, oldEpoch);
});

test('capture service enrolls exact boots dynamically, preserves other streams, and rejects cross-UDID events', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trusted = [];
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async (udid) => trusted.push(udid), bootResolver: async () => ({}), enabled: true });
  service.setState('capturing');
  const bootA = { pid: 10, start: [1, 2] }, bootB = { pid: 20, start: [3, 4] };
  await service.reconcile([{ udid: A, state: 'Booted' }, { udid: B, state: 'Booted' }], { [A]: bootA, [B]: bootB });
  assert.deepEqual(trusted.sort(), [A, B]);
  assert.equal(service.ingest(event(A, 1)), true);
  assert.equal(service.ingest(event(B, 2, { boot_pid: 20, boot_start: [3, 4] })), true);
  assert.equal(service.ingest({ ...event(A, 3), udid: 'CC123456-1234-1234-1234-123456789ABC' }), false);
  const aEpoch = service.snapshot(A).epoch;
  await service.reconcile([{ udid: B, state: 'Booted' }], { [B]: bootB });
  assert.equal(service.snapshot(A).epoch, aEpoch);
  assert.equal(service.snapshot(A).events.length, 1);
  assert.equal(service.snapshot(A).state, 'unavailable');
  await service.reconcile([{ udid: A, state: 'Shutdown' }, { udid: B, state: 'Booted' }], { [B]: bootB });
  const stopped = service.snapshot(A, { epoch: aEpoch, after: 1 });
  assert.equal(stopped.state, 'shutdown');
  assert.equal(stopped.reset, true);
  assert.deepEqual(stopped.events, []);
  assert.equal(service.snapshot(B).events.length, 1);
  await service.reconcile([{ udid: A, state: 'Booted' }, { udid: B, state: 'Booted' }], { [A]: { pid: 11, start: [5, 6] }, [B]: bootB });
  assert.notEqual(service.snapshot(A).epoch, aEpoch);
  assert.deepEqual(service.snapshot(A).events, []);
  assert.equal(service.ingest(event(A, 4)), false);
  assert.equal(service.ingest(event(A, 5, { boot_pid: 11, boot_start: [5, 6] })), true);
});

test('events require finite time and exact attribution, pages stay under 2 MiB, and limits clamp to 256', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const query = parseNetworkQuery(new URLSearchParams('after=4&limit=999'));
  assert.deepEqual(query, { after: 4, epoch: undefined, limit: 256 });
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } });
  assert.equal(service.ingest({ ...event(A, 1), time: Infinity }), false);
  for (let n = 0; n < 400; n++) service.ingest(event(A, n, { preview: 'x'.repeat(12_000) }));
  const page = service.snapshot(A, { limit: 256 });
  assert.ok(page.events.length <= 256);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= NETWORK_LIMITS.maxResponseBytes);
  for (let i = 1; i < page.events.length; i++) assert.ok(page.events[i].seq > page.events[i - 1].seq);
  assert.ok(page.events.every((item) => item.udid === A && Number.isFinite(item.time)));
});

test('owned helper stop is fenced against PID reuse', async () => {
  assert.equal(parseProcessFence(42, ' 42 Mon Oct  7 00:00:00 2026\n'), '42 Mon Oct  7 00:00:00 2026');
  assert.throws(() => parseProcessFence(42, ''), /unavailable/);
  assert.throws(() => parseProcessFence(42, '43 Mon Oct  7 00:00:00 2026'), /unavailable/);
  let kills = 0;
  const service = new NetworkCaptureService({ sim: {}, enabled: false });
  service.child = { pid: 42, exitCode: null, kill: () => { kills++; return true; } };
  service.childFence = '42 old-start';
  service.processFence = async () => '42 new-start';
  assert.equal(await service.stopOwnedChild(), false);
  assert.equal(kills, 0);
  service.processFence = async () => '42 old-start';
  assert.equal(await service.stopOwnedChild(), true);
  assert.equal(kills, 1);
});

test('inventory recovery restores capturing for the same fenced boot', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let fail = false;
  const boot = { pid: 10, start: [1, 2] };
  const sim = { inventory: async () => { if (fail) throw new Error('synthetic inventory failure'); return { devices: [{ udid: A, state: 'Booted' }] }; } };
  const service = new NetworkCaptureService({ sim, home, trustDevice: async () => {}, bootResolver: async () => ({ [A]: boot }), enabled: true });
  service.setupState = () => null;
  service.helperReady = true;
  service.child = {};
  await service.tick();
  assert.equal(service.snapshot(A).state, 'capturing');
  fail = true;
  await service.tick();
  assert.equal(service.snapshot(A).state, 'unavailable');
  fail = false;
  await service.tick();
  assert.equal(service.snapshot(A).state, 'capturing');
});

test('stale child generations cannot announce readiness or append events', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } });
  const oldChild = {}, currentChild = {};
  service.child = currentChild;
  service.childFence = 'current';
  service.helperReady = false;
  service.setState('helper_failed', 'helper_exited');
  service.parseEvent(JSON.stringify({ kind: 'ready', time: 1 }), oldChild);
  service.parseEvent(JSON.stringify(event(A, 1)), oldChild);
  service.helperExited(oldChild, 1);
  assert.equal(service.child, currentChild);
  assert.equal(service.helperReady, false);
  assert.equal(service.snapshot(A).events.length, 0);
  service.parseEvent(JSON.stringify({ kind: 'ready', time: 2 }), currentChild);
  service.parseEvent(JSON.stringify(event(A, 2)), currentChild);
  assert.equal(service.helperReady, true);
  assert.equal(service.snapshot(A).events.length, 1);
});

test('pre-spawn failures enter helper_failed, schedule one retry, and clean partial frozen source', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, sourceDir: path.join(home, 'missing-source'), enabled: true });
  service.setupState = () => null;
  assert.equal(await service.ensureHelper(), false);
  assert.equal(service.state, 'helper_failed');
  assert.ok(service.restartTimer);
  const runs = path.join(home, 'runs');
  assert.deepEqual(fs.existsSync(runs) ? fs.readdirSync(runs) : [], []);
  clearTimeout(service.restartTimer);
  service.restartTimer = null;
  await service.close();
});

test('a helper that cannot be process-fenced is terminated before its pipe is accepted', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.pid = 42; child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0)); return true; };
  child.stdio[4].once('finish', () => child.kill());
  const service = new NetworkCaptureService({ sim: {}, home, sourceDir: path.resolve('network'), enabled: true, spawnHelper: () => child });
  service.setupState = () => null;
  service.processFence = async () => { throw new Error('synthetic fence failure'); };
  assert.equal(await service.ensureHelper(), false);
  assert.equal(child.exitCode, 0);
  assert.equal(service.helperReady, false);
  assert.equal(service.state, 'helper_failed');
  clearTimeout(service.restartTimer);
  service.restartTimer = null;
  await service.close();
});

test('helper launch does not depend on a relocated venv console-script shebang', async () => {
  const runtime = '/private/simportal/runtime';
  const command = await captureHelperCommand({ runtime, home: '/private/simportal', addon: '/private/simportal/run/addon.py' });
  assert.equal(command.command, `${runtime}/bin/python`);
  assert.deepEqual(command.args.slice(0, 2), ['-c', 'from mitmproxy.tools.main import mitmdump; mitmdump()']);
  assert.equal(command.args.includes(`${runtime}/bin/mitmdump`), false);
  await assert.rejects(
    captureHelperCommand({ runtime, home: '/private/simportal', addon: '/private/simportal/run/addon.py', upstreamCAFiles: Array(17).fill('/tmp/ca.pem') }),
    /at most 16/,
  );
  await assert.rejects(
    captureHelperCommand({ runtime, home: '/private/simportal', addon: '/private/simportal/run/addon.py', upstreamCAFiles: ['/tmp/ca.pem', '/tmp/../tmp/ca.pem'] }),
    /unique/,
  );
});

test('concurrent helper starts share one spawn and one owned child', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let spawns = 0;
  const child = new EventEmitter();
  child.pid = 42; child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0)); return true; };
  const service = new NetworkCaptureService({ sim: {}, home, sourceDir: path.resolve('network'), enabled: true, spawnHelper: () => { spawns++; return child; } });
  service.setupState = () => null;
  service.processFence = async () => '42 fenced-start';
  await Promise.all([service.ensureHelper(), service.ensureHelper(), service.ensureHelper()]);
  assert.equal(spawns, 1);
  assert.equal(service.child, child);
  await service.close();
});

test('confirmed shutdown wins over an in-flight CA enrollment', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const gate = defer();
  const service = new NetworkCaptureService({ sim: {}, home, enabled: true, trustDevice: async () => gate.promise });
  service.setState('capturing');
  const enrolling = service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } });
  const shutdown = service.reconcile([{ udid: A, state: 'Shutdown' }], {});
  gate.resolve();
  await Promise.all([enrolling, shutdown]);
  assert.equal(service.snapshot(A).state, 'shutdown');
  assert.equal(service.boots.has(A), false);
  assert.equal(service.ingest(event(A, 1)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'capture.json'))), { boots: {} });
});

test('bounded launch waits do not retain timed-out resolvers', async () => {
  const service = new NetworkCaptureService({ sim: {}, enabled: true, readyWaitMs: 1 });
  service.tick = async () => {};
  for (let i = 0; i < 20; i++) await service.beforeLaunch(A);
  assert.equal(service.readyWaiters.size, 0);
});

test('missing current boot identity never reports an old boot as capturing', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  const boot = { pid: 10, start: [1, 2] };
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: boot });
  assert.equal(service.deviceStatus(A).state, 'capturing');
  await service.reconcile([{ udid: A, state: 'Booted' }], {});
  assert.equal(service.deviceStatus(A).state, 'unavailable');
  assert.equal(service.deviceStatus(A).reason, 'boot_identity_unavailable');
  assert.deepEqual(service.boots.get(A), boot);
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: boot });
  service.setState('capturing');
  assert.equal(service.deviceStatus(A).state, 'capturing');
});

test('transitional inventory preserves history until exact shutdown confirmation', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  const boot = { pid: 10, start: [1, 2] };
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: boot });
  service.ingest(event(A, 1));
  const epoch = service.snapshot(A).epoch;
  await service.reconcile([{ udid: A, state: 'Shutting Down' }], {});
  assert.equal(service.snapshot(A).epoch, epoch);
  assert.equal(service.snapshot(A).events.length, 1);
  assert.equal(service.boots.has(A), true);
  await service.reconcile([], {});
  assert.equal(service.snapshot(A).events.length, 1);
  await service.confirmShutdown(A);
  assert.equal(service.snapshot(A).state, 'shutdown');
  assert.deepEqual(service.snapshot(A).events, []);
  assert.equal(service.boots.has(A), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'capture.json'))), { boots: {} });
});

test('close prevents an in-flight helper start from spawning after shutdown', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const gate = defer();
  let spawns = 0;
  const service = new NetworkCaptureService({ sim: {}, home, enabled: true, spawnHelper: () => { spawns++; throw new Error('must not spawn'); } });
  service.setupState = () => null;
  service.freezeSource = async () => {
    const dir = path.join(home, 'runs', 'deferred');
    fs.mkdirSync(dir, { recursive: true });
    await gate.promise;
    return dir;
  };
  const starting = service.ensureHelper();
  const closing = service.close();
  gate.resolve();
  await Promise.all([starting, closing]);
  assert.equal(spawns, 0);
  assert.equal(service.state, 'shutdown');
  assert.equal(fs.existsSync(path.join(home, 'runs', 'deferred')), false);
});

test('close drains in-flight trust before final shutdown purge', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const gate = defer();
  const service = new NetworkCaptureService({ sim: {}, home, enabled: true, trustDevice: async () => gate.promise });
  service.setState('capturing');
  const reconciling = service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } });
  const closing = service.close();
  gate.resolve();
  await Promise.all([reconciling, closing]);
  assert.equal(service.state, 'shutdown');
  assert.equal(service.boots.size, 0);
  assert.equal(service.snapshot(A).state, 'shutdown');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'capture.json'))), { boots: {} });
});

test('parent ownership channel EOF terminates the watchdog subprocess', async () => {
  const source = path.resolve('network');
  const code = [
    'import signal,sys',
    `sys.path.insert(0, ${JSON.stringify(source)})`,
    'from watchdog import start_parent_watchdog',
    'start_parent_watchdog(3)',
    'signal.pause()',
  ].join(';');
  const child = spawnProcess('python3', ['-c', code], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.stdio[3].end();
  const result = await Promise.race([
    new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
    new Promise((_, reject) => setTimeout(() => reject(new Error('watchdog child did not exit')), 2000)),
  ]);
  assert.ok(result.signal === 'SIGTERM' || result.code !== null);
});

test('boot resolution uses the helper frozen source generation', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const live = path.join(home, 'live');
  const frozen = path.join(home, 'frozen');
  const runtime = path.join(home, 'runtime', 'bin');
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(frozen, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'python'), '#!/bin/sh\nexec /usr/bin/python3 "$@"\n', { mode: 0o700 });
  const script = (pid) => `import json\nprint(json.dumps({${JSON.stringify(A)}:{"pid":${pid},"start":[1,${pid}]}}))\n`;
  fs.writeFileSync(path.join(live, 'boots.py'), script(20));
  fs.writeFileSync(path.join(frozen, 'boots.py'), script(10));
  const service = new NetworkCaptureService({ sim: {}, home, sourceDir: live, enabled: true });
  service.childRunDir = frozen;
  fs.writeFileSync(path.join(live, 'boots.py'), script(30));
  assert.deepEqual(await service.resolveBoots([A]), { [A]: { pid: 10, start: [1, 10] } });
});

test('unchanged setup artifacts reuse one full runtime validation', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const file of [path.join(home, 'runtime', 'bin', 'python'), path.join(home, 'runtime.json'), path.join(home, 'ca', 'mitmproxy-ca-cert.pem')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  let probes = 0;
  const service = new NetworkCaptureService({ sim: {}, home, enabled: true, setupValidator: () => { probes++; return { installed: true }; } });
  assert.equal(service.setupState(), null);
  assert.equal(service.setupState(), null);
  assert.equal(service.setupState(), null);
  assert.equal(probes, 1);
  fs.writeFileSync(path.join(home, 'runtime.json'), 'changed');
  assert.equal(service.setupState(), null);
  assert.equal(probes, 2);
  service.setupState(true);
  assert.equal(probes, 3);
});

test('enrollment publication failure never reports an unpublished boot as capturing', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  service.writeConfig = async () => { throw new Error('synthetic publication failure'); };
  await assert.rejects(service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } }), /publication failure/);
  assert.equal(service.boots.has(A), false);
  assert.equal(service.deviceStatus(A).state, 'unavailable');
  assert.equal(service.ingest(event(A, 1)), false);
});

test('shutdown publication failure terminates the helper and keeps desired allowlist empty', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const service = new NetworkCaptureService({ sim: {}, home, trustDevice: async () => {}, enabled: true });
  service.setState('capturing');
  await service.reconcile([{ udid: A, state: 'Booted' }], { [A]: { pid: 10, start: [1, 2] } });
  const child = new EventEmitter();
  child.pid = 42; child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0)); return true; };
  child.stdio[4].once('finish', () => child.kill());
  service.child = child;
  service.childFence = '42 fenced-start';
  service.processFence = async () => '42 fenced-start';
  let spawns = 0;
  service.spawnHelper = () => { spawns++; throw new Error('helper must stay stopped while its config is dirty'); };
  service.restartAttempt = -10;
  service.writeConfig = async () => { throw new Error('synthetic removal failure'); };
  await assert.rejects(service.confirmShutdown(A), /removal failure/);
  assert.equal(child.exitCode, 0);
  assert.equal(service.child, null);
  assert.equal(service.boots.has(A), false);
  assert.equal(service.snapshot(A).state, 'shutdown');
  assert.equal(service.configDirty, true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(spawns, 0);
  assert.equal(service.restartTimer, null);
});

test('confirmed shutdown waits behind an in-flight stale boot snapshot', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-network-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const entered = defer(), release = defer();
  const boot = { pid: 10, start: [1, 2] };
  const service = new NetworkCaptureService({
    sim: { inventory: async () => ({ devices: [{ udid: A, state: 'Booted' }] }) },
    home,
    trustDevice: async () => {},
    bootResolver: async () => { entered.resolve(); await release.promise; return { [A]: boot }; },
    enabled: true,
  });
  service.setupState = () => null;
  service.helperReady = true;
  const ticking = service.tick();
  await entered.promise;
  const confirming = service.confirmShutdown(A);
  release.resolve();
  await Promise.all([ticking, confirming]);
  assert.equal(service.boots.size, 0);
  assert.equal(service.snapshot(A).state, 'shutdown');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'capture.json'))), { boots: {} });
});
