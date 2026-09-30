// Only ledger-owned artifact directories are measurable/removable here. Intake roots,
// DerivedData, simulator devices and arbitrary caller paths are never deletion targets.
import fs from 'node:fs/promises';
import path from 'node:path';
import { problem, UUID } from './portal-contract.js';

export const CLEANUP_AGE_DAYS = 14;
export function oldBuild(build, at = Date.now()) {
  const created = Date.parse(build.createdAt);
  return Number.isFinite(created) && at - created >= CLEANUP_AGE_DAYS * 86400000;
}

async function directory(dir, id) {
  if (!UUID.test(id)) throw problem('invalid_request', 'Invalid build ID.', 400);
  let current = await fs.realpath(dir);
  // Reject symlinked namespaces as well as a symlinked build root. No caller paths.
  for (const component of ['artifacts', 'builds', id]) {
    current = path.join(current, component);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw problem('unsafe_artifact', 'Managed build storage was replaced or contains a symlink. Manual inspection required.', 409);
  }
  return current;
}

export async function measureBuild(dir, id, budget = { remaining: 20010, deadline: Date.now() + 10000 }) {
  const root = await directory(dir, id);
  if (!root) return { bytes: 0, entries: 0, present: false };
  let bytes = 0, entries = 0;
  async function visit(file) {
    if (--budget.remaining < 0 || Date.now() > budget.deadline) throw problem('scan_limit', 'Storage scan limit reached. Refresh or inspect this build individually.', 409);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw problem('unsafe_artifact', 'Unexpected entry in managed build storage. Manual inspection required.', 409);
    entries++;
    if (stat.isFile()) bytes += stat.size;
    else {
      const handle = await fs.opendir(file);
      for await (const entry of handle) await visit(path.join(file, entry.name));
    }
  }
  await visit(root);
  return { bytes, entries, present: true };
}

export async function removeBuild(dir, id) {
  const before = await measureBuild(dir, id);
  const root = await directory(dir, id);
  if (root) {
    // fs.rm does not follow leaf symlinks. Parent namespaces above are private and
    // validated; the service holds the lifecycle admission fence for this build.
    await fs.rm(root, { recursive: true, force: true });
    const parent = await fs.open(path.dirname(root), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
  if (await directory(dir, id)) throw problem('deletion_unconfirmed', 'Build directory is still present. Inspect the retained cleanup operation.');
  return { removed: true, observedBytesBefore: before.bytes, simulatorDataRetained: true, intakeRetained: true, physicalBytesReclaimed: null };
}
