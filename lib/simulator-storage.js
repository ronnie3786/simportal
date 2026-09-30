// Simulator devices on this host: what exists, how much it holds, when it was last used and
// whether it can be deleted right now. Staleness is a suggestion for a person to confirm,
// never automatic deletion. Deletion itself is a durable operation in portals.js.
import { TERMINAL } from './portal-contract.js';

export const STALE_DAYS = 7;
const DAY = 86_400_000;

const latest = (...stamps) => stamps.filter((s) => Number.isFinite(Date.parse(s))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;

/** Live reasons a device cannot be deleted now. Rechecked immediately before the effect. */
export function liveBlockers(record, session) {
  const reasons = [];
  if (record.state !== 'Shutdown') reasons.push(`${record.name} is ${record.state}. Shut it down first.`);
  if (session?.info || session?.viewers?.size) reasons.push(`${record.name} has an active streaming session.`);
  return reasons;
}

/** Ledger reasons: work SimPortal is still doing with this device's preview. */
export function ledgerBlockers(portal, operation) {
  if (!portal || !operation) return [];
  if (!TERMINAL.has(operation.status)) return [`Preview ${portal.name} has an operation in progress.`];
  return [];
}

/**
 * One row of the simulator overview, from a fresh device record plus SimPortal's own state.
 * `ledgerReasons` come from PortalService.simulatorBlockers for the same UDID.
 */
export function simulatorRow(record, { portal = null, session = null, state = {}, ledgerReasons = [], deletion = null, now = Date.now(), staleDays = STALE_DAYS } = {}) {
  const stamp = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  // CoreSimulator only records the last boot. SimPortal adds what it saw: its own use of a
  // device and every time it observed the device running, so a long-running device that
  // was shut down recently is not mistaken for an old one.
  const lastUsedAt = latest(record.lastUsedAt, stamp(state.recent?.[record.udid]), stamp(state.lastSeenBooted?.[record.udid]), record.state === 'Booted' ? stamp(now) : null);
  const lastActivityAt = lastUsedAt || record.createdAt || null;
  const idleDays = lastActivityAt ? Math.max(0, Math.floor((now - Date.parse(lastActivityAt)) / DAY)) : null;
  const pinned = (state.pinned || []).includes(record.udid);
  const aliases = Object.entries(state.aliases || {}).filter(([, udid]) => udid === record.udid).map(([alias]) => alias);
  const focused = state.focus === record.udid;
  const blockers = [...new Set([...liveBlockers(record, session), ...ledgerReasons])];
  // Pinned, aliased and focused devices are ones people or agents name on purpose.
  const kept = pinned || aliases.length > 0 || focused;
  // A device whose runtime is missing can't boot; its runtime may only be unmounted, so the
  // idle rule still applies.
  const unusable = !record.available;
  const stale = blockers.length === 0 && !kept && idleDays !== null && idleDays >= staleDays;
  return {
    udid: record.udid,
    name: record.name,
    state: record.state,
    available: record.available,
    availabilityError: record.availabilityError,
    deviceType: record.deviceType,
    runtime: record.runtime,
    family: record.family,
    dataBytes: record.dataBytes,
    logBytes: record.logBytes,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    lastActivityAt,
    idleDays,
    pinned,
    aliases,
    focused,
    streaming: !!session,
    viewers: session ? [...(session.viewers || [])].filter((v) => !v.probe).length : 0,
    owner: portal ? { kind: 'simportal_preview', portalId: portal.id, name: portal.name, status: portal.status, buildId: portal.buildId || null, scope: portal.scope ? { projectId: portal.scope.projectId, featureId: portal.scope.featureId, checkpointLabel: portal.scope.checkpointLabel } : null } : null,
    deletion,
    stale,
    staleReason: stale ? (unusable ? 'unavailable' : 'unused') : null,
    deletable: blockers.length === 0,
    blockers,
  };
}

/** Stale first (longest idle first), then everything else by most recent activity. */
export function sortRows(rows) {
  const at = (r) => Date.parse(r.lastActivityAt) || 0;
  return [...rows].sort((a, b) => (b.stale - a.stale) || (a.stale ? at(a) - at(b) : at(b) - at(a)) || a.name.localeCompare(b.name));
}

export function totals(rows) {
  const sum = (list) => list.reduce((n, r) => n + (r.dataBytes || 0), 0);
  const stale = rows.filter((r) => r.stale);
  return { count: rows.length, bytes: sum(rows), bootedCount: rows.filter((r) => r.state === 'Booted').length, staleCount: stale.length, staleBytes: sum(stale), sizesComplete: rows.every((r) => r.dataBytes !== null) };
}
