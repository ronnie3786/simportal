// One bounded, server-owned mitmproxy local-capture helper for every booted simulator.
// The helper sees host connections at the OS extension, but the Python attribution gate
// forwards unknown processes untouched before TLS or HTTP parsing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, HOME } from './config.js';
import { networkSetupState } from './network-setup.js';

const exec = promisify(execFile);
const SETUP_COMMAND = 'simportal network setup';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NETWORK_LIMITS = Object.freeze({
  maxBytesPerDevice: 8 * 1024 * 1024,
  maxEventsPerDevice: 4096,
  maxBytesOverall: 64 * 1024 * 1024,
  maxEventsOverall: 32768,
  maxBatchEvents: 256,
  maxResponseBytes: 2 * 1024 * 1024,
});

const byteLength = (value) => Buffer.byteLength(JSON.stringify(value));
const canonical = (value) => UUID.test(String(value)) ? String(value).toUpperCase() : null;

export class DeviceCaptureRing {
  constructor(udid, limits = NETWORK_LIMITS) {
    this.udid = udid;
    this.limits = limits;
    this.reset('starting');
  }

  reset(state = 'starting') {
    this.epoch = crypto.randomUUID();
    this.state = state;
    this.reason = null;
    this.boot = null;
    this.events = [];
    this.bytes = 0;
    this.latest = 0;
    this.evicted = 0;
  }

  add(input, order) {
    if (this.state === 'shutdown' || canonical(input?.udid) !== this.udid || !Number.isFinite(input?.time)) return false;
    const event = { ...input, udid: this.udid, seq: this.latest + 1 };
    const bytes = byteLength(event);
    const responseReserve = Math.min(4096, Math.max(128, Math.floor(this.limits.maxResponseBytes / 4)));
    if (bytes > this.limits.maxBytesPerDevice || bytes > this.limits.maxResponseBytes - responseReserve) {
      this.evicted++;
      return false;
    }
    this.latest = event.seq;
    this.events.push({ event, bytes, order });
    this.bytes += bytes;
    while (this.bytes > this.limits.maxBytesPerDevice || this.events.length > this.limits.maxEventsPerDevice) this.evictOldest();
    return true;
  }

  evictOldest() {
    const item = this.events.shift();
    if (!item) return 0;
    this.bytes -= item.bytes;
    this.evicted++;
    return item.bytes;
  }

  shutdown() {
    this.reset('shutdown');
  }

  response({ after = 0, epoch, limit = NETWORK_LIMITS.maxBatchEvents } = {}) {
    const requestedEpoch = typeof epoch === 'string' && epoch.length ? epoch : null;
    if (this.state === 'shutdown') return this.envelope({ reset: true, events: [], next: 0, hasMore: false });
    const first = this.events[0]?.event.seq ?? this.latest + 1;
    const reset = (after > 0 && requestedEpoch === null) || (requestedEpoch !== null && requestedEpoch !== this.epoch) || after > this.latest || after < first - 1;
    const cursor = reset ? first - 1 : after;
    const candidates = this.events.filter(({ event }) => event.seq > cursor).slice(0, limit);
    const selected = [];
    for (const item of candidates) {
      const next = [...selected, item.event];
      const probe = this.envelope({ reset, events: next, next: item.event.seq, hasMore: true });
      // The HTTP route appends serverId. Keep a fixed envelope reserve so the
      // complete wire response, not only this store projection, remains bounded.
      if (byteLength(probe) > this.limits.maxResponseBytes - 256) break;
      selected.push(item.event);
    }
    const next = selected.at(-1)?.seq ?? this.latest;
    const hasMore = this.events.some(({ event }) => event.seq > next);
    return this.envelope({ reset, events: selected, next, hasMore });
  }

  envelope({ reset, events, next, hasMore }) {
    return {
      schemaVersion: 1,
      udid: this.udid,
      epoch: this.epoch,
      state: this.state,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(['setup_required', 'approval_required'].includes(this.state) ? { setupCommand: SETUP_COMMAND } : {}),
      latest: this.latest,
      next,
      reset,
      hasMore,
      evicted: this.evicted,
      events,
    };
  }
}

function publicReason(state, reason) {
  const allowed = new Set(['runtime_not_installed', 'runtime_invalid', 'ca_not_configured', 'extension_approval_required', 'helper_exited', 'helper_start_timeout', 'inventory_unavailable', 'boot_identity_unavailable', 'ca_trust_failed', 'server_shutting_down']);
  if (allowed.has(reason)) return reason;
  if (state === 'setup_required') return 'runtime_not_installed';
  if (state === 'approval_required') return 'extension_approval_required';
  if (state === 'helper_failed') return 'helper_exited';
  if (state === 'shutdown') return 'server_shutting_down';
  return undefined;
}

export class NetworkCaptureService {
  constructor({
    sim,
    enabled = true,
    home = path.join(HOME, 'network'),
    sourceDir = path.join(ROOT, 'network'),
    pollMs = 1000,
    readyWaitMs = 3000,
    limits = NETWORK_LIMITS,
    log = () => {},
    spawnHelper = spawn,
    bootResolver,
    trustDevice,
    upstreamCAFiles = [],
    setupValidator = networkSetupState,
  } = {}) {
    this.sim = sim;
    this.enabled = enabled !== false;
    this.home = home;
    this.sourceDir = sourceDir;
    this.runtime = path.join(home, 'runtime');
    this.pollMs = pollMs;
    this.readyWaitMs = readyWaitMs;
    this.limits = limits;
    this.log = log;
    this.spawnHelper = spawnHelper;
    this.bootResolver = bootResolver || ((udids) => this.resolveBoots(udids));
    this.trustDevice = trustDevice || ((udid) => this.sim.simctl(['keychain', udid, 'add-root-cert', path.join(this.home, 'ca', 'mitmproxy-ca-cert.pem')], { timeout: 30_000 }));
    this.upstreamCAFiles = Array.isArray(upstreamCAFiles) ? [...upstreamCAFiles] : [];
    this.setupValidator = setupValidator;
    this.setupCache = null;
    this.configDirty = false;
    this.devices = new Map();
    this.boots = new Map();
    this.state = this.enabled ? 'starting' : 'disabled';
    this.reason = null;
    this.child = null;
    this.childFence = null;
    this.childRunDir = null;
    this.helperReady = false;
    this.timer = null;
    this.startupTimer = null;
    this.restartTimer = null;
    this.restartAttempt = 0;
    this.startPromise = null;
    this.closePromise = null;
    this.tickChain = Promise.resolve();
    this.reconcileChain = Promise.resolve();
    this.closed = false;
    this.order = 0;
    this.readyWaiters = new Set();
    this.diagnostics = [];
  }

  capability() {
    return {
      schemaVersion: 1,
      available: true,
      enabled: this.enabled,
      path: '/api/devices/:udid/network',
      statusPath: '/api/network/status',
      setupCommand: SETUP_COMMAND,
      capabilities: { https: true, sse: true, http2: true },
      limits: { ...this.limits },
      coverage: { loopback: false, certificatePinningBypass: false, websocketMessages: false, http3: false },
    };
  }

  status() {
    const reason = publicReason(this.state, this.reason);
    return {
      schemaVersion: 1,
      enabled: this.enabled,
      state: this.state,
      ...(reason ? { reason } : {}),
      ...(['setup_required', 'approval_required'].includes(this.state) ? { setupCommand: SETUP_COMMAND } : {}),
      capabilities: { https: true, sse: true, http2: true },
      limits: { ...this.limits },
    };
  }

  async start() {
    if (!this.enabled || this.closed) return this.status();
    const setup = this.setupState();
    if (setup) {
      this.setState('setup_required', setup);
      return this.status();
    }
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    await this.writeConfig();
    this.childRunDir = await this.freezeSource();
    if (this.closed) {
      fs.rmSync(this.childRunDir, { recursive: true, force: true });
      this.childRunDir = null;
      return this.status();
    }
    // Enroll and trust already-booted simulators before the OS redirector becomes
    // active, so startup requests are not lost in a helper/config race.
    await this.tick();
    await this.ensureHelper();
    if (!this.closed) this.timer = setInterval(() => this.tick().catch((error) => this.log(`network inventory: ${error.message}`)), this.pollMs).unref();
    return this.status();
  }

  setupState(force = false) {
    const fingerprint = [
      path.join(this.runtime, 'bin', 'python'),
      path.join(this.home, 'runtime.json'),
      path.join(this.home, 'ca', 'mitmproxy-ca-cert.pem'),
    ].map((file) => {
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      } catch { return `${file}:missing`; }
    }).join('|');
    if (!force && this.setupCache?.fingerprint === fingerprint) return this.setupCache.reason;
    const reason = this.setupValidator(this.home, path.dirname(this.sourceDir)).reason || null;
    this.setupCache = { fingerprint, reason };
    return reason;
  }

  async resolveBoots(udids) {
    if (!udids.length) return {};
    const generation = this.childRunDir || this.sourceDir;
    const result = await exec(path.join(this.runtime, 'bin', 'python'), [path.join(generation, 'boots.py'), '--known', path.join(this.home, 'capture.json'), ...udids], { timeout: 10_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(result.stdout);
  }

  tick() {
    const run = this.tickChain.then(() => this.tickOnce());
    this.tickChain = run.catch(() => {});
    return run;
  }

  async tickOnce() {
    if (this.closed || !this.enabled || this.setupState()) return;
    if (this.configDirty) {
      try {
        await this.writeConfig();
        this.configDirty = false;
        if (!this.child) await this.ensureHelper();
      } catch { return; }
    }
    let inventory;
    try { inventory = await this.sim.inventory({ maxAgeMs: 0 }); }
    catch {
      this.setState('unavailable', 'inventory_unavailable');
      return;
    }
    if (this.closed) return;
    const booted = inventory.devices.map((d) => ({ udid: canonical(d.udid), state: d.state })).filter((d) => d.udid && d.state === 'Booted').map((d) => d.udid);
    let identities;
    try { identities = await this.bootResolver(booted); }
    catch { identities = {}; }
    if (this.closed) return;
    if (this.helperReady) this.setState('capturing');
    else if (this.child && this.state === 'unavailable') this.setState('starting');
    await this.reconcile(inventory.devices, identities);
  }

  reconcile(inventory, identities) {
    const run = this.reconcileChain.then(() => this.reconcileOnce(inventory, identities));
    this.reconcileChain = run.catch(() => {});
    return run;
  }

  async reconcileOnce(inventory, identities) {
    if (this.closed) return;
    const states = new Map(inventory.map((device) => [canonical(device.udid), device.state]).filter(([udid]) => udid));
    for (const [udid, ring] of this.devices) {
      const identity = identities[udid];
      const bootChanged = identity && ring.boot && JSON.stringify(identity) !== JSON.stringify(ring.boot);
      if (states.get(udid) === 'Shutdown' || bootChanged) {
        const candidate = new Map(this.boots);
        candidate.delete(udid);
        try { await this.publishBoots(candidate); }
        catch (error) {
          this.boots = candidate;
          this.configDirty = true;
          ring.shutdown();
          await this.failClosedHelper();
          throw error;
        }
        ring.shutdown();
      } else if (states.has(udid) && states.get(udid) !== 'Booted') {
        ring.state = 'unavailable';
        ring.reason = 'boot_identity_unavailable';
      } else if (!states.has(udid)) {
        ring.state = 'unavailable';
        ring.reason = 'boot_identity_unavailable';
        if (this.boots.has(udid)) {
          const candidate = new Map(this.boots);
          candidate.delete(udid);
          try { await this.publishBoots(candidate); }
          catch (error) {
            this.boots = candidate;
            this.configDirty = true;
            await this.failClosedHelper();
            throw error;
          }
        }
      }
    }
    for (const [raw, identity] of Object.entries(identities)) {
      const udid = canonical(raw);
      if (!udid || states.get(udid) !== 'Booted' || !identity || !Number.isInteger(identity.pid) || !Array.isArray(identity.start)) continue;
      let ring = this.devices.get(udid);
      const isNewBoot = !ring || ring.state === 'shutdown' || JSON.stringify(ring.boot) !== JSON.stringify(identity);
      if (!isNewBoot && this.boots.has(udid)) continue;
      if (!isNewBoot && ring.trustRetryAt > Date.now()) continue;
      ring = ring || new DeviceCaptureRing(udid, this.limits);
      if (isNewBoot) ring.reset('starting');
      ring.boot = identity;
      this.devices.set(udid, ring);
      try {
        await this.trustDevice(udid);
      } catch {
        if (this.closed) return;
        ring.state = 'approval_required';
        ring.reason = 'ca_trust_failed';
        ring.trustAttempt = (ring.trustAttempt || 0) + 1;
        ring.trustRetryAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(ring.trustAttempt - 1, 6));
        this.boots.delete(udid);
        continue;
      }
      if (this.closed) return;
      try {
        const candidate = new Map(this.boots);
        candidate.set(udid, identity);
        await this.publishBoots(candidate);
      } catch (error) {
        ring.state = 'unavailable';
        ring.reason = 'boot_identity_unavailable';
        throw error;
      }
      ring.trustAttempt = 0;
      ring.trustRetryAt = 0;
      ring.state = this.state === 'capturing' ? 'capturing' : this.state;
      ring.reason = publicReason(ring.state, this.reason) || null;
    }
    for (const [udid, state] of states) {
      if (state !== 'Booted' || identities[udid]) continue;
      let ring = this.devices.get(udid);
      if (!ring || ring.state === 'shutdown') {
        ring = new DeviceCaptureRing(udid, this.limits);
        this.devices.set(udid, ring);
      }
      ring.state = 'unavailable';
      ring.reason = 'boot_identity_unavailable';
    }
  }

  async publishBoots(candidate) {
    await this.writeConfig(candidate);
    this.boots = candidate;
  }

  async writeConfig(boots = this.boots) {
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const file = path.join(this.home, 'capture.json');
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ boots: Object.fromEntries(boots) }) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }

  async freezeSource() {
    const dir = path.join(this.home, 'runs', crypto.randomUUID());
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const name of ['addon.py', 'boots.py', 'identity.py', 'streaming.py', 'watchdog.py']) fs.copyFileSync(path.join(this.sourceDir, name), path.join(dir, name), fs.constants.COPYFILE_EXCL);
      return dir;
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async startHelper() {
    if (this.closed || this.child || this.configDirty || this.setupState()) return;
    if (this.startPromise) return this.startPromise;
    const pending = this.startHelperOnce();
    this.startPromise = pending;
    try { return await pending; }
    finally { if (this.startPromise === pending) this.startPromise = null; }
  }

  async startHelperOnce() {
    if (this.closed || this.child || this.configDirty || this.setupState()) return;
    this.setState('starting');
    this.diagnostics = [];
    const frozen = this.childRunDir || await this.freezeSource();
    this.childRunDir = frozen;
    if (this.closed) {
      fs.rmSync(frozen, { recursive: true, force: true });
      if (this.childRunDir === frozen) this.childRunDir = null;
      return;
    }
    let command, args;
    try {
      ({ command, args } = await captureHelperCommand({ runtime: this.runtime, home: this.home, addon: path.join(frozen, 'addon.py'), upstreamCAFiles: this.upstreamCAFiles }));
    } catch (error) {
      fs.rmSync(frozen, { recursive: true, force: true });
      if (this.childRunDir === frozen) this.childRunDir = null;
      throw error;
    }
    if (this.closed) {
      fs.rmSync(frozen, { recursive: true, force: true });
      if (this.childRunDir === frozen) this.childRunDir = null;
      return;
    }
    let child;
    try { child = this.spawnHelper(command, args, {
      env: {
        ...process.env,
        SIMPORTAL_CAPTURE_CONFIG: path.join(this.home, 'capture.json'),
        SIMPORTAL_CAPTURE_FD: '3',
        SIMPORTAL_PARENT_FD: '4',
        SIMPORTAL_CAPTURE_HELPER_LOCK: path.join(this.home, 'helper.lock'),
        PYTHONUNBUFFERED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    }); } catch (error) {
      fs.rmSync(frozen, { recursive: true, force: true });
      if (this.childRunDir === frozen) this.childRunDir = null;
      throw error;
    }
    this.child = child;
    this.childRunDir = frozen;
    child.once('error', () => this.helperExited(child, null));
    child.once('exit', (code) => this.helperExited(child, code));
    try { this.childFence = await this.processFence(child.pid); }
    catch {
      await this.stopUnfencedStartupChild(child);
      throw new Error('Capture helper process identity could not be fenced.');
    }
    if (this.child !== child || child.exitCode !== null) return;
    const events = readline.createInterface({ input: child.stdio[3] });
    events.on('line', (line) => this.parseEvent(line, child));
    for (const stream of [child.stdout, child.stderr]) readline.createInterface({ input: stream }).on('line', (line) => {
      this.diagnostics.push(String(line).slice(0, 512));
      if (this.diagnostics.length > 20) this.diagnostics.shift();
    });
    this.startupTimer = setTimeout(() => {
      if (this.child === child && this.state === 'starting') this.setState('approval_required', 'helper_start_timeout');
    }, 15_000).unref();
  }

  async stopUnfencedStartupChild(child) {
    if (this.child !== child || child.exitCode !== null) return;
    child.stdio?.[4]?.end();
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (this.child === child && child.exitCode === null) throw new Error('Unfenced capture helper did not exit after its ownership channel closed.');
  }

  async ensureHelper() {
    try {
      await this.startHelper();
      return true;
    } catch {
      this.setState('helper_failed', 'helper_exited');
      this.resolveReady();
      this.scheduleRestart();
      return false;
    }
  }

  parseEvent(line, child = this.child) {
    if (!child || this.child !== child || !this.childFence) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.kind === 'ready') {
      this.helperReady = true;
      this.restartAttempt = 0;
      this.setState('capturing');
      this.resolveReady();
      return;
    }
    this.ingest(event);
  }

  ingest(event) {
    const udid = canonical(event?.udid);
    const ring = udid && this.devices.get(udid);
    const boot = ring?.boot;
    if (!ring || ring.state === 'shutdown' || !this.boots.has(udid) || event.boot_pid !== boot?.pid || !Array.isArray(event.boot_start) || JSON.stringify(event.boot_start) !== JSON.stringify(boot?.start)) return false;
    const added = ring.add(event, ++this.order);
    if (added) this.enforceOverallBounds();
    return added;
  }

  enforceOverallBounds() {
    const active = [...this.devices.values()];
    const totals = () => ({ bytes: active.reduce((n, ring) => n + ring.bytes, 0), events: active.reduce((n, ring) => n + ring.events.length, 0) });
    let total = totals();
    while (total.bytes > this.limits.maxBytesOverall || total.events > this.limits.maxEventsOverall) {
      const oldest = active.filter((ring) => ring.events.length).sort((a, b) => a.events[0].order - b.events[0].order)[0];
      if (!oldest) break;
      oldest.evictOldest();
      total = totals();
    }
  }

  setState(state, reason = null) {
    const previous = this.state;
    this.state = state;
    this.reason = reason;
    for (const ring of this.devices.values()) {
      if (ring.state === 'shutdown' || ring.state === 'approval_required' && ring.reason === 'ca_trust_failed') continue;
      if (!this.boots.has(ring.udid) && state !== 'shutdown') continue;
      ring.state = state;
      ring.reason = publicReason(state, reason) || null;
    }
    if (previous === 'starting' && state !== 'starting') this.resolveReady();
  }

  helperExited(child, code) {
    if (!child || this.child !== child) return;
    this.child = null;
    this.childFence = null;
    this.helperReady = false;
    const runDir = this.childRunDir;
    this.childRunDir = null;
    if (runDir) {
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
    }
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    if (this.closed) return;
    const approval = ['starting', 'approval_required'].includes(this.state) && this.diagnostics.some((line) => /system extension|approval|permission|redirector/i.test(line));
    this.setState(approval ? 'approval_required' : 'helper_failed', approval ? 'extension_approval_required' : 'helper_exited');
    this.resolveReady();
    if (!this.configDirty) this.scheduleRestart();
  }

  scheduleRestart() {
    if (this.closed || this.configDirty || this.restartTimer) return;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.restartAttempt++, 6));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.configDirty) return;
      this.startHelper().catch(() => {
        this.setState('helper_failed', 'helper_exited');
        this.resolveReady();
        this.scheduleRestart();
      });
    }, delay).unref();
  }

  async processFence(pid) {
    const result = await exec('ps', ['-o', 'pid=,lstart=', '-p', String(pid)], { timeout: 2000 });
    return parseProcessFence(pid, result.stdout);
  }

  async stopOwnedChild(signal = 'SIGTERM') {
    const child = this.child;
    const fence = this.childFence;
    if (!child || child.exitCode !== null || !fence) return false;
    let current, failures = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { current = await this.processFence(child.pid); break; }
      catch { failures++; if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    if (failures === 3) return false;
    if (current !== fence || this.child !== child) return false;
    return child.kill(signal);
  }

  resolveReady() {
    for (const resolve of this.readyWaiters) resolve(this.status());
    this.readyWaiters.clear();
  }

  async beforeLaunch(udid) {
    const id = canonical(udid);
    if (!id) return this.status();
    try { await this.tick(); } catch {}
    if (this.state !== 'starting') return this.deviceStatus(id);
    let ready;
    const readiness = new Promise((resolve) => { ready = resolve; this.readyWaiters.add(resolve); });
    try {
      await Promise.race([readiness, new Promise((resolve) => setTimeout(resolve, this.readyWaitMs))]);
    } finally {
      this.readyWaiters.delete(ready);
    }
    return this.deviceStatus(id);
  }

  deviceStatus(udid) {
    const id = canonical(udid);
    const ring = id && this.devices.get(id);
    if (!ring) return { ...this.status(), udid: id || String(udid) };
    return { schemaVersion: 1, enabled: this.enabled, udid: id, epoch: ring.epoch, state: ring.state, ...(ring.reason ? { reason: ring.reason } : {}), ...(['setup_required', 'approval_required'].includes(ring.state) ? { setupCommand: SETUP_COMMAND } : {}) };
  }

  snapshot(udid, options = {}) {
    const id = canonical(udid);
    if (!id) throw Object.assign(new Error('Network capture requires an exact simulator UDID.'), { status: 400, code: 'exact_udid_required' });
    const ring = this.devices.get(id);
    if (ring) return ring.response(options);
    const temporary = new DeviceCaptureRing(id, this.limits);
    temporary.state = this.state === 'capturing' ? 'unavailable' : this.state;
    temporary.reason = publicReason(temporary.state, this.reason) || (temporary.state === 'unavailable' ? 'boot_identity_unavailable' : null);
    if (this.state === 'shutdown') temporary.shutdown();
    return temporary.response(options);
  }

  async retry(udid) {
    const id = canonical(udid);
    if (!id) throw Object.assign(new Error('Network capture retry requires an exact simulator UDID.'), { status: 400, code: 'exact_udid_required' });
    const ring = this.devices.get(id);
    if (ring) ring.trustRetryAt = 0;
    this.setupState(true);
    await this.tick();
    if (!this.child && !this.setupState()) await this.ensureHelper();
    return this.deviceStatus(id);
  }

  confirmShutdown(udid) {
    const id = canonical(udid);
    if (!id) throw new Error('Confirmed network shutdown requires an exact simulator UDID.');
    const tickBarrier = this.tickChain;
    const run = tickBarrier.then(() => {
      const commit = this.reconcileChain.then(async () => {
        const ring = this.devices.get(id);
        const candidate = new Map(this.boots);
        candidate.delete(id);
        try { await this.publishBoots(candidate); }
        catch (error) {
          this.boots = candidate;
          this.configDirty = true;
          if (ring) ring.shutdown();
          await this.failClosedHelper();
          throw error;
        }
        if (ring) ring.shutdown();
        return this.deviceStatus(id);
      });
      this.reconcileChain = commit.catch(() => {});
      return commit;
    });
    return run;
  }

  async failClosedHelper() {
    this.helperReady = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    if (child) await this.terminateOwnedHelper(child);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.setState('helper_failed', 'helper_exited');
  }

  async terminateOwnedHelper(child) {
    child?.stdio?.[4]?.end();
    if (child && child.exitCode === null && this.child === child) {
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 800))]);
      if (child.exitCode === null && this.child === child) await this.stopOwnedChild('SIGTERM');
      if (child.exitCode === null && this.child === child) await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 800))]);
      if (child.exitCode === null && this.child === child) await this.stopOwnedChild('SIGKILL');
      if (child.exitCode === null && this.child === child) await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 1500))]);
      if (child.exitCode === null && this.child === child) throw new Error('Capture helper did not exit during fail-closed termination.');
    }
    if (child && child.exitCode !== null && this.child === child) this.helperExited(child, child.exitCode);
  }

  close() {
    if (!this.closePromise) this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  async closeOnce() {
    this.closed = true;
    this.state = 'shutdown';
    this.reason = 'server_shutting_down';
    for (const ring of this.devices.values()) ring.shutdown();
    this.boots.clear();
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.resolveReady();
    await Promise.allSettled([this.startPromise, this.tickChain, this.reconcileChain].filter(Boolean));
    this.state = 'shutdown';
    this.reason = 'server_shutting_down';
    this.boots.clear();
    for (const ring of this.devices.values()) ring.shutdown();
    try { await this.writeConfig(); } catch {}
    await this.terminateOwnedHelper(this.child);
  }
}

export async function captureHelperCommand({ runtime, home, addon, upstreamCAFiles = [] }) {
  const command = path.join(runtime, 'bin', 'python');
  const args = ['-c', 'from mitmproxy.tools.main import mitmdump; mitmdump()', '--mode', 'local', '--set', `confdir=${path.join(home, 'ca')}`, '--set', 'flow_detail=0', '--set', 'termlog_verbosity=warn', '-s', addon];
  if (upstreamCAFiles.length) {
    if (upstreamCAFiles.length > 16 || upstreamCAFiles.some((file) => typeof file !== 'string' || !file.length)) throw new Error('Configure at most 16 upstream CA file paths.');
    const custom = upstreamCAFiles.map((file) => path.resolve(file));
    if (new Set(custom).size !== custom.length) throw new Error('Configured upstream CA file paths must be unique.');
    const result = await exec(command, ['-c', 'import certifi; print(certifi.where())'], { timeout: 5000 });
    const sources = [result.stdout.trim(), ...custom];
    let total = 0;
    const parts = sources.map((file) => {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Configured upstream CA input must be a bounded regular file.');
      const value = fs.readFileSync(file);
      total += value.length;
      if (total > 8 * 1024 * 1024) throw new Error('Configured upstream CA inputs exceed the 8 MiB aggregate limit.');
      if (!value.includes(Buffer.from('BEGIN CERTIFICATE'))) throw new Error('Configured upstream CA input is not a PEM certificate bundle.');
      return value;
    });
    const bundle = path.join(home, 'upstream-ca-bundle.pem');
    const temporary = `${bundle}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, Buffer.concat(parts.flatMap((part) => [part, Buffer.from('\n')])), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, bundle);
    args.push('--set', `ssl_verify_upstream_trusted_ca=${bundle}`);
  }
  return { command, args };
}

export function parseNetworkQuery(query) {
  const rawAfter = query.get('after') ?? '0';
  const rawLimit = query.get('limit') ?? '256';
  const after = Number(rawAfter), requestedLimit = Number(rawLimit), epoch = query.get('epoch') || undefined;
  if (!/^\d+$/.test(rawAfter) || !Number.isSafeInteger(after)) throw Object.assign(new Error('after must be a nonnegative safe integer.'), { status: 400, code: 'invalid_cursor' });
  if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw Object.assign(new Error('limit must be a positive safe integer.'), { status: 400, code: 'invalid_limit' });
  if (epoch !== undefined && !UUID.test(epoch)) throw Object.assign(new Error('epoch must be a UUID.'), { status: 400, code: 'invalid_epoch' });
  return { after, epoch, limit: Math.min(requestedLimit, NETWORK_LIMITS.maxBatchEvents) };
}

export function parseProcessFence(pid, output) {
  const fence = String(output).trim();
  if (!fence.startsWith(`${pid} `)) throw new Error('Capture helper process identity is unavailable.');
  return fence;
}
