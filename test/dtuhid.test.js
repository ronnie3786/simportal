import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('native DTUHID messages match the guest typed XPC contract', { skip: process.platform !== 'darwin' }, () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const scratch = mkdtempSync(path.join(tmpdir(), 'simportal-dtuhid-'));
  try {
    const binary = path.join(scratch, 'wire-test');
    const build = spawnSync('clang', ['-fobjc-arc', '-Wall', '-Werror', '-framework', 'Foundation', '-framework', 'CoreGraphics',
      'test/dtuhid-wire.m', 'native/dtuhid.m', '-o', binary], { cwd: root, encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
    const result = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /typed wire contract passed/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
