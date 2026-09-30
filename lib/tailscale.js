// Tailnet identity and `tailscale serve` wiring. Everything here shells out to the
// tailscale CLI; nothing is exposed beyond the tailnet (no Funnel).
import fs from 'node:fs';
import { run } from './simctl.js';

const CANDIDATES = ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
export const tailscaleBin = () => CANDIDATES.find((p) => fs.existsSync(p)) || 'tailscale';

async function tsJSON(args) {
  return JSON.parse((await run(tailscaleBin(), args, { timeout: 10_000 })).toString());
}

/** { dnsName, ownerLogin } for this Mac, or null when Tailscale isn't running. */
export async function identity() {
  try {
    const s = await tsJSON(['status', '--json']);
    const self = s.Self || {};
    const owner = s.User?.[String(self.UserID)]?.LoginName || null;
    return { dnsName: (self.DNSName || '').replace(/\.$/, ''), hostName: self.HostName || null, ownerLogin: owner?.toLowerCase() || null, online: s.BackendState === 'Running' };
  } catch {
    return null;
  }
}

/** The raw `tailscale status --json` document (peers included), or null. */
export async function status() {
  try {
    return await tsJSON(['status', '--json']);
  } catch {
    return null;
  }
}

/** Whether `tailscale serve` already proxies httpsPort to our local port. */
export async function serveState(httpsPort, localPort) {
  try {
    const s = await tsJSON(['serve', 'status', '--json']);
    // Persistent (--bg) config lives at the top level; foreground sessions under Foreground.
    const configs = [s, ...Object.values(s.Foreground || {})]; // persistent first
    const conf = configs.find((c) => c.TCP?.[String(httpsPort)]);
    if (!conf) return { configured: false, portInUse: false };
    const web = Object.entries(conf.Web || {}).find(([hostPort]) => hostPort.endsWith(`:${httpsPort}`))?.[1];
    const proxy = web?.Handlers?.['/']?.Proxy || '';
    const ours = proxy.replace(/\/$/, '').endsWith(`:${localPort}`);
    return { configured: ours, portInUse: !ours, proxy, persistent: conf === s };
  } catch {
    return { configured: false, portInUse: false };
  }
}

export async function enableServe(httpsPort, localPort) {
  const state = await serveState(httpsPort, localPort);
  if (state.portInUse) throw new Error(`Tailscale HTTPS port ${httpsPort} already proxies to ${state.proxy}. Pick another with --https-port.`);
  // A foreground (temporary) serve doesn't survive; only a --bg config counts as enabled.
  if (state.configured && state.persistent) return;
  await run(tailscaleBin(), ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`], { timeout: 20_000 });
}

export async function disableServe(httpsPort, localPort) {
  const state = await serveState(httpsPort, localPort);
  if (!state.configured || !state.persistent) return false;
  await run(tailscaleBin(), ['serve', `--https=${httpsPort}`, 'off'], { timeout: 20_000 });
  return true;
}
