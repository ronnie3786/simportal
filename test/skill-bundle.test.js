import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ROOT, SKILL_DIR, expectedBundle, checkBundle, syncBundle, validateLocalLinks, archiveBundle } from '../scripts/skill-bundle.js';
import { TOOLS } from '../lib/mcp.js';
import { buildPayload } from '../lib/portal-contract.js';
import { startPayload, BUILD_STEPS, START_STEPS, TERMINAL } from '../lib/portals.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-bundle-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'unrelated-project', 'skills', 'simportal');
  fs.cpSync(SKILL_DIR, dir, { recursive: true });
  return { root, dir };
}
const sha = (content) => `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;

test('portable skill is current, internally linked, hashed and has a standard entry point', () => {
  const manifest = checkBundle();
  const entry = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  assert.match(entry, /^---\nname: simportal\ndescription: [^\n]+\ncompatibility: [^\n]+\n---\n/);
  assert.ok(entry.split('\n').length < 200, 'keep the entry point progressive-disclosure sized');
  for (const [name, digest] of Object.entries(manifest.files)) assert.equal(sha(fs.readFileSync(path.join(SKILL_DIR, name))), digest);
  assert.equal(sha(JSON.stringify(manifest.files)), manifest.contentDigest);
  assert.equal(manifest.protocolVersion, 1);
  const catalog = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'references/mcp-tools.json')));
  assert.deepEqual(catalog.tools, TOOLS.map(({ run, ...schema }) => schema));
  assert.equal(manifest.mcpToolCount, TOOLS.length);
  assert.equal(catalog.tools.some(tool => 'run' in tool), false);
});

test('whole skill copy works outside the checkout with no external local-file dependencies', (t) => {
  const { dir } = fixture(t);
  validateLocalLinks(dir);
  assert.deepEqual(checkBundle(dir), checkBundle());
  const source = fs.readFileSync(path.join(dir, 'references/setup.md'), 'utf8');
  assert.ok(source.includes('(../SKILL.md)'));
  assert.ok(source.includes('(api.md)'));
  assert.equal(source.includes('(docs/'), false);
  assert.equal(source.includes(os.homedir()), false);
});

test('drift and missing references fail closed; sync updates only generated files', (t) => {
  const { dir } = fixture(t);
  const original = fs.readFileSync(path.join(dir, 'SKILL.md'));
  fs.appendFileSync(path.join(dir, 'references/api.md'), '\nstale change\n');
  assert.throws(() => checkBundle(dir), /Stale skill file/);
  fs.unlinkSync(path.join(dir, 'references/builds.md'));
  assert.throws(() => validateLocalLinks(dir), /Broken or escaping link/);
  syncBundle(dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'SKILL.md')), original);
  checkBundle(dir);
  fs.writeFileSync(path.join(dir, 'private-config.json'), '{"not":"for distribution"}');
  assert.throws(() => syncBundle(dir), /Unexpected skill file/);
  assert.throws(() => checkBundle(dir), /Unexpected\/missing/);
  assert.equal(fs.existsSync(path.join(dir, 'private-config.json')), true, 'unknown files must not be deleted');
});

test('bundling rejects symlinks, directory escapes and broken heading links', (t) => {
  const { dir, root } = fixture(t);
  const secret = path.join(root, 'do-not-copy'); fs.writeFileSync(secret, 'synthetic private data');
  const victim = path.join(dir, 'references/api.md');
  fs.unlinkSync(victim); fs.symlinkSync(secret, victim);
  assert.throws(() => syncBundle(dir), /Symlinks/);
  assert.throws(() => archiveBundle(path.join(root, 'blocked.tar.gz'), dir), /Symlinks/);
  assert.equal(fs.existsSync(path.join(root, 'blocked.tar.gz')), false);
  fs.unlinkSync(victim); syncBundle(dir);
  fs.appendFileSync(path.join(dir, 'SKILL.md'), '\n[escape](../../../../do-not-copy)\n');
  assert.throws(() => validateLocalLinks(dir), /Broken or escaping link/);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), expectedBundle().get('SKILL.md') + '\n[missing](references/api.md#invented-anchor)\n');
  assert.throws(() => validateLocalLinks(dir), /Missing anchor/);
});

test('archive extracts as a standalone checked skill and never overwrites existing output', (t) => {
  const { dir, root } = fixture(t);
  const output = path.join(root, 'simportal-skill.tar.gz');
  const result = archiveBundle(output, dir);
  assert.equal(result.contentDigest, checkBundle().contentDigest);
  assert.equal(result.archiveDigest, sha(fs.readFileSync(output)));
  const listing = execFileSync('tar', ['-tzf', output], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(listing.every(name => name.startsWith('simportal/') && !name.includes('..')));
  const extracted = path.join(root, 'extracted'); fs.mkdirSync(extracted);
  execFileSync('tar', ['-xzf', output, '-C', extracted]);
  checkBundle(path.join(extracted, 'simportal'));
  assert.throws(() => archiveBundle(output, dir), /EEXIST/);
  assert.equal(sha(fs.readFileSync(output)), result.archiveDigest);
  assert.throws(() => archiveBundle(path.join(dir, 'nested.tar.gz'), dir), /outside the skill directory/);
});

test('HTTP endpoint documentation covers registered routes including dynamic input actions', () => {
  const api = fs.readFileSync(path.join(ROOT, 'docs/api.md'), 'utf8');
  const agents = fs.readFileSync(path.join(ROOT, 'docs/agents.md'), 'utf8');
  const documented = new Set();
  const normalize = p => p.replace(/:[A-Za-z]+/g, ':param');
  for (const [, methods, route] of (api + '\n' + agents).matchAll(/^\| ([A-Z/]+) \| `([^`]+)` \|/gm)) {
    for (const method of methods.split('/')) documented.add(`${method} ${normalize(route)}`);
  }
  for (const file of ['lib/server.js', 'lib/portal-http.js', 'lib/simulator-http.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const [, method, route] of source.matchAll(/\broute\('([A-Z]+)', '([^']+)'/g)) {
      assert.ok(documented.has(`${method} ${normalize(route)}`), `undocumented ${method} ${route}`);
    }
    for (const [, action] of source.matchAll(/\binputRoute\('([^']+)'/g)) {
      assert.ok(documented.has(`POST /api/devices/:param/${action}`), `undocumented input ${action}`);
    }
  }
  for (const step of [...BUILD_STEPS, ...START_STEPS, 'deleting_simulator']) assert.ok(api.includes('`' + step + '`'), `missing step ${step}`);
  for (const status of ['delete_simulator', 'simulator_deleted']) assert.ok(api.includes('`' + status + '`'), `missing ${status}`);
  for (const status of TERMINAL) assert.ok(api.includes('`' + status + '`'), `missing status ${status}`);
});

test('documented registration and saved-build preview examples satisfy actual validators', () => {
  const jsonBlocks = (file) => [...fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(/```json\n([\s\S]*?)\n```/g)].map(([, source]) => JSON.parse(source));
  const registration = jsonBlocks('docs/builds.md').find(value => value.appPath);
  const preview = jsonBlocks('docs/integration.md').find(value => value.deviceType);
  assert.ok(registration && preview);
  assert.equal(buildPayload(registration).scope.featureId, 'feature-a');
  assert.equal(startPayload(preview).buildId, preview.buildId);
  for (const file of ['docs/api.md', 'docs/portals.md', 'docs/agent-skill.md', 'docs/viewer-protocol.md']) jsonBlocks(file);
});
