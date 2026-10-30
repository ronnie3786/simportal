import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPortalAdapter, slimSettings } from '../lib/portal-runtime.js';

const runtime = { id: 'runtime', platform: 'iOS', version: '27.0', supportedDeviceTypes: ['type'] };

function fixture(t, slim, { failSlim = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-slim-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const udid = crypto.randomUUID().toUpperCase();
  const devices = [{ udid, name: 'Preview', runtime, deviceType: { id: 'type' }, state: 'Shutdown', booted: false }];
  const calls = [];
  const boot = () => Object.assign(devices[0], { booted: true, state: 'Booted' });
  const sim = {
    async run(cmd, args, opts) {
      calls.push(['run', cmd, ...args, opts?.timeout]);
      if (failSlim) throw new Error('simslim: the disable overrides did not survive the reboot');
      boot();
      return Buffer.from('Done.');
    },
    async inventory() { return { devices, deviceTypes: [{ id: 'type' }], runtimes: [runtime] }; },
    async boot(id) { calls.push(['boot', id]); boot(); },
    invalidate() { calls.push(['invalidate']); },
  };
  const adapter = createPortalAdapter({ sim, sessions: {}, helperPath: path.join(dir, 'helper'), dir, settings: { minFreeBytes: 0, slim }, releaseStream: async () => {} });
  const portal = { id: crypto.randomUUID(), owned: true, udid, device: { type: { id: 'type' }, runtime } };
  return { adapter, portal, calls, udid };
}

test('slimming is off unless enabled is exactly true', () => {
  assert.deepEqual(slimSettings(undefined), { enabled: false });
  assert.deepEqual(slimSettings({ enabled: 'yes', binary: 'relative/simslim' }), { enabled: false });
  assert.deepEqual(slimSettings({ enabled: true }), { enabled: true, binary: 'simslim', profile: null, timeoutMs: 600_000 });
  assert.throws(() => slimSettings({ enabled: true, binary: 'bin/simslim' }), /absolute path/);
  assert.throws(() => slimSettings({ enabled: true, profile: 'ci.json' }), /absolute path/);
  assert.throws(() => slimSettings({ enabled: true, timeoutMs: 5 }), /timeoutMs/);
  assert.throws(() => slimSettings([]), /must be an object/);
});

test('a disabled setting boots stock and runs nothing else', async (t) => {
  const f = fixture(t, undefined);
  const receipt = await f.adapter.perform('booting', { portal: f.portal, payload: {} });
  assert.deepEqual(f.calls, [['boot', f.udid]]);
  assert.deepEqual(receipt, { udid: f.udid, state: 'Booted' });
});

test('an enabled setting slims exactly the owned device, then confirms the boot', async (t) => {
  const f = fixture(t, { enabled: true, binary: '/opt/simslim/bin/simslim', profile: '/etc/simportal/previews.json', timeoutMs: 60_000 });
  const receipt = await f.adapter.perform('booting', { portal: f.portal, payload: {} });
  assert.deepEqual(f.calls[0], ['run', '/opt/simslim/bin/simslim', 'on', f.udid, '--profile', '/etc/simportal/previews.json', 60_000]);
  assert.deepEqual(f.calls.slice(1), [['invalidate'], ['boot', f.udid]]);
  assert.deepEqual(receipt, { udid: f.udid, state: 'Booted', slim: { applied: true, profile: 'previews.json' } });
});

test('a slimming failure falls back to a stock boot and is recorded', async (t) => {
  const f = fixture(t, { enabled: true, binary: '/opt/simslim/bin/simslim' }, { failSlim: true });
  const receipt = await f.adapter.perform('booting', { portal: f.portal, payload: {} });
  assert.deepEqual(f.calls.map((c) => c[0]), ['run', 'invalidate', 'boot']);
  assert.equal(receipt.state, 'Booted');
  assert.equal(receipt.slim.applied, false);
  assert.match(receipt.slim.error, /did not survive the reboot/);
});

test('an invalid setting is refused at startup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-slim-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => createPortalAdapter({ sim: {}, sessions: {}, helperPath: '/x', dir, settings: { slim: { enabled: true, binary: 'simslim-dev' } }, releaseStream: async () => {} }), /absolute path/);
});
