import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireSetupLock } from '../lib/network-setup.js';

test('setup lock preserves a live owner when process metadata lookup is unavailable', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-setup-lock-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lock = path.join(home, 'setup.lock');
  const staging = path.join(home, 'runtime.install-fixture');
  fs.mkdirSync(staging);
  const stale = { pid: 42, processStart: 'recorded-start', phase: 'installing', staging };
  fs.writeFileSync(lock, JSON.stringify(stale));
  let recovered = false;
  assert.throws(() => acquireSetupLock(home, { pid: 43, processStart: 'new-start' }, {
    startProcess: () => '',
    isAlive: () => true,
    recover: () => { recovered = true; },
  }), /could not be verified/);
  assert.equal(recovered, false);
  assert.equal(fs.existsSync(staging), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), stale);
});

test('setup lock coordination blocks stale recovery while another lock transition is in progress', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-setup-lock-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lock = path.join(home, 'setup.lock');
  const stale = { pid: 42, processStart: 'stale-start', phase: 'installing' };
  fs.writeFileSync(lock, JSON.stringify(stale));
  fs.writeFileSync(path.join(home, 'setup.lock.claim'), JSON.stringify({ token: 'other-transition' }));
  let inspected = false;
  assert.throws(() => acquireSetupLock(home, { pid: 43, processStart: 'new-start' }, {
    startProcess: () => { inspected = true; return ''; },
    isAlive: () => false,
  }), /coordination is already in progress/);
  assert.equal(inspected, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), stale);
});
