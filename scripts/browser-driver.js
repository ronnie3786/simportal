// Small CDP driver for opt-in local UI checks. Uses an isolated installed Chrome,
// never an existing browser profile. No npm dependencies or browser downloads.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, label) {
  for (let n = 0; n < 200; n++) { if (await fn()) return; await wait(50); }
  throw new Error(`Timed out: ${label}`);
}
export async function browser(root) {
  const profile = path.join(root, 'chrome');
  const executable = process.env.SIMPORTAL_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!fs.existsSync(executable)) throw new Error('Set SIMPORTAL_TEST_CHROME to an installed Chrome/Chromium; no installation is attempted.');
  const child = spawn(executable, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-extensions', '--use-mock-keychain', '--password-store=basic', '--disk-cache-size=1', 'about:blank'], { stdio: 'ignore' });
  let socket;
  async function close() {
    socket?.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise((r) => child.once('exit', r)), wait(2000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
  try {
    await until(() => fs.existsSync(path.join(profile, 'DevToolsActivePort')), 'browser startup');
    const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let seq = 0;
    const pending = new Map(), exceptions = [];
    socket.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error.message)); else p?.resolve(m.result);
      }
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.text);
    };
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression) => {
      const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    await call('Page.enable'); await call('Runtime.enable');
    return { call, evaluate, exceptions, close };
  } catch (e) { await close(); throw e; }
}
