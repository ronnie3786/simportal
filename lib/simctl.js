// Thin async wrapper over `xcrun simctl` plus a normalized, cached device inventory.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class SimctlError extends Error {}

export function run(cmd, args, { input, timeout = 120_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let failure = null;
    let timer;
    const grouped = process.platform !== 'win32';
    const child = spawn(cmd, args, { detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] });
    const stop = () => {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        child.kill('SIGKILL');
      }
    };
    const fail = (error) => {
      failure ||= error;
      stop();
    };
    const stdout = [];
    const stderr = [];
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      let bytes = 0;
      stream.on('data', (data) => {
        bytes += data.length;
        if (bytes > maxBuffer) fail(new SimctlError(`${cmd} exceeded maxBuffer (${maxBuffer} bytes)`));
        else chunks.push(data);
      });
      stream.on('error', fail);
    }
    child.on('error', fail);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (failure || code !== 0) {
        stop();
        const msg = (failure?.message || Buffer.concat(stderr).toString() || `${cmd} failed (${signal || code})`)
          .trim().split('\n').filter(Boolean).slice(-3).join(' ');
        reject(new SimctlError(msg));
      } else {
        resolve(Buffer.concat(stdout));
      }
    });
    if (timeout > 0) timer = setTimeout(() => fail(new SimctlError(`${cmd} timed out after ${timeout} ms`)), timeout);
    child.stdin.on('error', fail);
    if (input !== undefined) child.stdin.end(input);
  });
}

let setupCheck = null;

export async function simctl(args, opts) {
  if (!setupCheck) {
    setupCheck = run('xcrun', ['xcodebuild', '-checkFirstLaunchStatus'], { timeout: 15_000, maxBuffer: 1024 * 1024 })
      .catch((error) => { throw new SimctlError(`Xcode setup is not ready. Complete Xcode's first-launch setup before using simulators. ${error.message}`); })
      .finally(() => { setupCheck = null; });
  }
  await setupCheck;
  return run('xcrun', ['simctl', ...args], opts);
}

// --- inventory -------------------------------------------------------------

const FAMILY = { iPhone: 'iphone', iPad: 'ipad', 'Apple Watch': 'watch', 'Apple TV': 'tv', 'Apple Vision': 'vision' };
const capabilityCache = new Map();

/** Screen geometry from the device type's capabilities.plist (cached per device type). */
function screenInfo(bundlePath) {
  if (!bundlePath) return null;
  if (capabilityCache.has(bundlePath)) return capabilityCache.get(bundlePath);
  let info = null;
  try {
    const file = path.join(bundlePath, 'Contents/Resources/capabilities.plist');
    const caps = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
    const c = caps.capabilities || caps;
    const dim = c.ScreenDimensionsCapability || {};
    const main = (c.displays || []).find((d) => d.screenID === 1) || {};
    const scale = dim['main-screen-scale'] || main.scale || 1;
    const width = dim['main-screen-width'] || main.width;
    const height = dim['main-screen-height'] || main.height;
    if (width && height) {
      info = {
        width,
        height,
        scale,
        pointWidth: Math.round(width / scale),
        pointHeight: Math.round(height / scale),
        cornerRadius: main.cornerRadiusUL ?? c.DeviceCornerRadius ?? 0, // points
        homeButton: c.HomeButtonType === 0 || c.HomeButtonType === 1,
      };
    }
  } catch {
    // Unknown layout; the stream reports real pixel sizes anyway.
  }
  capabilityCache.set(bundlePath, info);
  return info;
}

export function slugify(s) {
  return String(s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

let cache = null;
let cacheAt = 0;
let inflight = null;

export async function inventory({ maxAgeMs = 1500 } = {}) {
  if (cache && Date.now() - cacheAt < maxAgeMs) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    const raw = JSON.parse((await simctl(['list', '-j', 'devices', 'devicetypes', 'runtimes'])).toString());
    const runtimes = new Map(raw.runtimes.map((r) => [r.identifier, r]));
    const types = new Map(raw.devicetypes.map((t) => [t.identifier, t]));
    const devices = [];
    for (const [runtimeId, list] of Object.entries(raw.devices)) {
      const rt = runtimes.get(runtimeId);
      const rtName = rt?.name || runtimeId.split('.').pop().replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-/g, ' ');
      for (const d of list) {
        if (!d.isAvailable) continue;
        const type = types.get(d.deviceTypeIdentifier);
        devices.push({
          udid: d.udid,
          name: d.name,
          state: d.state,
          booted: d.state === 'Booted',
          runtime: { id: runtimeId, name: rtName, platform: rt?.platform || rtName.split(' ')[0], version: rt?.version || '' },
          deviceType: { id: d.deviceTypeIdentifier, name: type?.name || '', model: type?.modelIdentifier || '' },
          family: FAMILY[type?.productFamily] || 'other',
          screen: screenInfo(type?.bundlePath),
          lastUsedAt: d.lastUsedAt || d.lastBootedAt || null,
        });
      }
    }
    // Slugs are names; duplicated names get the OS version appended.
    const counts = new Map();
    for (const d of devices) counts.set(slugify(d.name), (counts.get(slugify(d.name)) || 0) + 1);
    for (const d of devices) {
      const base = slugify(d.name);
      d.slug = counts.get(base) > 1 ? slugify(`${d.name} ${d.runtime.name}`) : base;
      if (counts.get(base) > 1 && devices.filter((o) => o.slug === d.slug).length > 1) d.slug = `${d.slug}-${d.udid.slice(0, 4).toLowerCase()}`;
    }
    const deviceTypes = raw.devicetypes.map((t) => ({ id: t.identifier, name: t.name, family: FAMILY[t.productFamily] || 'other' }));
    const runtimeList = raw.runtimes
      .filter((r) => r.isAvailable)
      .map((r) => ({ id: r.identifier, name: r.name, platform: r.platform, version: r.version, supportedDeviceTypes: (r.supportedDeviceTypes || []).map((t) => t.identifier) }));
    cache = { devices, deviceTypes, runtimes: runtimeList };
    cacheAt = Date.now();
    return cache;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export function invalidate() {
  cacheAt = 0;
}

const DEVICE_SET = () => path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices');
const bytesOrNull = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

/**
 * Every device in the default set, unavailable ones included, with the disk and usage
 * details cleanup needs. Always fresh: cleanup decisions must not use a cached listing.
 */
export async function deviceRecords() {
  return recordsFromListing(JSON.parse((await simctl(['list', '-j', 'devices', 'devicetypes', 'runtimes'])).toString()));
}

/** Normalizes one `simctl list -j devices devicetypes runtimes` document. */
export async function recordsFromListing(raw, { deviceSet = DEVICE_SET() } = {}) {
  const runtimes = new Map(raw.runtimes.map((r) => [r.identifier, r]));
  const types = new Map(raw.devicetypes.map((t) => [t.identifier, t]));
  const records = [];
  for (const [runtimeId, list] of Object.entries(raw.devices)) {
    const rt = runtimes.get(runtimeId);
    const rtName = rt?.name || runtimeId.split('.').pop().replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-/g, ' ');
    for (const d of list) {
      const type = types.get(d.deviceTypeIdentifier);
      let createdAt = null;
      try {
        // The device directory's birth time. Only ever the exact UDID under the default set.
        if (/^[A-F0-9-]{36}$/i.test(d.udid)) createdAt = (await fs.promises.stat(path.join(deviceSet, d.udid))).birthtime.toISOString();
      } catch {}
      records.push({
        udid: d.udid,
        name: d.name,
        state: d.state,
        available: d.isAvailable !== false,
        availabilityError: d.isAvailable === false ? String(d.availabilityError || 'Unavailable').slice(0, 200) : null,
        runtime: { id: runtimeId, name: rtName, platform: rt?.platform || rtName.split(' ')[0], version: rt?.version || '' },
        deviceType: { id: d.deviceTypeIdentifier || '', name: type?.name || '' },
        family: FAMILY[type?.productFamily] || 'other',
        dataBytes: bytesOrNull(d.dataPathSize),
        logBytes: bytesOrNull(d.logPathSize),
        // CoreSimulator through Xcode 26 reports lastBootedAt; newer versions report lastUsedAt.
        lastUsedAt: d.lastUsedAt || d.lastBootedAt || null,
        createdAt,
      });
    }
  }
  return records;
}

/** Deletes exactly one device and its data. Callers check state and confirmation first. */
export async function deleteDevice(udid) {
  try {
    await simctl(['delete', udid], { timeout: 120_000 });
  } finally {
    invalidate();
  }
}

// --- operations ------------------------------------------------------------

export async function boot(udid, { wait = true } = {}) {
  try {
    await simctl(['boot', udid]);
  } catch (err) {
    if (!/current state: Booted/i.test(err.message)) throw err;
  }
  invalidate();
  if (wait) await simctl(['bootstatus', udid], { timeout: 240_000 });
  invalidate();
}

export async function shutdown(udid) {
  try {
    await simctl(['shutdown', udid]);
  } catch (err) {
    if (!/current state: Shutdown/i.test(err.message)) throw err;
  }
  invalidate();
}

export const openURL = (udid, url) => simctl(['openurl', udid, url]);
export const uninstall = (udid, bundleId) => simctl(['uninstall', udid, bundleId]);
export const terminate = (udid, bundleId) => simctl(['terminate', udid, bundleId]).catch(() => {});
export const setAppearance = (udid, mode) => simctl(['ui', udid, 'appearance', mode]);
export const pbcopy = (udid, text) => simctl(['pbcopy', udid], { input: text });

export async function launch(udid, bundleId, { relaunch = false } = {}) {
  const out = await simctl(['launch', ...(relaunch ? ['--terminate-running-process'] : []), udid, bundleId]);
  const pid = Number(out.toString().split(':').pop());
  return { bundleId, pid: Number.isFinite(pid) ? pid : null };
}

export async function listApps(udid) {
  const plist = await simctl(['listapps', udid]);
  const json = JSON.parse((await run('plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist })).toString());
  return Object.values(json)
    .map((a) => ({
      bundleId: a.CFBundleIdentifier,
      name: a.CFBundleDisplayName || a.CFBundleName || a.CFBundleIdentifier,
      version: a.CFBundleShortVersionString || '',
      build: a.CFBundleVersion || '',
      type: a.ApplicationType === 'User' ? 'user' : 'system',
    }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'user' ? -1 : 1));
}

/** Installs a .app directory, or an archive (.zip/.ipa/.tar.gz) containing one. */
export async function install(udid, file) {
  let appPath = file;
  let tmp = null;
  if (!file.endsWith('.app')) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-install-'));
    try {
      if (/\.(tar\.gz|tgz)$/i.test(file)) await run('tar', ['-xzf', file, '-C', tmp]);
      else await run('ditto', ['-x', '-k', file, tmp]);
    } catch {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new SimctlError('That file is not a .zip, .ipa or .tar.gz archive. Zip the simulator build (.app) and upload the zip.');
    }
    appPath = findApp(tmp);
    if (!appPath) throw new SimctlError('No .app bundle found in the upload. Upload a zipped simulator build (.app).');
  }
  try {
    const info = JSON.parse((await run('plutil', ['-convert', 'json', '-o', '-', path.join(appPath, 'Info.plist')])).toString());
    await simctl(['install', udid, appPath], { timeout: 300_000 });
    return { bundleId: info.CFBundleIdentifier, name: info.CFBundleDisplayName || info.CFBundleName, version: info.CFBundleShortVersionString || '' };
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function findApp(dir, depth = 0) {
  if (depth > 4) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '__MACOSX') continue;
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith('.app')) return full;
    const nested = findApp(full, depth + 1);
    if (nested) return nested;
  }
  return null;
}

export async function create(name, deviceTypeId, runtimeId) {
  const out = await simctl(['create', name, deviceTypeId, runtimeId]);
  invalidate();
  return out.toString().trim();
}

/** Fallback screenshot when no bridge session is available. */
export async function screenshotPNG(udid) {
  return simctl(['io', udid, 'screenshot', '--type=png', '-']);
}
