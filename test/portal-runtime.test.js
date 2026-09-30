import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { stageApp, permittedApp, inspectApp, newerThan, validAvcConfig, validKeyframe, probeStream, createPortalAdapter, appProcessListed } from '../lib/portal-runtime.js';
import { PKT } from '../lib/bridge.js';

async function dir(t) { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-artifact-test-')); t.after(() => fs.rm(d, { recursive: true, force: true })); return d; }
const limits = { maxBytes: 1024, reserveBytes: 100, freeBytes: async () => 10000 };
const plist = { CFBundleExecutable: 'Example', CFBundleIdentifier: 'example.App', CFBundlePackageType: 'APPL', CFBundleSupportedPlatforms: ['iPhoneSimulator'], MinimumOSVersion: '26.0', CFBundleVersion: '1' };
const appInfo = (overrides = {}, platform = 'IOSSIMULATOR', architectures = 'arm64') => async (cmd, args) => Buffer.from(cmd === 'plutil' ? JSON.stringify({ ...plist, ...overrides }) : args[0] === 'lipo' ? architectures : `platform ${platform}\nminos 26.0\nsdk 26.2`);
async function app(t) { const root = await dir(t), source = path.join(root, 'Example.app'); await fs.mkdir(source); await fs.writeFile(path.join(source, 'Example'), 'binary', { mode: 0o755 }); await fs.writeFile(path.join(source, 'Info.plist'), 'plist'); return { root, source }; }

test('immutable staged content and digest survive source changes; executable bits retained', async (t) => {
  const { root, source } = await app(t);
  const a = await stageApp(source, path.join(root, 'First.app'), limits);
  const b = await stageApp(source, path.join(root, 'Second.app'), limits);
  assert.equal(a.digest, b.digest);
  await fs.writeFile(path.join(source, 'Example'), 'changed');
  assert.equal(await fs.readFile(path.join(root, 'First.app/Example'), 'utf8'), 'binary');
  assert.ok((await fs.stat(path.join(root, 'First.app/Example'))).mode & 0o100);
  assert.equal((await fs.stat(path.join(root, 'First.app/Example'))).mode & 0o222, 0);
  const c = await stageApp(source, path.join(root, 'Third.app'), limits);
  assert.notEqual(a.digest, c.digest);
});

test('artifact roots are opt-in, resolve symlinks, and reject sibling-prefix escapes', async (t) => {
  const { root, source } = await app(t);
  assert.equal(await permittedApp(source, [root]), await fs.realpath(source));
  await assert.rejects(permittedApp(source, []), { code: 'artifact_roots_required' });
  await assert.rejects(permittedApp(source, [`${root}-other`]), { code: 'artifact_not_allowed' });
  const allowed = path.join(root, 'allowed'); await fs.mkdir(allowed);
  await fs.symlink(source, path.join(allowed, 'Linked.app'));
  await assert.rejects(permittedApp(path.join(allowed, 'Linked.app'), [allowed]), { code: 'artifact_not_allowed' });
});

test('staging rejects symlinks, oversize apps, and insufficient reserve without partial copy', async (t) => {
  const { root, source } = await app(t);
  let dest = path.join(root, 'TooBig.app');
  await assert.rejects(stageApp(source, dest, { ...limits, maxBytes: 1 }), { code: 'artifact_too_large' });
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
  dest = path.join(root, 'NoSpace.app');
  await assert.rejects(stageApp(source, dest, { ...limits, freeBytes: async () => 101 }), { code: 'artifact_too_large' });
  await fs.symlink('Example', path.join(source, 'link'));
  await assert.rejects(stageApp(source, path.join(root, 'Linked.app'), limits), { code: 'unsafe_artifact' });
});

test('app preflight rejects device platform, missing architecture and newer minimum OS', async (t) => {
  const { source } = await app(t);
  const opts = { runtime: { version: '26.2' }, arch: 'arm64' };
  const good = await inspectApp(source, { ...opts, run: appInfo() });
  assert.equal(good.bundleId, 'example.App');
  await assert.rejects(inspectApp(source, { ...opts, run: appInfo({}, 'IOS') }), { code: 'device_build' });
  await assert.rejects(inspectApp(source, { ...opts, run: appInfo({}, 'IOSSIMULATOR', 'x86_64') }), { code: 'architecture_mismatch' });
  await assert.rejects(inspectApp(source, { ...opts, run: appInfo({ MinimumOSVersion: '27.0' }) }), { code: 'deployment_target' });
  await assert.rejects(inspectApp(source, { ...opts, run: appInfo({ CFBundleExecutable: '../other' }) }), { code: 'invalid_app' });
  assert.equal(newerThan('26.10', '26.2'), true);
});

function configPacket() {
  const codec = Buffer.from('avc1.640c33');
  const head = Buffer.alloc(6 + codec.length); head.writeUInt16BE(codec.length); codec.copy(head, 2); head.writeUInt16BE(1206, 2 + codec.length); head.writeUInt16BE(2622, 4 + codec.length);
  return Buffer.concat([head, Buffer.from([1, 100, 12, 51, 255, 225, 0, 2, 0x67, 1, 1, 0, 2, 0x68, 1])]);
}
function framePacket() { const b = Buffer.alloc(15); b[0] = 1; b.writeUInt32BE(2, 9); b[13] = 0x65; b[14] = 1; return b; }
class Session extends EventEmitter {
  constructor(send) { super(); this.info = { width: 1206, height: 2622 }; this.viewers = new Set(); this.send = send; }
  addViewer(v) { this.viewers.add(v); this.send(v); }
  removeViewer(v) { this.viewers.delete(v); }
}
const send = (viewer, kind, data) => viewer.ws.sendParts([Buffer.from([kind]), data]);

test('H.264 probe requires valid config and an IDR frame, and releases encoding demand', async () => {
  assert.equal(validAvcConfig(configPacket()), true);
  assert.equal(validKeyframe(framePacket()), true);
  assert.equal(validKeyframe(Buffer.from([1])), false);
  assert.equal(validAvcConfig(Buffer.alloc(128)), false);
  const s = new Session((v) => { send(v, PKT.H264_CONFIG, configPacket()); send(v, PKT.H264_FRAME, framePacket()); });
  const result = await probeStream({ get: async () => s }, {}, { timeoutMs: 100 });
  assert.equal(result.kind, 'encoded_h264_keyframe');
  assert.equal(result.clientDisplayed, false);
  assert.equal(s.viewers.size, 0);
  assert.equal(s.listenerCount('exit'), 0);
});

test('helper readiness/config alone is not stream readiness; timeout and exit release probe', async () => {
  const s = new Session((v) => send(v, PKT.H264_CONFIG, configPacket()));
  await assert.rejects(probeStream({ get: async () => s }, {}, { timeoutMs: 10 }), { code: 'stream_unavailable' });
  assert.equal(s.viewers.size, 0);
  const gone = new Session(() => queueMicrotask(() => gone.emit('exit')));
  await assert.rejects(probeStream({ get: async () => gone }, {}, { timeoutMs: 100 }), { code: 'stream_unavailable' });
  assert.equal(gone.viewers.size, 0);
});

test('app process observation matches both exact PID and bundle label in the owned simulator', () => {
  const list = 'PID Status Label\n42 0 UIKitApplication:example.App[abc][rb-legacy]\n- 0 UIKitApplication:other.App[def]\n';
  assert.equal(appProcessListed(list, 'example.App', 42), true);
  assert.equal(appProcessListed(list, 'example.App', 99), false);
  assert.equal(appProcessListed(list, 'example', 42), false);
  assert.equal(appProcessListed(list, 'other.App', 42), false);
});

test('late helper startup after probe timeout never attaches a leaked subscription', async () => {
  let ready;
  const s = new Session(() => {});
  await assert.rejects(probeStream({ get: () => new Promise((r) => { ready = r; }) }, {}, { timeoutMs: 10 }));
  ready(s); await new Promise((r) => setImmediate(r));
  assert.equal(s.viewers.size, 0);
});

test('readiness fails when the exact app exits after a frame or the helper has changed', async (t) => {
  const root = await dir(t), helper = path.join(root, 'helper');
  await fs.writeFile(helper, 'helper');
  const udid = 'AA123456-1234-1234-1234-123456789ABC';
  const device = { udid, runtime: { id: 'runtime' }, deviceType: { id: 'type' } };
  const session = new Session((v) => { send(v, PKT.H264_CONFIG, configPacket()); send(v, PKT.H264_FRAME, framePacket()); });
  const sim = { inventory: async () => ({ devices: [device] }), simctl: async () => Buffer.from('- 0 UIKitApplication:example.App[abc]\n') };
  const adapter = createPortalAdapter({ sim, sessions: { get: async () => session }, helperPath: helper, dir: root, settings: {}, releaseStream: async () => {} });
  const portal = { id: crypto.randomUUID(), udid, owned: true, device: { runtime: { id: 'runtime' }, type: { id: 'type' } }, artifact: { bundleId: 'example.App' }, toolchain: { helperDigest: `sha256:${crypto.createHash('sha256').update('helper').digest('hex')}` } };
  const context = { portal, payload: {}, operation: { steps: [{ name: 'launching', receipt: { pid: 42 } }] } };
  await assert.rejects(adapter.perform('checking_stream', context), { code: 'app_exited' });
  assert.equal(session.viewers.size, 0);
  portal.toolchain.helperDigest = 'sha256:other';
  await assert.rejects(adapter.perform('checking_stream', context), { code: 'toolchain_changed' });
});

test('runtime selection is exact and compatible; no low-disk side effects', async (t) => {
  const { root, source } = await app(t), helper = path.join(root, 'helper');
  await fs.writeFile(helper, 'helper');
  const runtime = { id: 'runtime', platform: 'iOS', version: '26.2', supportedDeviceTypes: ['type'] };
  const calls = [];
  const sim = { run: async (cmd, args) => cmd === helper ? Buffer.from(JSON.stringify({ ok: true, xcode: 'fixture', developerDir: '/fixture', coreSimulator: 'fixture' })) : appInfo()(cmd, args), inventory: async () => ({ deviceTypes: [{ id: 'type' }], runtimes: [runtime] }), create: async () => calls.push('create') };
  const make = (settings) => createPortalAdapter({ sim, sessions: {}, helperPath: helper, dir: root, settings: { artifactRoots: [root], minFreeBytes: 0, ...settings }, releaseStream: async () => {} });
  const payload = { appPath: source, deviceType: 'type', runtime: 'runtime' };
  const a = make({});
  const portal = { id: 'AA123456-1234-1234-1234-123456789ABC' };
  const valid = await a.perform('validating', { portal, payload });
  assert.equal(valid.device.runtime.id, 'runtime');
  await assert.rejects(a.perform('validating', { portal, payload: { ...payload, runtime: 'run' } }), { code: 'incompatible_runtime' });
  const noDisk = make({ minFreeBytes: Number.MAX_SAFE_INTEGER });
  await assert.rejects(noDisk.perform('validating', { portal, payload }), { code: 'low_disk' });
  await assert.rejects(noDisk.perform('validating_build', { portal: null, build: { id: portal.id }, payload }), { code: 'low_disk' });
  await assert.rejects(noDisk.perform('creating_simulator', { portal, payload }), { code: 'low_disk', noEffect: true });
  assert.deepEqual(calls, []);
});
