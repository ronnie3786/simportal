// Same-host artifact handoff and bounded simulator effects. Nothing here compiles, downloads
// runtimes, changes global Xcode selection or reuses a device. Simulator data is deleted only
// by an explicitly confirmed `deleting_simulator` step for one exact, shut-down UDID.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import { PKT } from './bridge.js';
import { problem } from './portal-contract.js';
import { measureBuild, removeBuild } from './build-storage.js';
import { liveBlockers } from './simulator-storage.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const within = (root, file) => file !== root && !path.relative(root, file).startsWith(`..${path.sep}`) && path.relative(root, file) !== '..' && !path.isAbsolute(path.relative(root, file));
const safeFailure = (code, message, noEffect = false) => Object.assign(problem(code, message), { noEffect });
const version = (v) => String(v).split('.').map(Number);
export function newerThan(a, b) {
  const x = version(a), y = version(b);
  return [0, 1, 2].reduce((r, i) => r || Math.sign((x[i] || 0) - (y[i] || 0)), 0) > 0;
}

export async function permittedApp(appPath, roots) {
  if (!roots.length) throw problem('artifact_roots_required', 'Configure lifecycle.artifactRoots on the server before handing off a local app.', 403);
  let real;
  try { real = await fsp.realpath(appPath); } catch { throw problem('app_missing', 'The app directory does not exist on this server host.'); }
  for (const root of roots) {
    let resolved;
    try { resolved = await fsp.realpath(root); } catch { continue; }
    if ((real === resolved || within(resolved, real)) && (await fsp.lstat(real)).isDirectory() && real.endsWith('.app')) return real;
  }
  throw problem('artifact_not_allowed', 'The app must resolve inside an explicitly configured artifact root.', 403);
}

// Hash and copy regular files only, with deterministic relative paths and executable modes.
// No symlinks, sockets, FIFOs, archives, URLs, or caller-selected destination paths.
export const stageApp = (source, destination, options) => transferApp(source, destination, options);
export const hashApp = (source, options) => transferApp(source, null, options);
async function transferApp(source, destination, { maxBytes, reserveBytes = 0, maxFiles = 20000, freeBytes = async () => Infinity }) {
  source = await fsp.realpath(source);
  const hash = crypto.createHash('sha256');
  let bytes = 0, files = 0;
  if (destination) await fsp.mkdir(destination, { recursive: false, mode: 0o700 });
  async function visit(relative = '') {
    const entries = await fsp.readdir(path.join(source, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const rel = path.join(relative, entry.name), src = path.join(source, rel), dst = destination ? path.join(destination, rel) : null;
      if (++files > maxFiles) throw problem('artifact_too_large', 'App exceeds the bounded file count.');
      const real = await fsp.realpath(src);
      if (!within(source, real)) throw problem('unsafe_artifact', 'App contains a path outside its bundle.');
      const st = await fsp.lstat(src);
      if (st.isSymbolicLink()) throw problem('unsafe_artifact', 'Symlinks are not accepted in lifecycle v1 artifacts. Supply a materialized simulator app.');
      if (st.isDirectory()) {
        hash.update(JSON.stringify(['directory', rel]) + '\n');
        if (dst) await fsp.mkdir(dst, { mode: 0o700 });
        await visit(rel);
      } else if (st.isFile()) {
        bytes += st.size;
        if (bytes > maxBytes) throw problem('artifact_too_large', `App exceeds the staging byte budget (${bytes} of ${maxBytes} bytes).`);
        if (await freeBytes() < reserveBytes + st.size) throw problem('artifact_too_large', 'Staging would leave the volume below its configured free-space reserve.');
        const input = await fsp.open(src, constants.O_RDONLY | constants.O_NOFOLLOW);
        let output;
        try {
          const opened = await input.stat();
          if (!opened.isFile() || opened.size !== st.size || opened.ino !== st.ino || opened.dev !== st.dev) throw problem('artifact_changed', 'App changed while staging; submit an immutable build.');
          const executable = !!(st.mode & 0o111);
          hash.update(JSON.stringify(['file', rel, st.size, executable]) + '\n');
          if (dst) output = await fsp.open(dst, 'wx', executable ? 0o500 : 0o400);
          const buffer = Buffer.alloc(1024 * 1024);
          let copied = 0;
          while (copied < st.size) {
            const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, st.size - copied), copied);
            if (!bytesRead) throw problem('artifact_changed', 'App changed while staging.');
            hash.update(buffer.subarray(0, bytesRead));
            let written = 0;
            while (output && written < bytesRead) written += (await output.write(buffer, written, bytesRead - written, copied + written)).bytesWritten;
            copied += bytesRead;
          }
          const after = await input.stat();
          if (after.size !== st.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw problem('artifact_changed', 'App changed while staging.');
          await output?.sync();
        } finally { await input.close(); await output?.close(); }
      } else throw problem('unsafe_artifact', 'Only directories and regular files may be staged.');
    }
    if (destination) {
      const dir = await fsp.open(path.join(destination, relative), 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  }
  try { await visit(); return { digest: `sha256:${hash.digest('hex')}`, digestFormat: 'simportal-app-tree-v1', bytes, entries: files }; }
  catch (error) { if (destination) await fsp.rm(destination, { recursive: true, force: true }); throw error; }
}

export async function inspectApp(app, { run, runtime, arch }) {
  let info, build, archs;
  try {
    info = JSON.parse((await run('plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Info.plist')])).toString());
    if (typeof info.CFBundleExecutable !== 'string' || !/^[^/\\\x00-\x1f]+$/.test(info.CFBundleExecutable) || ['.', '..'].includes(info.CFBundleExecutable)) throw new Error('executable');
    const executable = path.join(app, info.CFBundleExecutable);
    if (!(await fsp.lstat(executable)).isFile() || !((await fsp.stat(executable)).mode & 0o111)) throw new Error('executable');
    archs = (await run('xcrun', ['lipo', '-archs', executable])).toString().trim().split(/\s+/);
    build = (await run('xcrun', ['vtool', '-arch', arch, '-show-build', executable])).toString();
  } catch { throw problem('invalid_app', 'Cannot inspect this app executable and Info.plist. Supply a compiled simulator .app, not an IPA or device build.'); }
  if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(info.CFBundleIdentifier || '') || info.CFBundlePackageType !== 'APPL') throw problem('invalid_app', 'App has no valid application bundle identifier/type.');
  if (!Array.isArray(info.CFBundleSupportedPlatforms) || !info.CFBundleSupportedPlatforms.includes('iPhoneSimulator') || !/platform\s+IOSSIMULATOR\b/.test(build)) throw problem('device_build', 'Only iOS simulator apps are accepted; device builds cannot run here.');
  if (!archs.includes(arch)) throw problem('architecture_mismatch', 'App lacks the server’s native simulator architecture.');
  const binaryMin = build.match(/\bminos\s+(\d+(?:\.\d+){0,2})\b/)?.[1];
  if (!binaryMin || !/^\d+(?:\.\d+){0,2}$/.test(info.MinimumOSVersion || '')) throw problem('invalid_app', 'App is missing a valid deployment target.');
  const minimumOS = newerThan(binaryMin, info.MinimumOSVersion) ? binaryMin : info.MinimumOSVersion;
  if (runtime && newerThan(minimumOS, runtime.version)) throw problem('deployment_target', 'App deployment target is newer than the selected runtime.');
  return { bundleId: info.CFBundleIdentifier, version: String(info.CFBundleShortVersionString || '').slice(0, 100), build: String(info.CFBundleVersion || '').slice(0, 100), platform: 'iPhoneSimulator', architectures: archs, minimumOS };
}

// The probe validates an AVC configuration and an IDR frame with valid AVCC NAL framing.
// It does not claim to have decoded/displayed pixels; that is a browser/client observation.
export function validAvcConfig(payload) {
  if (payload.length < 12) return false;
  const n = payload.readUInt16BE(0), offset = 6 + n;
  if (payload.length < offset + 7 || !/^avc1\.[0-9a-f]{6}$/i.test(payload.subarray(2, 2 + n).toString())) return false;
  if (!payload.readUInt16BE(2 + n) || !payload.readUInt16BE(4 + n)) return false;
  const avcc = payload.subarray(offset);
  if (avcc[0] !== 1 || (avcc[4] & 3) !== 3) return false;
  let i = 6, sps = avcc[5] & 31;
  if (!sps) return false;
  function nal(type) {
    if (i + 2 > avcc.length) return false;
    const size = avcc.readUInt16BE(i); i += 2;
    if (!size || i + size > avcc.length || (avcc[i] & 31) !== type) return false;
    i += size; return true;
  }
  for (let j = 0; j < sps; j++) if (!nal(7)) return false;
  if (i >= avcc.length) return false;
  const pps = avcc[i++]; if (!pps) return false;
  for (let j = 0; j < pps; j++) if (!nal(8)) return false;
  return true;
}
export function validKeyframe(payload) {
  if (payload.length < 14 || !(payload[0] & 1)) return false;
  let i = 9, idr = false;
  while (i < payload.length) {
    if (i + 4 > payload.length) return false;
    const size = payload.readUInt32BE(i); i += 4;
    if (!size || i + size > payload.length) return false;
    if ((payload[i] & 31) === 5) idr = true;
    i += size;
  }
  return idr;
}

export async function probeStream(sessions, device, { timeoutMs = 20000 } = {}) {
  let session, viewer, timer, gone, expired = false;
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(problem('stream_unavailable', 'No valid initial H.264 configuration/keyframe arrived before the probe ended.'));
      timer = setTimeout(() => { expired = true; fail(); }, timeoutMs);
      sessions.get(device).then((s) => {
        session = s;
        if (expired) return;
        let configured = false;
        gone = fail;
        session.once('exit', gone);
        viewer = { probe: true, codec: 'h264', scale: 1, ws: { bufferedAmount: 0, close: fail, sendParts(parts) {
          const type = parts[0][0], data = Buffer.concat(parts.slice(1));
          if (type === PKT.H264_CONFIG) configured = validAvcConfig(data);
          if (type === PKT.H264_FRAME && configured && validKeyframe(data)) resolve({ kind: 'encoded_h264_keyframe', observedAt: new Date().toISOString(), width: s.info.width, height: s.info.height, clientDisplayed: false });
        } } };
        session.addViewer(viewer);
      }).catch(fail);
    });
  } finally {
    clearTimeout(timer);
    if (gone) session?.removeListener('exit', gone);
    if (viewer) session?.removeViewer(viewer); // turns encoding off when no real viewer remains
  }
}

export function appProcessListed(output, bundleId, pid) {
  return output.split('\n').some((line) => {
    const [listedPid, , label] = line.trim().split(/\s+/);
    return Number(listedPid) === pid && label?.startsWith(`UIKitApplication:${bundleId}[`);
  });
}

export function createPortalAdapter({ sim, sessions, helperPath, dir, settings, releaseStream, forgetDevice = () => {}, confirmShutdown = async () => {} }) {
  dir = path.resolve(dir);
  const roots = settings.artifactRoots || [];
  const reserveBytes = settings.minFreeBytes ?? 20_000_000_000;
  const maxBytes = settings.maxAppBytes ?? 2_000_000_000;
  const maxArtifactBytes = settings.maxArtifactBytes ?? 40_000_000_000;
  const artifacts = path.join(dir, 'artifacts');
  let stagingTail = Promise.resolve();
  fs.mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  if (!Array.isArray(roots) || roots.some((r) => typeof r !== 'string' || !path.isAbsolute(r))) throw new Error('lifecycle.artifactRoots must contain absolute paths');
  for (const n of [reserveBytes, maxBytes, maxArtifactBytes]) if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid lifecycle byte limit');
  const freeBytes = async () => { const s = await fsp.statfs(dir); return s.bavail * s.bsize; };
  // Optional simslim (github.com/MobAI-App/simslim): boot each newly created preview simulator with
  // its background daemons disabled. Opt-in and scoped to the portal's own device; a failure falls
  // back to a stock boot so a preview never fails because of slimming.
  const slim = slimSettings(settings.slim);
  async function bootSlim(udid) {
    if (!slim.enabled) return null;
    const args = ['on', udid, ...(slim.profile ? ['--profile', slim.profile] : [])];
    try {
      await sim.run(slim.binary, args, { timeout: slim.timeoutMs, maxBuffer: 1024 * 1024 });
      return { applied: true, profile: slim.profile ? path.basename(slim.profile) : 'default' };
    } catch (error) {
      return { applied: false, error: String(error?.message || error).slice(0, 300) };
    } finally {
      sim.invalidate?.();
    }
  }
  async function toolchain() {
    return (async () => {
      try {
        const data = JSON.parse((await sim.run(helperPath, ['doctor'], { timeout: 20000 })).toString());
        if (!data.ok) throw new Error();
        return { developerDir: data.developerDir, xcode: data.xcode, coreSimulator: data.coreSimulator, helperDigest: `sha256:${crypto.createHash('sha256').update(await fsp.readFile(helperPath)).digest('hex')}`, architecture: process.arch === 'arm64' ? 'arm64' : 'x86_64' };
      } catch { throw problem('toolchain_unavailable', 'The server’s helper/toolchain check failed. Build the helper and run doctor before starting a portal.'); }
    })();
  }
  async function disk() { if (await freeBytes() < reserveBytes) throw problem('low_disk', 'Free space is below lifecycle.minFreeBytes; no new simulator step was started.'); }
  async function owned(portal) {
    if (!portal.owned || !UUID.test(portal.udid || '')) throw safeFailure('device_unknown', 'No exact owned simulator receipt exists.', true);
    const device = (await sim.inventory({ maxAgeMs: 0 })).devices.find((d) => d.udid === portal.udid);
    if (!device || device.runtime.id !== portal.device.runtime.id || device.deviceType.id !== portal.device.type.id) throw safeFailure('device_missing', 'Recorded simulator is missing or its pinned identity changed. Nothing else was selected.', true);
    return device;
  }
  const buildPath = (build) => path.join(artifacts, 'builds', build.id, 'App.app');
  async function stage(source, destination, { runtime, toolchain: tc, sourceRevision }) {
    // One storage-accounting/copy transaction at a time, shared by builds and portals.
    const previous = stagingTail;
    let release;
    stagingTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      let used = 0;
      async function sum(p) {
        for (const e of await fsp.readdir(p, { withFileTypes: true })) {
          const file = path.join(p, e.name);
          if (e.isDirectory()) await sum(file);
          else used += (await fsp.lstat(file)).size;
        }
      }
      await sum(artifacts);
      if (used >= maxArtifactBytes) throw problem('artifact_storage_full', 'Retained artifact storage limit reached; no artifacts were silently deleted.');
      await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const discard = () => fsp.rm(path.dirname(destination), { recursive: true, force: true });
      let content;
      try { content = await stageApp(source, destination, { maxBytes: Math.min(maxBytes, maxArtifactBytes - used), reserveBytes, freeBytes }); }
      catch (error) { await discard(); throw error; }
      let metadata;
      try { metadata = await inspectApp(destination, { run: sim.run, runtime, arch: tc.architecture }); }
      catch (error) { await discard(); throw error; }
      for (let directory = path.dirname(destination); ; directory = path.dirname(directory)) {
        const parent = await fsp.open(directory, 'r');
        try { await parent.sync(); } finally { await parent.close(); }
        if (directory === dir) break;
      }
      return { ...metadata, ...content, sourceRevision: sourceRevision || null, provenance: 'caller_reported_revision; server_staged_bytes', stagedAt: new Date().toISOString() };
    } finally { release(); }
  }
  async function verifyBuild(build) {
    if (!UUID.test(build?.id || '') || build.status !== 'ready' || !build.artifact?.digest) throw problem('build_not_ready', 'No ready registered build exists.', 409);
    const content = await hashApp(buildPath(build), { maxBytes });
    if (content.digest !== build.artifact.digest) throw problem('artifact_changed', 'Registered checkpoint bytes no longer match their saved digest. No preview will be created.');
    return buildPath(build);
  }
  async function manifest(build, artifact) {
    const file = path.join(path.dirname(buildPath(build)), 'manifest.json');
    const fd = await fsp.open(`${file}.pending`, 'wx', 0o400);
    try { await fd.writeFile(JSON.stringify({ version: 1, serverId: build.serverId, buildId: build.id, scope: build.scope, source: build.source, createdAt: build.createdAt, artifact }, null, 2) + '\n'); await fd.sync(); }
    finally { await fd.close(); }
    await fsp.rename(`${file}.pending`, file);
    const parent = await fsp.open(path.dirname(file), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
  async function cleanupCheck(portals) {
    let inventory = { devices: [] }, unavailable = false;
    if (portals.some((p) => p.udid)) {
      try { inventory = await sim.inventory({ maxAgeMs: 0 }); }
      catch { unavailable = true; }
    }
    return (subset) => {
      const reasons = [];
      for (const p of subset) {
        if (!p.udid) continue;
        if (unavailable) { reasons.push('Simulator state could not be verified. Try again after inventory is available.'); continue; }
        const d = inventory.devices.find((d) => d.udid === p.udid);
        const session = sessions.peek?.(p.udid);
        if (d && d.state !== 'Shutdown') reasons.push(`Preview ${p.name} (${p.id}) is ${d.state}. Shut it down before deleting its build.`);
        if (session?.info || session?.viewers?.size) reasons.push(`Preview ${p.name} (${p.id}) has an active streaming session.`);
      }
      return reasons;
    };
  }
  const cleanupBlockers = async (portals) => (await cleanupCheck(portals))(portals);
  // Exact UDID, fresh listing. Unavailable devices count: they still hold data.
  async function simulator(udid) {
    return (await sim.deviceRecords()).find((d) => d.udid.toUpperCase() === udid) || null;
  }
  const simulatorBlockers = async (record) => liveBlockers(record, sessions.peek?.(record.udid));
  return {
    toolchain, cleanupBlockers, cleanupCheck, simulator, simulatorBlockers,
    measureBuild: (id, budget) => measureBuild(dir, id, budget),
    async storage() {
      const stat = await fsp.statfs(dir);
      const available = stat.bavail * stat.bsize, total = stat.blocks * stat.bsize;
      return { totalBytes: total, usedOrReservedBytes: total - available, freeBytes: available, minFreeBytes: reserveBytes, admissionAllowed: available >= reserveBytes, observedAt: new Date().toISOString() };
    },
    async perform(step, { portal, build, payload, operation, associatedPortals = [] }) {
      const staged = build ? buildPath(build) : portal ? path.join(artifacts, portal.id, 'App.app') : null;
      switch (step) {
        case 'deleting_simulator': {
          const record = await simulator(payload.udid);
          if (!record) {
            await confirmShutdown(payload.udid);
            return { udid: payload.udid, removed: true, alreadyAbsent: true, observedBytesBefore: null };
          }
          if ((record.lastUsedAt || null) !== payload.expectedLastUsedAt) throw safeFailure('simulator_changed', 'This simulator was used after the deletion was confirmed. Nothing was deleted.', true);
          const blockers = await simulatorBlockers(record);
          if (blockers.length) throw safeFailure('simulator_in_use', blockers.join(' '), true);
          try { await sim.deleteDevice(record.udid); }
          catch (err) {
            // CoreSimulator refuses, without acting, to delete a device that is not shut down.
            if (/current state:/i.test(err.message)) throw safeFailure('simulator_in_use', `${record.name} changed state before deletion. Nothing was deleted.`, true);
            throw err;
          }
          if (await simulator(payload.udid)) throw problem('deletion_unconfirmed', 'The simulator is still listed after deletion. Inspect it before another request.');
          await confirmShutdown(payload.udid);
          // Housekeeping only: a failure here must not make a confirmed deletion uncertain.
          try { forgetDevice(payload.udid); } catch {}
          return { udid: payload.udid, removed: true, alreadyAbsent: false, observedBytesBefore: record.dataBytes };
        }
        case 'deleting_build': {
          const blockers = await cleanupBlockers(associatedPortals);
          if (blockers.length) throw safeFailure('build_in_use', blockers.join(' '), true);
          // Cleanup remains available below the disk floor. It does not inspect or
          // delete the caller's original app, and never invokes simulator commands.
          return removeBuild(dir, build.id);
        }
        case 'validating_build': {
          await disk();
          const tc = await toolchain();
          const source = await permittedApp(payload.appPath, roots);
          await inspectApp(source, { run: sim.run, arch: tc.architecture });
          return { toolchain: tc };
        }
        case 'staging_build': {
          const source = await permittedApp(payload.appPath, roots);
          const artifact = await stage(source, staged, { toolchain: build.toolchain, sourceRevision: build.source.revision });
          await manifest(build, artifact);
          return artifact;
        }
        case 'validating': {
          await disk();
          const tc = await toolchain();
          const inv = await sim.inventory({ maxAgeMs: 0 });
          const type = inv.deviceTypes.find((t) => t.id === payload.deviceType);
          const runtime = inv.runtimes.find((r) => r.id === payload.runtime);
          if (!type || !runtime || runtime.platform !== 'iOS' || !runtime.supportedDeviceTypes.includes(type.id)) throw problem('incompatible_runtime', 'Select exact available iOS runtime and compatible device-type identifiers from capabilities.');
          const source = build ? await verifyBuild(build) : await permittedApp(payload.appPath, roots);
          await inspectApp(source, { run: sim.run, runtime, arch: tc.architecture });
          return { device: { type, runtime }, toolchain: tc };
        }
        case 'staging_app': {
          if (build) return { ...build.artifact, registeredBuildId: build.id };
          const source = await permittedApp(payload.appPath, roots);
          return stage(source, staged, { runtime: portal.device.runtime, toolchain: portal.toolchain, sourceRevision: payload.source.revision });
        }
        case 'creating_simulator': {
          try { await disk(); } catch (err) { err.noEffect = true; throw err; }
          const udid = await sim.create(portal.simulatorName, portal.device.type.id, portal.device.runtime.id);
          if (!UUID.test(udid)) throw problem('invalid_create_receipt', 'Create did not return a valid UDID. Do not recreate; inspect the host.');
          return { udid };
        }
        case 'booting': {
          await owned(portal);
          try { await disk(); } catch (err) { err.noEffect = true; throw err; }
          const slimmed = await bootSlim(portal.udid);
          // simslim boots the device itself; boot is idempotent, so a slim boot is still confirmed below.
          await sim.boot(portal.udid, { wait: true });
          const d = await owned(portal);
          if (!d.booted) throw problem('boot_unconfirmed', 'Boot command completed, but the exact device is not observed Booted.');
          return { udid: portal.udid, state: d.state, ...(slimmed ? { slim: slimmed } : {}) };
        }
        case 'installing': {
          await owned(portal);
          if (build) {
            try { await verifyBuild(build); } catch (error) { error.noEffect = true; throw error; }
          }
          const app = await sim.install(portal.udid, staged);
          if (app.bundleId !== portal.artifact.bundleId) throw problem('install_unconfirmed', 'Installed bundle identifier differs from the staged artifact.');
          return { bundleId: app.bundleId, digest: portal.artifact.digest };
        }
        case 'launching': {
          await owned(portal);
          const result = await sim.launch(portal.udid, portal.artifact.bundleId);
          if (!Number.isSafeInteger(result.pid) || result.pid < 1) throw problem('launch_unconfirmed', 'Launch did not return a successful process ID.');
          return { bundleId: portal.artifact.bundleId, pid: result.pid };
        }
        case 'checking_stream': {
          const currentDigest = `sha256:${crypto.createHash('sha256').update(await fsp.readFile(helperPath)).digest('hex')}`;
          if (currentDigest !== portal.toolchain.helperDigest) throw problem('toolchain_changed', 'Helper changed during this operation; readiness was not verified with the pinned helper.');
          const frame = await probeStream(sessions, await owned(portal));
          const pid = operation.steps.find((s) => s.name === 'launching')?.receipt?.pid;
          const processes = (await sim.simctl(['spawn', portal.udid, 'launchctl', 'list'], { timeout: 15000 })).toString();
          if (!appProcessListed(processes, portal.artifact.bundleId, pid)) throw problem('app_exited', 'The launched app process was not present after the first frame. Inspect app diagnostics; the owned simulator was retained.');
          return { ...frame, appProcess: { pid, observedAt: new Date().toISOString() } };
        }
        case 'releasing_stream': await releaseStream(portal.udid); return { udid: portal.udid, released: true, reconnectAllowed: true };
        case 'shutting_down': {
          const d = await owned(portal);
          if (d.state !== 'Shutdown') await sim.shutdown(portal.udid);
          const after = await owned(portal);
          if (after.state !== 'Shutdown') throw problem('shutdown_unconfirmed', 'Shutdown was not confirmed by a fresh inventory.');
          await confirmShutdown(portal.udid);
          return { udid: portal.udid, state: after.state, dataRetained: true };
        }
        default: throw new Error('Unknown portal step');
      }
    },
  };
}

/** Validate the optional `lifecycle.slim` setting. Disabled unless `enabled` is exactly true. */
export function slimSettings(value) {
  if (value === undefined || value === null) return { enabled: false };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('lifecycle.slim must be an object');
  if (value.enabled !== true) return { enabled: false };
  const binary = value.binary ?? 'simslim';
  if (typeof binary !== 'string' || !(binary === 'simslim' || path.isAbsolute(binary))) throw new Error('lifecycle.slim.binary must be an absolute path');
  const profile = value.profile ?? null;
  if (profile !== null && (typeof profile !== 'string' || !path.isAbsolute(profile))) throw new Error('lifecycle.slim.profile must be an absolute path');
  const timeoutMs = value.timeoutMs ?? 600_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000) throw new Error('lifecycle.slim.timeoutMs must be at least 10000');
  return { enabled: true, binary, profile, timeoutMs };
}
