// Durable, single-writer portal operations. SQLite commits intent before effects and receipts
// before publication. Recovery is deliberately conservative: never replay an uncertain effect.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { PortalError, problem, UUID, TERMINAL, string, object, requestId, buildPayload, SCOPE_KEYS, scopeId } from './portal-contract.js';
export { PortalError, problem, TERMINAL } from './portal-contract.js';
import { oldBuild, CLEANUP_AGE_DAYS } from './build-storage.js';
import { ledgerBlockers } from './simulator-storage.js';

export const BUILD_STEPS = ['validating_build', 'staging_build'];
export const START_STEPS = ['validating', 'staging_app', 'creating_simulator', 'booting', 'installing', 'launching', 'checking_stream'];
const EFFECTS = new Set(['creating_simulator', 'booting', 'installing', 'launching', 'shutting_down', 'deleting_build', 'deleting_simulator']);
const now = () => new Date().toISOString();
const clone = (x) => structuredClone(x);
// A simulator deletion belongs to its preview when SimPortal created the device; otherwise
// it gets its own record under `simulators`, keyed by the exact UDID.
const resource = (state, op) => op.portalId ? state.portals[op.portalId] : op.buildId ? state.builds[op.buildId] : state.simulators?.[op.udid];
export function startPayload(body) {
  object(body, ['requestId', 'name', 'appPath', 'buildId', 'deviceType', 'runtime', 'source']);
  if (body.buildId !== undefined) {
    if (body.appPath !== undefined || body.source !== undefined) throw problem('invalid_request', 'Use buildId OR appPath/source, not both. Registered build provenance cannot be replaced.', 400);
    return { requestId: requestId(body.requestId), name: string(body.name, 'name', 100), buildId: requestId(body.buildId, 'buildId'), deviceType: string(body.deviceType, 'deviceType'), runtime: string(body.runtime, 'runtime') };
  }
  const appPath = string(body.appPath, 'appPath', 4096);
  if (!path.isAbsolute(appPath) || !appPath.endsWith('.app')) throw problem('invalid_request', 'appPath must be an absolute, same-host .app directory path.', 400);
  object(body.source || {}, ['reference', 'revision']);
  const source = {};
  for (const key of ['reference', 'revision']) if (body.source?.[key] !== undefined) source[key] = string(body.source[key], `source.${key}`, 256);
  return { requestId: requestId(body.requestId), name: string(body.name, 'name', 100), appPath: path.normalize(appPath), deviceType: string(body.deviceType, 'deviceType'), runtime: string(body.runtime, 'runtime'), source };
}

class Ledger {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    try {
      // A separate kernel-held lock survives no process crash and needs no stale PID cleanup.
      this.lock = new DatabaseSync(path.join(dir, 'writer.sqlite'));
      this.lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      this.db = new DatabaseSync(path.join(dir, 'ledger.sqlite'));
      this.db.exec('PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)');
      for (const file of ['writer.sqlite', 'ledger.sqlite']) fs.chmodSync(path.join(dir, file), 0o600);
      const row = this.db.prepare('SELECT json FROM ledger WHERE id=1').get();
      this.state = row ? JSON.parse(row.json) : { version: 3, serverId: crypto.randomUUID(), portals: {}, builds: {}, operations: {}, requests: {} };
      if (![1, 2, 3, 4].includes(this.state.version) || !this.state.serverId || !this.state.operations || !this.state.portals || !this.state.requests) throw new Error('Invalid ledger schema');
      if (this.state.version === 1) this.state.builds = {};
      // Older servers must not reopen deletion/tombstone records: 3 for build cleanup, 4 once a
      // simulator deletion is recorded. Never lower a version this server did not write.
      this.state.version = Math.max(3, this.state.version);
      if (this.state.simulators !== undefined && (!this.state.simulators || typeof this.state.simulators !== 'object' || Array.isArray(this.state.simulators))) throw new Error('Invalid simulator records');
      if (!this.state.builds || typeof this.state.builds !== 'object' || Array.isArray(this.state.builds)) throw new Error('Invalid build catalog');
      this.save(this.state);
    } catch (e) {
      this.close();
      throw problem('ledger_unavailable', 'Cannot open the portal ledger. Another server may own it, or the ledger may need repair. It has not been reset.', 503);
    }
  }
  save(state) {
    this.db.prepare('INSERT INTO ledger(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(state));
    this.state = state;
  }
  close() { this.db?.close(); this.lock?.close(); this.db = null; this.lock = null; }
}

export class PortalService extends EventEmitter {
  constructor({ dir, adapter, concurrency = 1, maxQueued = 16, maxRecords = 256, maxBuilds = 256, eventRetention = 128 }) {
    super();
    this.setMaxListeners(128); // HTTP caps operation subscriptions at this bound.
    for (const [key, val, max] of [['concurrency', concurrency, 4], ['maxQueued', maxQueued, 100], ['maxRecords', maxRecords, 1000], ['maxBuilds', maxBuilds, 1000], ['eventRetention', eventRetention, 512]]) {
      if (!Number.isInteger(val) || val < 1 || val > max) throw new Error(`Invalid portal ${key}`);
    }
    this.store = new Ledger(dir);
    this.adapter = adapter;
    this.limits = { concurrency, maxQueued, maxRecords, maxBuilds, maxRequestReceipts: (maxRecords + maxBuilds) * 4, cleanupReceiptReserve: maxBuilds, eventRetention };
    this.active = new Set();
    this.closed = false;
    this.faulted = false;
    this.recover();
  }
  get state() { return this.store.state; }
  assertWritable() { if (this.closed || this.faulted) throw problem('ledger_unavailable', 'Portal writes are paused; restart and inspect the retained operation.', 503); }
  transaction(fn) {
    this.assertWritable();
    const next = clone(this.state);
    const events = [];
    fn(next, events);
    try { this.store.save(next); } catch {
      this.faulted = true;
      throw problem('ledger_unavailable', 'Could not persist the operation. No subsequent steps will run; inspect status after recovery.', 503);
    }
    for (const event of events) this.emit('event', clone(event));
  }
  event(state, op, events, detail) {
    op.updatedAt = now();
    const step = op.steps.find((s) => s.name === op.step);
    const event = { sequence: ++op.sequence, operationId: op.id, portalId: op.portalId, buildId: op.buildId || null, ...(op.udid ? { udid: op.udid } : {}), timestamp: op.updatedAt, step: op.step, state: step?.state || null, status: op.status, detail, elapsedMs: Date.now() - Date.parse(op.createdAt), progress: { fraction: null, completedSteps: op.steps.filter((s) => s.state === 'succeeded').length, totalSteps: op.steps.length } };
    op.events.push(event);
    op.events = op.events.slice(-this.limits.eventRetention);
    resource(state, op).updatedAt = op.updatedAt;
    events.push(event);
  }
  recover() {
    this.transaction((s, events) => {
      for (const op of Object.values(s.operations)) {
        if (TERMINAL.has(op.status) || op.status === 'queued') continue;
        const running = op.steps.find((x) => x.state === 'running');
        op.status = running && EFFECTS.has(running.name) ? 'outcome_unknown' : 'interrupted';
        op.error = { code: 'server_interrupted', message: 'Server stopped before completion. Inspect retained receipts and exact device; no step was replayed.' };
        if (running) running.state = 'unknown';
        resource(s, op).status = op.status;
        this.event(s, op, events, op.error.message);
      }
    });
  }
  start() { setImmediate(() => this.pump()); }
  existing(payload) {
    const old = this.state.requests[payload.requestId];
    if (!old) return null;
    if (JSON.stringify(old.payload) !== JSON.stringify(payload)) throw problem('request_conflict', 'requestId already belongs to a different payload.', 409);
    return this.receipt(old.operationId, true);
  }
  capacity({ control = false, build = false, cleanup = false } = {}) {
    const full = !control && (build ? Object.keys(this.state.builds).length >= this.limits.maxBuilds : Object.keys(this.state.portals).length >= this.limits.maxRecords);
    if (full || Object.keys(this.state.requests).length >= this.limits.maxRequestReceipts + (cleanup ? this.limits.cleanupReceiptReserve : 0)) throw problem('ledger_full', 'Receipt limit reached. Retained receipts were not evicted; archive the ledger explicitly before accepting more work.', 429);
    if (Object.values(this.state.operations).filter((o) => !TERMINAL.has(o.status)).length >= this.limits.maxQueued + this.limits.concurrency) throw problem('queue_full', 'Portal queue is full. Retry later with the same requestId.', 429);
  }
  submit(body) {
    this.assertWritable();
    const payload = { kind: 'start', ...startPayload(body) };
    const old = this.existing(payload);
    if (old) return old;
    const build = payload.buildId ? this.build(payload.buildId) : null;
    if (build && build.status !== 'ready') throw problem('build_not_ready', 'Build registration must succeed before creating a preview.', 409);
    this.capacity();
    const portalId = crypto.randomUUID(), id = crypto.randomUUID();
    this.transaction((s, events) => {
      s.portals[portalId] = { id: portalId, serverId: s.serverId, name: payload.name, simulatorName: `${payload.name} [${portalId}]`, buildId: build?.id || null, scope: build?.scope || null, source: { ...(build ? { reference: build.id, ...build.source } : payload.source), provenance: 'caller_reported' }, createdAt: now(), updatedAt: now(), status: 'queued', operationId: id, startOperationId: id, udid: null, artifact: null, device: null, toolchain: null, viewerPath: null, readyReceipt: null, owned: true };
      this.addOperation(s, events, { id, portalId, buildId: build?.id || null, payload, steps: START_STEPS });
    });
    this.start();
    return this.receipt(id, false);
  }
  registerBuild(body) {
    this.assertWritable();
    const payload = { kind: 'register_build', ...buildPayload(body) };
    const old = this.existing(payload);
    if (old) return old;
    if (this.state.builds[payload.buildId]) throw problem('build_conflict', 'Build ID already exists. Retry its original request or register a genuinely new build ID.', 409);
    this.capacity({ build: true });
    const id = crypto.randomUUID();
    this.transaction((s, events) => {
      s.builds[payload.buildId] = { id: payload.buildId, serverId: s.serverId, name: payload.name, scope: payload.scope, source: { ...payload.source, provenance: 'caller_reported' }, createdAt: now(), updatedAt: now(), status: 'queued', operationId: id, artifact: null, toolchain: null };
      this.addOperation(s, events, { id, portalId: null, buildId: payload.buildId, payload, steps: BUILD_STEPS });
    });
    this.start();
    return this.receipt(id, false);
  }
  associatedPortals(id) { return Object.values(this.state.portals).filter((p) => p.buildId === id).map(clone); }
  cleanupBlockers(id, ignoreOperationId) {
    const build = this.build(id), reasons = [];
    for (const op of Object.values(this.state.operations)) {
      if (op.buildId !== id || op.id === ignoreOperationId) continue;
      if (!TERMINAL.has(op.status) || this.active.has(op.id)) reasons.push('A build or preview operation is still active.');
      if (op.kind === 'register_build' && ['interrupted', 'outcome_unknown'].includes(op.status)) reasons.push('Interrupted registration needs manual reconciliation before cleanup.');
    }
    for (const p of this.associatedPortals(id)) {
      const op = this.operation(p.operationId);
      // An uncertain simulator deletion never touches the build's bytes.
      if (['interrupted', 'outcome_unknown'].includes(op.status) && op.kind !== 'delete_simulator') reasons.push(`Preview ${p.id} has an uncertain outcome. Reconcile it before cleanup.`);
    }
    if (build.status === 'deleted') reasons.push('Build bytes were already deleted; history is retained.');
    return [...new Set(reasons)];
  }
  storage() {
    this.storagePending ||= this.storageSnapshot().finally(() => { this.storagePending = null; });
    return this.storagePending;
  }
  async storageSnapshot() {
    const disk = await this.adapter.storage();
    const observed = this.adapter.cleanupCheck ? await this.adapter.cleanupCheck(Object.values(this.state.portals)) : (portals) => this.adapter.cleanupBlockers(portals);
    const budget = { remaining: 100000, deadline: Date.now() + 5000 };
    const rows = [];
    for (const build of Object.values(this.state.builds).map(clone)) {
      if (build.status === 'deleted') continue;
      let size = null, sizeError = null, scanLimited = false;
      try { size = await this.adapter.measureBuild(build.id, budget); }
      catch (e) { sizeError = e instanceof PortalError ? e.message : 'Build storage could not be measured.'; scanLimited = e instanceof PortalError && e.code === 'scan_limit'; }
      const reasons = [...this.cleanupBlockers(build.id), ...await observed(this.associatedPortals(build.id))];
      // A bounded overview may omit sizes. Each selected target gets its own full
      // safety scan before deletion acceptance; overview limits must not starve it.
      if (sizeError && !scanLimited) reasons.push(sizeError);
      if (this.faulted || this.closed) reasons.push('Ledger writes are unavailable.');
      const olderThanTwoWeeks = oldBuild(build);
      rows.push({ ...build, size, sizeError, olderThanTwoWeeks, cleanupEligible: reasons.length === 0, cleanupCandidate: olderThanTwoWeeks && reasons.length === 0, blockers: [...new Set(reasons)], previewIds: this.associatedPortals(build.id).map((p) => p.id) });
    }
    return { serverId: this.state.serverId, disk, cleanupAgeDays: CLEANUP_AGE_DAYS, builds: rows, managedBytes: rows.reduce((n, b) => n + (b.size?.bytes || 0), 0), sizesComplete: rows.every((b) => b.size !== null), deletedRecords: Object.values(this.state.builds).filter((b) => b.status === 'deleted').length, scope: 'registered_staged_copies_only', physicalReclaimGuaranteed: false };
  }
  async deleteBuild(id, body) {
    this.assertWritable(); object(body, ['requestId', 'expectedDigest', 'confirm']);
    if (body.confirm !== true || !(body.expectedDigest === null || typeof body.expectedDigest === 'string')) throw problem('invalid_request', 'Explicit confirm:true and expectedDigest (or null for unstaged builds) are required.', 400);
    const payload = { kind: 'delete_build', requestId: requestId(body.requestId), buildId: id, expectedDigest: body.expectedDigest, confirm: true };
    const old = this.existing(payload); if (old) return old;
    const build = this.build(id);
    if (payload.expectedDigest !== (build.artifact?.digest || null)) throw problem('build_changed', 'Build digest differs from the reviewed cleanup target. Refresh before confirming.', 409);
    const external = await this.adapter.cleanupBlockers(this.associatedPortals(id));
    await this.adapter.measureBuild(id);
    // Recheck after awaits. Acceptance immediately fences all new previews/registrations.
    this.assertWritable();
    const replay = this.existing(payload); if (replay) return replay;
    const reasons = [...this.cleanupBlockers(id), ...external];
    if (reasons.length) throw problem('build_in_use', reasons.join(' '), 409);
    this.capacity({ control: true, cleanup: true });
    const operationId = crypto.randomUUID();
    this.transaction((s, events) => {
      const b = s.builds[id];
      b.registrationOperationId ||= b.operationId;
      b.operationId = operationId; b.status = 'delete_queued';
      this.addOperation(s, events, { id: operationId, portalId: null, buildId: id, payload, steps: ['deleting_build'] });
    });
    this.start(); return this.receipt(operationId, false);
  }
  /** The portal that created this exact device, if SimPortal owns it. */
  portalForUdid(udid) {
    const portal = Object.values(this.state.portals).find((p) => p.owned && typeof p.udid === 'string' && p.udid.toUpperCase() === udid);
    return portal ? clone(portal) : null;
  }
  simulatorBlockers(udid) {
    const portal = this.portalForUdid(udid);
    const reasons = portal ? ledgerBlockers(portal, this.state.operations[portal.operationId]) : [];
    const record = this.state.simulators?.[udid];
    if (record && !TERMINAL.has(this.state.operations[record.operationId]?.status)) reasons.push('A deletion of this simulator is already in progress.');
    if (portal && this.active.has(portal.operationId)) reasons.push(`Preview ${portal.name} has an operation in progress.`);
    return [...new Set(reasons)];
  }
  /**
   * Explicit, confirmed deletion of one shut-down simulator and all of its data. The reviewed
   * lastUsedAt must still match, so a device used after review is refused rather than deleted.
   */
  async deleteSimulator(udidInput, body) {
    this.assertWritable(); object(body, ['requestId', 'expectedLastUsedAt', 'confirm']);
    if (typeof udidInput !== 'string' || !UUID.test(udidInput)) throw problem('invalid_request', 'Use the exact simulator UDID.', 400);
    if (body.confirm !== true || !(body.expectedLastUsedAt === null || (typeof body.expectedLastUsedAt === 'string' && body.expectedLastUsedAt.length <= 40))) throw problem('invalid_request', 'Explicit confirm:true and expectedLastUsedAt (the reviewed lastUsedAt, or null) are required.', 400);
    const udid = udidInput.toUpperCase();
    const payload = { kind: 'delete_simulator', requestId: requestId(body.requestId), udid, expectedLastUsedAt: body.expectedLastUsedAt, confirm: true };
    const old = this.existing(payload); if (old) return old;
    const record = await this.adapter.simulator(udid);
    if (!record) throw problem('not_found', 'No simulator with that UDID exists on this host.', 404);
    if ((record.lastUsedAt || null) !== payload.expectedLastUsedAt) throw problem('simulator_changed', 'This simulator was used after it was reviewed. Refresh before confirming.', 409);
    const external = await this.adapter.simulatorBlockers(record);
    // Recheck after awaits. Acceptance fences the device's preview against new stops.
    this.assertWritable();
    const replay = this.existing(payload); if (replay) return replay;
    const reasons = [...external, ...this.simulatorBlockers(udid)];
    if (reasons.length) throw problem('simulator_in_use', reasons.join(' '), 409);
    this.capacity({ control: true, cleanup: true });
    const portal = this.portalForUdid(udid);
    const operationId = crypto.randomUUID();
    this.transaction((s, events) => {
      s.version = 4;
      s.simulators ||= {};
      const observed = { name: record.name, state: record.state, lastUsedAt: record.lastUsedAt, dataBytes: record.dataBytes, deviceType: record.deviceType, runtime: record.runtime };
      if (portal) {
        const p = s.portals[portal.id];
        // A refused attempt restores these, so a stopped preview does not turn into a failed one.
        p.beforeSimulatorDeletion = { operationId: p.operationId, status: p.status };
        p.simulatorDeletionOperationId = operationId; p.simulatorBeforeDeletion = observed;
        p.operationId = operationId; p.status = 'delete_queued';
        this.addOperation(s, events, { id: operationId, portalId: portal.id, buildId: portal.buildId || null, udid, payload, steps: ['deleting_simulator'] });
      } else {
        const earlier = s.simulators[udid];
        s.simulators[udid] = { udid, serverId: s.serverId, name: record.name, createdAt: now(), updatedAt: now(), status: 'delete_queued', operationId, observed, previousOperationIds: earlier ? [...(earlier.previousOperationIds || []), earlier.operationId].slice(-8) : [] };
        this.addOperation(s, events, { id: operationId, portalId: null, buildId: null, udid, payload, steps: ['deleting_simulator'] });
      }
    });
    this.start(); return this.receipt(operationId, false);
  }
  simulatorRecord(udid) {
    const record = this.state.simulators?.[udid];
    if (!record) throw problem('not_found', 'Simulator deletion record not found.', 404);
    return clone(record);
  }
  build(id) {
    if (!UUID.test(id) || !this.state.builds[id]) throw problem('not_found', 'Build not found.', 404);
    return clone(this.state.builds[id]);
  }
  builds({ limit = 25, after, ...filters } = {}) {
    object(filters, SCOPE_KEYS);
    for (const [key, value] of Object.entries(filters)) scopeId(value, key);
    limit = Number(limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw problem('invalid_request', 'limit must be 1–100.', 400);
    const rows = Object.values(this.state.builds).filter((b) => Object.entries(filters).every(([key, value]) => b.scope[key] === value));
    const index = after ? rows.findIndex((b) => b.id === after) : -1;
    if (after && index < 0) throw problem('invalid_cursor', 'Unknown build cursor in this scope.', 400);
    const selected = rows.slice(index + 1, index + 1 + limit);
    return { builds: clone(selected), nextCursor: index + 1 + limit < rows.length ? selected.at(-1).id : null };
  }
  addOperation(s, events, { id, portalId, buildId = null, udid, payload, steps }) {
    const op = { id, portalId, buildId, ...(udid ? { udid } : {}), serverId: s.serverId, kind: payload.kind, requestId: payload.requestId, status: 'queued', step: null, createdAt: now(), updatedAt: now(), cancelRequestedAt: null, sequence: 0, events: [], error: null, steps: steps.map((name) => ({ name, state: 'pending' })) };
    s.requests[payload.requestId] = { payload, operationId: id };
    s.operations[id] = op;
    this.event(s, op, events, 'Accepted and persisted; waiting for a worker slot.');
  }
  stop(portalId, body) {
    this.assertWritable(); object(body, ['requestId', 'mode']);
    const payload = { kind: 'stop', requestId: requestId(body.requestId), portalId, mode: body.mode || 'stream' };
    if (!['stream', 'shutdown'].includes(payload.mode)) throw problem('invalid_request', 'mode must be stream or shutdown.', 400);
    const old = this.existing(payload); if (old) return old;
    const portal = this.portal(portalId);
    const previous = this.operation(portal.operationId);
    if (!TERMINAL.has(previous.status)) throw problem('operation_active', 'Cancel or wait for the current operation before stopping the portal.', 409);
    if (portal.status === 'simulator_deleted') throw problem('simulator_deleted', 'This preview’s simulator was deleted. There is nothing left to stop.', 409);
    if (!portal.udid) throw problem('device_unknown', 'No confirmed owned device receipt. Reconcile the uncertain create manually.', 409);
    this.capacity({ control: true });
    const id = crypto.randomUUID();
    this.transaction((s, events) => {
      s.portals[portalId].operationId = id;
      s.portals[portalId].status = 'stopping';
      this.addOperation(s, events, { id, portalId, buildId: portal.buildId || null, payload, steps: payload.mode === 'shutdown' ? ['releasing_stream', 'shutting_down'] : ['releasing_stream'] });
    });
    this.start(); return this.receipt(id, false);
  }
  cancel(id, body) {
    this.assertWritable(); object(body, ['requestId']);
    const payload = { kind: 'cancel', requestId: requestId(body.requestId), operationId: id };
    const old = this.existing(payload); if (old) return old;
    const op = this.operation(id);
    if (op.kind === 'delete_build' || op.kind === 'delete_simulator') throw problem('not_cancellable', 'Confirmed deletion cannot be cancelled or undone. Observe its retained operation instead.', 409);
    if (op.status !== 'cancelled' && TERMINAL.has(op.status)) throw problem('operation_terminal', 'The operation has already finished. Cancellation does not undo effects; use portal stop where appropriate.', 409);
    if (Object.keys(this.state.requests).length >= this.limits.maxRequestReceipts) throw problem('ledger_full', 'Receipt limit reached.', 429);
    this.transaction((s, events) => {
      const current = s.operations[id];
      s.requests[payload.requestId] = { payload, operationId: id };
      if (current.status === 'cancelled') return;
      current.cancelRequestedAt ||= now();
      current.status = current.status === 'queued' ? 'cancelled' : 'cancel_requested';
      if (current.status === 'cancelled') for (const step of current.steps) step.state = 'skipped';
      resource(s, current).status = current.status;
      this.event(s, current, events, current.status === 'cancelled' ? 'Cancelled before work started.' : 'Cancellation requested. The current step must settle before cancellation can complete.');
    });
    return this.receipt(id, false);
  }
  receipt(id, replayed) {
    const operation = this.operation(id);
    const subject = operation.portalId ? { portal: this.portal(operation.portalId) } : operation.buildId ? { build: this.build(operation.buildId) } : { simulator: this.simulatorRecord(operation.udid) };
    return { replayed, portalId: operation.portalId, buildId: operation.buildId || null, operationId: id, operation, ...subject, statusPath: `/api/operations/${id}`, eventsPath: `/api/operations/${id}/events` };
  }
  operation(id) {
    const op = this.state.operations[id];
    if (!op || !UUID.test(id)) throw problem('not_found', 'Operation not found.', 404);
    const { events, ...snapshot } = op;
    const record = resource(this.state, op);
    return { ...clone(snapshot), execution: { workerActive: this.active.has(id), acceptingWrites: !this.closed && !this.faulted }, resources: { owned: !!op.portalId, udid: record.udid || op.udid || null, simulatorName: record.simulatorName || null, buildId: op.buildId || null, artifactDigest: record.artifact?.digest || null }, progress: { fraction: null, completedSteps: op.steps.filter((s) => s.state === 'succeeded').length, totalSteps: op.steps.length } };
  }
  portal(id) {
    const p = this.state.portals[id];
    if (!p || !UUID.test(id)) throw problem('not_found', 'Portal not found.', 404);
    return clone(p);
  }
  list({ limit = 25, after, reference, buildId } = {}) {
    limit = Number(limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw problem('invalid_request', 'limit must be 1–100.', 400);
    if (buildId) this.build(buildId);
    const rows = Object.values(this.state.portals).filter((p) => (!reference || p.source.reference === reference) && (!buildId || p.buildId === buildId));
    const index = after ? rows.findIndex((p) => p.id === after) : -1;
    if (after && index < 0) throw problem('invalid_cursor', 'Unknown portal cursor.', 400);
    const selected = rows.slice(index + 1, index + 1 + limit);
    return { portals: clone(selected), nextCursor: index + 1 + limit < rows.length ? selected.at(-1).id : null };
  }
  replay(id, cursor = 0) {
    const snapshot = this.operation(id);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw problem('invalid_cursor', 'Event cursor must be a nonnegative integer.', 400);
    const events = this.state.operations[id].events;
    if (cursor > snapshot.sequence || cursor < (events[0]?.sequence || 1) - 1) return { reset: true, snapshot, events: [] };
    return { reset: false, snapshot, events: clone(events.filter((e) => e.sequence > cursor)) };
  }
  pump() {
    if (this.closed || this.faulted) return;
    for (const op of Object.values(this.state.operations)) {
      if (this.active.size >= this.limits.concurrency) break;
      if (op.status !== 'queued' || this.active.has(op.id)) continue;
      this.active.add(op.id);
      this.run(op.id).catch(() => { this.faulted = true; }).finally(() => { this.active.delete(op.id); this.pump(); });
    }
  }
  async run(id) {
    const initial = this.operation(id), payload = this.state.requests[initial.requestId].payload;
    for (const { name } of initial.steps) {
      if (this.closed || this.faulted) return;
      if (this.state.operations[id].cancelRequestedAt) return this.finishCancel(id);
      this.transaction((s, events) => {
        const op = s.operations[id]; op.status = 'running'; op.step = name;
        Object.assign(op.steps.find((x) => x.name === name), { state: 'running', startedAt: now() });
        resource(s, op).status = name;
        this.event(s, op, events, `Starting ${name}.`);
      });
      if (this.closed || this.faulted) return;
      let receipt;
      try {
        const portal = initial.portalId ? this.portal(initial.portalId) : null;
        // A simulator deletion acts on the device only, never on its preview's registered build.
        const build = initial.buildId && initial.kind !== 'delete_simulator' ? this.build(initial.buildId) : null;
        receipt = await this.adapter.perform(name, { payload: clone(payload), portal, build, operation: this.operation(id), associatedPortals: build ? this.associatedPortals(initial.buildId) : [] });
        if (this.closed || this.faulted) return;
        this.transaction((s, events) => {
          const op = s.operations[id], p = resource(s, op);
          Object.assign(op.steps.find((x) => x.name === name), { state: 'succeeded', completedAt: now(), receipt });
          if (name === 'validating') { p.device = receipt.device; p.toolchain = receipt.toolchain; }
          if (name === 'validating_build') p.toolchain = receipt.toolchain;
          if (name === 'staging_app' || name === 'staging_build') p.artifact = receipt;
          if (name === 'creating_simulator') { p.udid = receipt.udid; p.viewerPath = `/d/${receipt.udid}`; }
          if (name === 'checking_stream') p.readyReceipt = { checkedAt: now(), ...receipt };
          if (name === 'deleting_build') p.deletionReceipt = { checkedAt: now(), ...receipt };
          if (name === 'deleting_simulator') p.simulatorDeletionReceipt = { checkedAt: now(), ...receipt };
          this.event(s, op, events, `Completed ${name}.`);
        });
      } catch (err) {
        if (this.closed || this.faulted) return;
        // A rejected/timeout command can have partially acted. Do not call that a rollback.
        const uncertain = EFFECTS.has(name) && !err.noEffect;
        this.transaction((s, events) => {
          const op = s.operations[id];
          op.status = uncertain ? 'outcome_unknown' : 'failed';
          // Adapter errors are deliberately public-safe. Never persist raw subprocess stderr.
          op.error = { code: err instanceof PortalError ? err.code : 'step_failed', message: err instanceof PortalError ? err.message : `${name} failed. Inspect the host and retained receipts before retrying.` };
          Object.assign(op.steps.find((x) => x.name === name), { state: uncertain ? 'unknown' : 'failed', completedAt: now() });
          const r = resource(s, op);
          if (op.kind === 'delete_simulator' && op.portalId && !uncertain && r.beforeSimulatorDeletion) Object.assign(r, r.beforeSimulatorDeletion);
          else r.status = op.status;
          this.event(s, op, events, op.error.message);
        });
        return;
      }
    }
    if (this.closed || this.faulted) return;
    if (this.state.operations[id].cancelRequestedAt) return this.finishCancel(id);
    this.transaction((s, events) => {
      const op = s.operations[id]; op.status = 'succeeded';
      const r = resource(s, op);
      r.status = op.kind === 'delete_build' ? 'deleted' : op.kind === 'delete_simulator' ? 'simulator_deleted' : ['start', 'register_build'].includes(op.kind) ? 'ready' : payload.mode === 'shutdown' ? 'stopped' : 'stream_released';
      if (op.kind === 'delete_simulator') r.simulatorDeletedAt = now();
      this.event(s, op, events, op.kind === 'delete_build' ? 'Managed build bytes deleted. History, intake output and simulator devices/data retained.' : op.kind === 'delete_simulator' ? 'Simulator and its app data deleted. Saved builds and SimPortal history retained.' : op.kind === 'register_build' ? 'Checkpoint build staged and registered. No simulator was created or booted.' : op.kind === 'start' ? 'App launched and initial encoded frame verified. Client display is not yet observed.' : 'Stop action completed; simulator data was retained.');
    });
  }
  finishCancel(id) {
    this.transaction((s, events) => {
      const op = s.operations[id]; op.status = 'cancelled';
      for (const step of op.steps) if (step.state === 'pending') step.state = 'skipped';
      resource(s, op).status = 'cancelled';
      this.event(s, op, events, op.kind === 'register_build' ? 'Registration cancelled; any completed staging receipt is retained. No simulator was created.' : 'Cancellation completed. Prior effects and owned simulator are retained; nothing was rolled back or deleted.');
    });
  }
  close() { this.closed = true; this.store.close(); this.emit('closing'); this.removeAllListeners(); }
}
