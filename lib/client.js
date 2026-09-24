// HTTP client for the CLI and MCP server. Starts the server in the background on first use,
// so agents never have to think about whether it's running.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, HOME, LOG_PATH, loadConfig } from './config.js';

export const PID_PATH = path.join(HOME, 'server.pid');

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body || {};
  }
}

export function baseUrl(config = loadConfig()) {
  return `http://127.0.0.1:${config.port}`;
}

export async function healthy(config = loadConfig()) {
  try {
    const r = await fetch(`${baseUrl(config)}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json()).name === 'simportal';
  } catch {
    return false;
  }
}

export async function ensureServer({ quiet = false } = {}) {
  const config = loadConfig();
  if (await healthy(config)) return config;
  if (!fs.existsSync(path.join(ROOT, 'bin', 'simbridge'))) {
    throw new Error(`The native helper isn't built. Run: ${path.join(ROOT, 'native', 'build.sh')}`);
  }
  fs.mkdirSync(HOME, { recursive: true });
  const out = fs.openSync(LOG_PATH, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'simportal.js'), 'serve', '--quiet'], {
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  if (!quiet) process.stderr.write('Starting the SimPortal server in the background…\n');
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await healthy(config)) return config;
  }
  throw new Error(`The SimPortal server didn't start. See ${LOG_PATH}`);
}

export async function api(method, route, body, { raw = false, headers = {}, timeoutMs = 300_000 } = {}) {
  const config = await ensureServer({ quiet: true });
  const init = {
    method,
    headers: { Authorization: `Bearer ${config.token}`, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) init.body = body;
    else {
      init.body = JSON.stringify(body);
      init.headers['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch(baseUrl(config) + route, init);
  if (!res.ok) {
    let err = {};
    try {
      err = await res.json();
    } catch {}
    throw new ApiError(res.status, err);
  }
  if (raw) return res;
  return res.json();
}

export const dev = (ref) => `/api/devices/${encodeURIComponent(ref ?? '@focus')}`;
