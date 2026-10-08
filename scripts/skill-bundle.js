#!/usr/bin/env node
// Offline, dependency-free skill packaging. Never contacts/starts SimPortal or installs skills.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { TOOLS } from '../lib/mcp.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SKILL_DIR = path.join(ROOT, 'skills/simportal');
export const SOURCES = new Map([
  ['README.md', 'references/setup.md'],
  ['SECURITY.md', 'references/security.md'],
  ['LICENSE', 'LICENSE'],
  ...['api', 'integration', 'agent-skill', 'agents', 'builds', 'portals', 'viewer-protocol', 'how-it-works', 'network'].map(name => [`docs/${name}.md`, `references/${name}.md`]),
]);
const hash = (value) => `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const slash = (value) => value.split(path.sep).join('/');
const links = /\[[^\]]*\]\(([^\s)]+)\)/g;
const external = (value) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);

function readRegular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error(`Expected a bounded regular file: ${file}`);
  return fs.readFileSync(file, 'utf8');
}
function rewriteLinks(content, source, destination) {
  return content.replace(links, (match, href) => {
    if (external(href) || href.startsWith('#')) return match;
    const [file, fragment] = href.split('#');
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(source), file));
    const mapped = target === 'skills/simportal/SKILL.md' ? 'SKILL.md' : SOURCES.get(target);
    if (!mapped) throw new Error(`Unbundled reference in ${source}: ${href}`);
    const relative = path.posix.relative(path.posix.dirname(destination), mapped);
    return match.replace(`(${href})`, `(${relative}${fragment === undefined ? '' : '#' + fragment})`);
  });
}

export function expectedBundle(root = ROOT) {
  const files = new Map([['SKILL.md', readRegular(path.join(root, 'skills/simportal/SKILL.md'))]]);
  for (const [source, destination] of SOURCES) {
    let content = readRegular(path.join(root, source));
    if (source.endsWith('.md')) content = `<!-- Bundled from ${source}; regenerate with npm run skill:sync in SimPortal. -->\n\n` + rewriteLinks(content, source, destination);
    files.set(destination, content);
  }
  const pkg = JSON.parse(readRegular(path.join(root, 'package.json')));
  files.set('references/mcp-tools.json', json({ server: 'simportal', simPortalProtocolVersion: 1, tools: TOOLS.map(({ run, ...tool }) => tool) }));
  const digests = Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, content]) => [name, hash(content)]));
  files.set('bundle-manifest.json', json({ schemaVersion: 1, name: 'simportal', packageVersion: pkg.version, protocolVersion: 1, mcpToolCount: TOOLS.length, contentDigest: hash(JSON.stringify(digests)), files: digests }));
  return files;
}

export function listBundleFiles(dir) {
  const files = [];
  let entries = 0;
  function visit(current) {
    if (++entries > 256 || path.relative(dir, current).split(path.sep).length > 8) throw new Error('Skill directory exceeds the packaging scan bound.');
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error(`Symlinks are not packaged: ${current}`);
    if (stat.isDirectory()) for (const name of fs.readdirSync(current).sort()) visit(path.join(current, name));
    else if (stat.isFile()) files.push(slash(path.relative(dir, current)));
    else throw new Error(`Non-regular bundle entry: ${current}`);
  }
  visit(dir);
  return files;
}

export function validateLocalLinks(dir) {
  const files = listBundleFiles(dir), available = new Set(files);
  for (const name of files.filter(f => f.endsWith('.md'))) {
    const content = readRegular(path.join(dir, name));
    for (const [, href] of content.matchAll(links)) {
      if (external(href)) continue;
      const [file, fragment] = href.split('#');
      const target = file ? path.posix.normalize(path.posix.join(path.posix.dirname(name), file)) : name;
      if (path.posix.isAbsolute(file || '') || !available.has(target)) throw new Error(`Broken or escaping link in ${name}: ${href}`);
      if (fragment && target.endsWith('.md')) {
        // GitHub-style heading IDs, including duplicate headings. Ignore fenced examples.
        let fenced = false;
        const counts = new Map(), anchors = new Set();
        for (const line of readRegular(path.join(dir, target)).split('\n')) {
          if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
          const heading = !fenced && line.match(/^#{1,6}\s+(.+)$/);
          if (!heading) continue;
          const slug = heading[1].toLowerCase().replace(/[^\p{L}\p{N}_\-\s]/gu, '').replace(/\s/g, '-');
          const count = counts.get(slug) || 0; counts.set(slug, count + 1);
          anchors.add(slug + (count ? '-' + count : ''));
        }
        if (!anchors.has(decodeURIComponent(fragment))) throw new Error(`Missing anchor in ${name}: ${href}`);
      }
    }
  }
}

export function checkBundle(dir = SKILL_DIR, expected = expectedBundle()) {
  const actual = listBundleFiles(dir);
  if (actual.length !== expected.size || actual.some(name => !expected.has(name))) throw new Error('Unexpected/missing skill files. Review the directory; run npm run skill:sync for generated references.');
  for (const [name, content] of expected) if (readRegular(path.join(dir, name)) !== content) throw new Error(`Stale skill file: ${name}. Run npm run skill:sync.`);
  validateLocalLinks(dir);
  return JSON.parse(expected.get('bundle-manifest.json'));
}

export function syncBundle(dir = SKILL_DIR, expected = expectedBundle()) {
  // Only named, generated files can be replaced. Unknown files/symlinks need human review.
  for (const name of listBundleFiles(dir)) if (!expected.has(name)) throw new Error(`Unexpected skill file; not removed or packaged: ${name}`);
  if (readRegular(path.join(dir, 'SKILL.md')) !== expected.get('SKILL.md')) throw new Error('Customized skill entry point differs; no generated files were changed.');
  for (const [name, content] of expected) {
    if (name === 'SKILL.md') continue; // hand-authored entry point
    const destination = path.join(dir, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }
  return checkBundle(dir, expected);
}

export function archiveBundle(output, dir = SKILL_DIR, expected = expectedBundle()) {
  const manifest = checkBundle(dir, expected);
  if (path.basename(dir) !== 'simportal') throw new Error('Bundle directory must be named simportal.');
  output = path.resolve(output);
  if (!output.endsWith('.tar.gz')) throw new Error('Archive output must end in .tar.gz.');
  const relative = path.relative(dir, output);
  if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Archive output must be outside the skill directory.');
  // O_EXCL protects pre-existing output, including symlinks; stdout goes directly to our file.
  const fd = fs.openSync(output, 'wx', 0o600);
  let staging;
  try {
    // Archive checked in-memory bytes, never a live directory that could change mid-tar.
    staging = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-skill-'));
    for (const [name, content] of expected) {
      const destination = path.join(staging, 'simportal', name);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, content, { flag: 'wx' });
    }
    const result = spawnSync('tar', ['-czf', '-', '-C', staging, 'simportal'], { stdio: ['ignore', fd, 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' }, timeout: 30000 });
    if (result.error || result.status !== 0) throw new Error('System tar could not create the skill archive.');
    fs.fsyncSync(fd);
  } catch (error) {
    fs.unlinkSync(output); throw error;
  } finally {
    fs.closeSync(fd);
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
  return { output, contentDigest: manifest.contentDigest, archiveDigest: hash(fs.readFileSync(output)), files: expected.size };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let result;
    if (args.length === 1 && args[0] === '--sync') result = syncBundle();
    else if (args.length === 1 && args[0] === '--check') result = checkBundle();
    else if (args.length === 2 && args[0] === '--archive') result = archiveBundle(args[1]);
    else throw new Error('Usage: node scripts/skill-bundle.js --sync | --check | --archive /output/simportal-skill.tar.gz');
    console.log(json({ ok: true, ...result }));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
