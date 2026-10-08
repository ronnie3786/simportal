// Config (settings + secret token) and state (aliases, pins, focus) live in ~/.simportal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = process.env.SIMPORTAL_HOME || path.join(os.homedir(), '.simportal');
export const CONFIG_PATH = path.join(HOME, 'config.json');
export const STATE_PATH = path.join(HOME, 'state.json');
export const LOG_PATH = path.join(HOME, 'server.log');
export const HELPER_PATH = path.join(ROOT, 'bin', 'simbridge');

const DEFAULT_CONFIG = {
  port: 4280,
  // Only loopback: remote access goes through `tailscale serve`, never a public socket.
  host: '127.0.0.1',
  tailscale: {
    httpsPort: 8530,
    // Requests proxied by `tailscale serve` carry the viewer's tailnet identity. When true,
    // these logins skip the token prompt. An empty list means "the tailnet owner of this Mac".
    trustIdentityHeaders: true,
    allowedLogins: [],
  },
  sessionIdleSeconds: 90,
  networkCapture: { enabled: true, readyWaitMs: 3000, upstreamCAFiles: [] },
  lifecycle: { artifactRoots: [], concurrency: 1, maxQueued: 16, maxRecords: 256, maxBuilds: 256, eventRetention: 128, minFreeBytes: 20_000_000_000, maxAppBytes: 2_000_000_000, maxArtifactBytes: 40_000_000_000 },
  // Other SimPortal Macs for the Machines page. Discovery probes online macOS tailnet peers
  // owned by this Mac's owner on these HTTPS ports (plus tailscale.httpsPort, 8530 and 8531);
  // `peers` adds explicit https origins.
  fleet: { discover: true, peers: [], ports: [] },
};

const DEFAULT_STATE = { aliases: {}, pinned: [], focus: null, recent: {} };

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadConfig() {
  const stored = readJSON(CONFIG_PATH, null);
  const config = {
    ...DEFAULT_CONFIG,
    ...(stored || {}),
    tailscale: { ...DEFAULT_CONFIG.tailscale, ...(stored?.tailscale || {}) },
    lifecycle: { ...DEFAULT_CONFIG.lifecycle, ...(stored?.lifecycle || {}) },
    networkCapture: { ...DEFAULT_CONFIG.networkCapture, ...(stored?.networkCapture || {}) },
    fleet: { ...DEFAULT_CONFIG.fleet, ...(stored?.fleet || {}) },
  };
  if (!config.token) {
    config.token = crypto.randomBytes(24).toString('base64url');
    writeJSON(CONFIG_PATH, config);
  } else if (!stored) {
    writeJSON(CONFIG_PATH, config);
  }
  if (process.env.SIMPORTAL_PORT) config.port = Number(process.env.SIMPORTAL_PORT);
  return config;
}

export function saveConfig(config) {
  writeJSON(CONFIG_PATH, config);
}

export function loadState() {
  const s = readJSON(STATE_PATH, {});
  return { ...DEFAULT_STATE, ...s, aliases: { ...(s.aliases || {}) }, recent: { ...(s.recent || {}) } };
}

export function saveState(state) {
  writeJSON(STATE_PATH, state);
}

/** Read-modify-write so the CLI and server don't clobber each other's changes. */
export function updateState(fn) {
  const state = loadState();
  fn(state);
  saveState(state);
  return state;
}
