// Explicit, operator-invoked installation for the pinned Python capture runtime.
// HTTP GET routes never call this module and never download dependencies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, HOME } from './config.js';

function run(command, args, options = {}) {
  const { capture = false, message, ...spawnOptions } = options;
  const result = spawnSync(command, args, { stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', ...spawnOptions });
  if (result.error || result.status !== 0) throw new Error(message || `${path.basename(command)} failed`);
  return result;
}

function uvBinary() {
  for (const candidate of ['uv', path.join(os.homedir(), '.local', 'bin', 'uv')]) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0) return candidate;
  }
  return null;
}

function python312() {
  for (const candidate of ['python3.12', 'python3']) {
    const result = spawnSync(candidate, ['-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")'], { encoding: 'utf8' });
    if (result.status === 0 && result.stdout.trim() === '3.12') return candidate;
  }
  throw new Error('Python 3.12 is required. Install uv (`brew install uv`) or Python 3.12, then run `simportal network setup` again.');
}

function processStart(pid) {
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  return result.status === 0 ? result.stdout.trim() : '';
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function writeJournal(fd, journal) {
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, JSON.stringify(journal) + '\n', 0, 'utf8');
  fs.fsyncSync(fd);
}

function acquireSetupClaim(home, owner) {
  const claim = path.join(home, 'setup.lock.claim');
  const token = crypto.randomUUID();
  let fd;
  try {
    fd = fs.openSync(claim, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Network setup lock coordination is already in progress; setup.lock.claim needs operator review if no setup is running.');
    throw error;
  }
  try {
    writeJournal(fd, { schemaVersion: 1, pid: owner.pid, processStart: owner.processStart, token });
    return { fd, claim, token };
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(claim); } catch {}
    throw error;
  }
}

function releaseSetupClaim(held) {
  try {
    const current = JSON.parse(fs.readFileSync(held.claim, 'utf8'));
    if (current.token !== held.token) throw new Error('Network setup lock coordination changed unexpectedly; setup.lock.claim was left for operator review.');
    fs.unlinkSync(held.claim);
  } finally {
    fs.closeSync(held.fd);
  }
}

function ownedSibling(home, candidate, prefix) {
  return typeof candidate === 'string' && path.dirname(candidate) === home && path.basename(candidate).startsWith(prefix);
}

function removeOwned(candidate, recursive) {
  if (!fs.existsSync(candidate)) return;
  if (recursive) fs.rmSync(candidate, { recursive: true, force: true });
  else fs.unlinkSync(candidate);
}

function recoverJournal(home, journal) {
  const runtime = path.join(home, 'runtime'), manifest = path.join(home, 'runtime.json'), ca = path.join(home, 'ca');
  const valid = {
    staging: ownedSibling(home, journal.staging, 'runtime.install-'),
    metadata: ownedSibling(home, journal.metadata, 'metadata.install-'),
    backupRuntime: ownedSibling(home, journal.backupRuntime, 'runtime.backup-'),
    backupManifest: ownedSibling(home, journal.backupManifest, 'runtime.json.backup-'),
    backupCA: ownedSibling(home, journal.backupCA, 'ca.backup-'),
  };
  if (journal.phase === 'published') {
    if (valid.backupRuntime) removeOwned(journal.backupRuntime, true);
    if (valid.backupManifest) removeOwned(journal.backupManifest, false);
    if (valid.backupCA) removeOwned(journal.backupCA, true);
  } else if (journal.phase !== 'installing') {
    if (valid.backupRuntime && fs.existsSync(journal.backupRuntime)) { removeOwned(runtime, true); fs.renameSync(journal.backupRuntime, runtime); }
    else if (journal.hadRuntime === false) removeOwned(runtime, true);
    if (valid.backupManifest && fs.existsSync(journal.backupManifest)) { removeOwned(manifest, false); fs.renameSync(journal.backupManifest, manifest); }
    else if (journal.hadManifest === false) removeOwned(manifest, false);
    if (journal.publishCA) {
      if (valid.backupCA && fs.existsSync(journal.backupCA)) { removeOwned(ca, true); fs.renameSync(journal.backupCA, ca); }
      else if (journal.hadCA === false) removeOwned(ca, true);
    }
  }
  if (valid.staging) removeOwned(journal.staging, true);
  if (valid.metadata) removeOwned(journal.metadata, true);
}

export function acquireSetupLock(home, journal, { startProcess = processStart, isAlive = processAlive, recover = recoverJournal } = {}) {
  const lock = path.join(home, 'setup.lock');
  journal.lockId ||= crypto.randomUUID();
  const claim = acquireSetupClaim(home, journal);
  let acquired;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lock, 'wx', 0o600);
        writeJournal(fd, journal);
        acquired = { fd, lock, lockId: journal.lockId };
        return acquired;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let stale;
        try { stale = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { throw new Error('Network setup lock is unreadable and needs operator review.'); }
        if (Number.isInteger(stale.pid) && stale.processStart) {
          const observedStart = startProcess(stale.pid);
          if (observedStart === stale.processStart) throw new Error('Another network setup is running.');
          if (!observedStart && isAlive(stale.pid)) throw new Error('Network setup owner identity could not be verified; setup.lock was left unchanged.');
        }
        const moved = `${lock}.stale-${crypto.randomUUID()}`;
        try { fs.renameSync(lock, moved); } catch { continue; }
        try {
          recover(home, stale);
          fs.unlinkSync(moved);
        } catch (recoveryError) {
          try { if (!fs.existsSync(lock)) fs.renameSync(moved, lock); } catch {}
          throw new Error('Stale network setup recovery failed; the journal was preserved for operator review.', { cause: recoveryError });
        }
      }
    }
    throw new Error('Could not acquire the network setup lock.');
  } finally {
    try { releaseSetupClaim(claim); }
    catch (error) {
      if (acquired) {
        try { fs.closeSync(acquired.fd); } catch {}
      }
      throw error;
    }
  }
}

function removeSetupLock(home, held, owner) {
  const claim = acquireSetupClaim(home, owner);
  try {
    const current = JSON.parse(fs.readFileSync(held.lock, 'utf8'));
    if (current.lockId !== held.lockId || current.pid !== owner.pid || current.processStart !== owner.processStart) {
      throw new Error('Network setup lock ownership changed unexpectedly; setup.lock was left for operator review.');
    }
    fs.unlinkSync(held.lock);
  } finally {
    releaseSetupClaim(claim);
  }
}

export function networkSetupState(home = path.join(HOME, 'network'), root = ROOT) {
  const runtime = path.join(home, 'runtime');
  const python = path.join(runtime, 'bin', 'python');
  const manifestPath = path.join(home, 'runtime.json');
  const ca = path.join(home, 'ca', 'mitmproxy-ca-cert.pem');
  if (!fs.existsSync(python) || !fs.existsSync(manifestPath)) return { installed: false, reason: 'runtime_not_installed' };
  if (!fs.existsSync(ca)) return { installed: false, reason: 'ca_not_configured' };
  try {
    const lockPath = path.join(root, 'network', 'runtime-lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const requirements = fs.readFileSync(path.join(root, 'network', 'requirements.txt'));
    if (crypto.createHash('sha256').update(requirements).digest('hex') !== lock.requirementsSha256) return { installed: false, reason: 'runtime_invalid' };
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const valid = manifest.python === lock.python && manifest.requirementsSha256 === lock.requirementsSha256 && JSON.stringify(manifest.packages) === JSON.stringify(lock.packages);
    if (!valid) return { installed: false, reason: 'runtime_invalid' };
    const probe = spawnSync(python, ['-c', [
      'import json,sys',
      'from importlib.metadata import version',
      'from mitmproxy.tools.main import mitmdump',
      'expected=json.load(open(sys.argv[1]))["packages"]',
      'assert sys.version_info[:2] == (3, 12)',
      'assert all(version(name) == value for name, value in expected.items())',
      'print("ok")',
    ].join(';'), lockPath], { encoding: 'utf8', timeout: 5000 });
    return probe.status === 0 && probe.stdout.trim() === 'ok' ? { installed: true } : { installed: false, reason: 'runtime_invalid' };
  } catch { return { installed: false, reason: 'runtime_invalid' }; }
}

export function installNetworkRuntime({ home = path.join(HOME, 'network'), root = ROOT } = {}) {
  if (process.platform !== 'darwin') throw new Error('SimPortal network capture requires macOS.');
  if (networkSetupState(home, root).installed) return { installed: true, changed: false };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const runtime = path.join(home, 'runtime');
  const staging = path.join(home, `runtime.install-${crypto.randomUUID()}`);
  const metadata = path.join(home, `metadata.install-${crypto.randomUUID()}`);
  const backup = path.join(home, `runtime.backup-${crypto.randomUUID()}`);
  const backupManifest = path.join(home, `runtime.json.backup-${crypto.randomUUID()}`);
  const backupCA = path.join(home, `ca.backup-${crypto.randomUUID()}`);
  const processStartValue = processStart(process.pid);
  if (!processStartValue) throw new Error('Could not fence the network setup process.');
  const journal = { schemaVersion: 1, pid: process.pid, processStart: processStartValue, phase: 'installing', staging, metadata, backupRuntime: backup, backupManifest, backupCA };
  const held = acquireSetupLock(home, journal);
  let recovered = false;
  try {
    const requirements = path.join(root, 'network', 'requirements.txt');
    const lock = path.join(root, 'network', 'runtime-lock.json');
    const uv = uvBinary();
    if (uv) {
      run(uv, ['venv', '--python', '3.12', staging], { timeout: 120_000, message: 'Could not create the private Python 3.12 runtime with uv.' });
      run(uv, ['pip', 'install', '--require-hashes', '--python', path.join(staging, 'bin', 'python'), '-r', requirements], { timeout: 600_000, message: 'Could not install the hash-locked network capture packages.' });
    } else {
      run(python312(), ['-m', 'venv', staging], { timeout: 120_000, message: 'Could not create the private Python runtime.' });
      run(path.join(staging, 'bin', 'python'), ['-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '-r', requirements], { timeout: 600_000, message: 'Could not install the hash-locked network capture packages.' });
    }
    run(path.join(staging, 'bin', 'python'), [path.join(root, 'network', 'setup.py'), '--state', metadata, '--lock', lock], { timeout: 60_000, message: 'Could not create SimPortal’s private capture CA.' });
    journal.phase = 'prepared';
    journal.hadRuntime = fs.existsSync(runtime);
    journal.hadManifest = fs.existsSync(path.join(home, 'runtime.json'));
    journal.hadCA = fs.existsSync(path.join(home, 'ca', 'mitmproxy-ca-cert.pem'));
    journal.publishCA = !journal.hadCA;
    writeJournal(held.fd, journal);
    if (journal.hadRuntime) fs.renameSync(runtime, backup);
    if (journal.hadManifest) fs.renameSync(path.join(home, 'runtime.json'), backupManifest);
    if (journal.publishCA && fs.existsSync(path.join(home, 'ca'))) fs.renameSync(path.join(home, 'ca'), backupCA);
    journal.phase = 'old_moved'; writeJournal(held.fd, journal);
    fs.renameSync(staging, runtime);
    journal.phase = 'runtime_published'; writeJournal(held.fd, journal);
    if (journal.publishCA) fs.renameSync(path.join(metadata, 'ca'), path.join(home, 'ca'));
    fs.renameSync(path.join(metadata, 'runtime.json'), path.join(home, 'runtime.json'));
    journal.phase = 'published'; writeJournal(held.fd, journal);
    recoverJournal(home, journal);
    recovered = true;
    return { installed: true, changed: true };
  } catch (error) {
    try {
      recoverJournal(home, journal);
      recovered = true;
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], 'Network runtime installation failed and rollback could not complete; setup.lock was preserved.');
    }
    throw error;
  } finally {
    fs.closeSync(held.fd);
    if (recovered) {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
      if (fs.existsSync(metadata)) fs.rmSync(metadata, { recursive: true, force: true });
      removeSetupLock(home, held, journal);
    }
  }
}
