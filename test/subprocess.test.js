import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run, simctl, SimctlError } from '../lib/simctl.js';

test('run preserves output, input, and command errors', async () => {
  const out = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello' });
  assert.equal(out.toString(), 'hello');
  await assert.rejects(run(process.execPath, ['-e', 'console.error("fixture failure"); process.exit(2)']), /fixture failure/);
  await assert.rejects(run('/nonexistent-simportal-test-command', []), SimctlError);
});

function alive(pid) {
  try {
    return !execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

for (const failure of ['timeout', 'maxBuffer']) {
  test(`run cleans up a stubborn grandchild on ${failure}`, { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-process-test-'));
    const file = path.join(dir, 'child.pid');
    let pid;
    const childCode = `require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
    const parentCode = `
      const fs = require('fs');
      require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'inherit' });
      process.on('SIGTERM', () => {});
      setInterval(() => {
        if (${JSON.stringify(failure)} === 'maxBuffer' && fs.existsSync(${JSON.stringify(file)})) process.stdout.write(Buffer.alloc(4096));
      }, 10);
    `;
    try {
      const pending = run(process.execPath, ['-e', parentCode], {
        timeout: failure === 'timeout' ? 1500 : 5000,
        maxBuffer: failure === 'maxBuffer' ? 512 : 1024 * 1024,
      });
      await assert.rejects(pending, failure === 'timeout' ? /timed out/ : /maxBuffer/);
      pid = Number(fs.readFileSync(file, 'utf8'));
      for (let i = 0; i < 30 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(alive(pid), false, 'grandchild must not survive its failed command');
    } finally {
      if (!pid && fs.existsSync(file)) pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('simctl checks setup and never invokes simulator commands when setup is incomplete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-setup-test-'));
  const log = path.join(dir, 'calls.jsonl');
  const ready = path.join(dir, 'ready');
  const originalPath = process.env.PATH;
  fs.writeFileSync(path.join(dir, 'xcrun'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'xcodebuild') process.exit(fs.existsSync(${JSON.stringify(ready)}) ? 0 : 1);
process.stdout.write('{"devices":{}}');
`, { mode: 0o700 });
  try {
    process.env.PATH = `${dir}:${originalPath}`;
    await assert.rejects(simctl(['list', '-j']), /Xcode setup is not ready/);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse), [
      ['xcodebuild', '-checkFirstLaunchStatus'],
    ]);
    fs.writeFileSync(ready, '');
    assert.equal((await simctl(['list', '-j'])).toString(), '{"devices":{}}');
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).slice(1), [
      ['xcodebuild', '-checkFirstLaunchStatus'], ['simctl', 'list', '-j'],
    ]);
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
