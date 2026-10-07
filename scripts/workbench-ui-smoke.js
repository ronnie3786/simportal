#!/usr/bin/env node
// Visual/interaction regression checks against a synthetic HTTP/WebSocket fixture.
// No native helper, real simulator, token, build or global focus is accessed.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { acceptWebSocket } from '../lib/ws.js';
import { browser, until, wait } from './browser-driver.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simportal-workbench-ui-'));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = process.env.SIMPORTAL_UI_EVIDENCE;
if (evidence) fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const fixtures = [
  ['Workspace', 'iphone', 'iPhone 17 Pro', true, 402, 874],
  ['Checkout preview', 'iphone', 'iPhone 17', true, 402, 874],
  ['Reading room', 'ipad', 'iPad Pro 13-inch', true, 600, 800],
  ['Living room', 'tv', 'Apple TV 4K', true, 800, 450],
  ['Design review', 'iphone', 'iPhone 17 Pro', true, 402, 874],
  ['Media player', 'tv', 'Apple TV 4K', true, 800, 450],
  ['iPhone 17 Pro Max', 'iphone', 'iPhone 17 Pro Max', false, 402, 874],
  ['iPad Air', 'ipad', 'iPad Air 11-inch', false, 600, 800],
  ['iPhone 16', 'iphone', 'iPhone 16', false, 402, 874],
  ['Apple TV <img src=x onerror=alert(1)>', 'tv', 'Apple TV 4K', false, 800, 450],
];
const devices = fixtures.map(([name, family, type, booted, width, height], i) => ({ udid: crypto.randomUUID(), slug: `device-${i}`, name, family, deviceType: { id: `type-${i}`, name: type }, runtime: { id: 'runtime', name: 'iOS 27.0' }, booted, state: booted ? 'Booted' : 'Shutdown', focused: i === 0, pinned: i === 6, aliases: [], screen: { width, height, pointWidth: width, pointHeight: height, cornerRadius: family === 'iphone' ? 45 : 16 }, viewers: 0 }));
let focus = devices[0].udid, showEmpty = false, frame = null;
const subscribers = new Set(), sockets = new Set(), messages = [], mutations = [];
const snapshot = () => ({ devices: showEmpty ? [] : devices, focus: showEmpty ? null : focus });
const broadcast = () => { for (const r of subscribers) r.write(`event: devices\ndata: ${JSON.stringify(snapshot())}\n\n`); };
function artwork(d) {
  const i = devices.indexOf(d), colors = [['#b3c6b2','#405d54'],['#e0c8a6','#806d51'],['#98bcc0','#335e69'],['#8098a4','#253642'],['#d0b7a7','#765b58'],['#9cae9d','#33483e']][i % 6];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 402 874"><defs><linearGradient id="g" x2=".8" y2="1"><stop stop-color="${colors[0]}"/><stop offset="1" stop-color="${colors[1]}"/></linearGradient></defs><rect width="402" height="874" fill="url(#g)"/><circle cx="330" cy="620" r="240" fill="#ffffff0c"/><circle cx="80" cy="820" r="300" fill="#ffffff0c"/><g fill="#fff" font-family="Arial"><text x="27" y="36" font-size="14">9:41</text><text x="330" y="36" font-size="13">● ▰</text><text x="201" y="151" text-anchor="middle" font-size="17">Tuesday, September 29</text><text x="201" y="237" text-anchor="middle" font-size="94" font-weight="200">9:41</text></g><rect x="25" y="290" width="352" height="162" rx="26" fill="#ffffff2a"/><g fill="#fff" font-family="Arial"><text x="47" y="325" font-size="12" letter-spacing="2">YOUR WORKSPACE</text><text x="47" y="365" font-size="28">A fresh perspective.</text><text x="47" y="395" font-size="14">Make something worth opening.</text></g>${Array.from({length:8},(_,n)=>`<rect x="${30+(n%4)*94}" y="${490+Math.floor(n/4)*104}" width="61" height="61" rx="17" fill="${['#ebecdf','#d8a274','#f4e5bb','#88b6a0'][n%4]}"/><circle cx="${60+(n%4)*94}" cy="${520+Math.floor(n/4)*104}" r="11" fill="${colors[1]}" opacity=".55"/>`).join('')}<rect x="20" y="750" width="362" height="94" rx="32" fill="#ffffff30"/>${[0,1,2,3].map(n=>`<rect x="${34+n*91}" y="765" width="64" height="64" rx="20" fill="#f4f3e7" opacity=".8"/>`).join('')}<rect x="135" y="856" width="132" height="5" rx="3" fill="#ffffff90"/></svg>`;
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://test');
  const json = (value) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (u.pathname === '/api/session') return json({ authenticated: true, host: 'local-mac', tailnetUrl: null, cliPath: '/tools/simportal.js' });
  if (u.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); subscribers.add(res); broadcast();
    res.on('close', () => subscribers.delete(res)); return;
  }
  if (u.pathname === '/api/focus') return json({ device: devices.find((d) => d.udid === focus) });
  if (u.pathname === '/api/devices') return json(snapshot());
  const m = u.pathname.match(/^\/api\/devices\/([^/]+)(?:\/(.+))?$/);
  if (m) {
    const d = devices.find((d) => [d.udid, d.slug].includes(decodeURIComponent(m[1])));
    if (!d) { res.writeHead(404); return res.end(); }
    if (req.method !== 'GET') {
      let body = ''; for await (const c of req) body += c;
      mutations.push({ action: m[2], id: d.udid, body: JSON.parse(body || '{}') });
      if (m[2] === 'pin') d.pinned = JSON.parse(body).pinned;
      if (m[2] === 'boot') { d.booted = true; d.state = 'Booted'; }
      broadcast(); return json({ device: d });
    }
    if (m[2] === 'thumb' && u.searchParams.has('missing')) { res.writeHead(503); return res.end(); }
    if (m[2] === 'thumb') { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); return res.end(artwork(d)); }
    if (m[2] === 'apps') return json({ apps: [] });
    return json({ device: d });
  }
  const target = u.pathname === '/keys.js' ? path.join(repo, 'lib/keys.js') : path.join(repo, 'web', ['/', '/watch', '/login'].includes(u.pathname) || u.pathname.startsWith('/d/') ? 'index.html' : u.pathname.slice(1));
  if (!target.startsWith(repo + path.sep)) { res.writeHead(404); return res.end(); }
  try { const bytes = await fsp.readFile(target); res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[path.extname(target)] || 'application/json' }); res.end(bytes); }
  catch { res.writeHead(404); res.end(); }
});
server.on('upgrade', (req, socket, head) => {
  const ws = acceptWebSocket(req, socket, head); if (!ws) return;
  sockets.add(ws); ws.on('close', () => sockets.delete(ws));
  const d = devices.find((d) => req.url.includes(d.udid)) || devices[0];
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString()); messages.push(m);
    if (m.type === 'hello') {
      ws.sendJSON({ type: 'ready', device: d, width: 402, height: 874 });
      if (frame) { const header = Buffer.alloc(13); header[0] = 4; header.writeUInt16BE(402, 9); header.writeUInt16BE(874, 11); ws.sendParts([header, frame]); }
    }
    if (m.type === 'ping') ws.sendJSON({ type: 'pong', t: m.t });
  });
});
let chrome;
const checks = [];
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  chrome = await browser(root);
  const { call, evaluate } = chrome;
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('simportal.codec', 'jpeg');` });
  async function screenshot(name) {
    if (!evidence) return;
    await wait(120);
    const r = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(evidence, `${name}.png`), Buffer.from(r.data, 'base64'));
  }
  async function viewport(width, height, mobile = false) {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await wait(80);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `no page overflow at ${width}`);
  }
  await viewport(1440, 1120);
  await call('Page.navigate', { url: base });
  await until(() => evaluate('document.querySelectorAll(".standee").length === 6'), 'six fixture screens');
  await until(() => evaluate('Array.from(document.querySelectorAll(".standee img")).every(i => i.complete && i.naturalWidth)'), 'screen previews');
  for (const theme of ['light', 'dark']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await screenshot(`workbench-${theme}`);
  }
  assert.equal(await evaluate('document.querySelector(".row img") === null'), true, 'metadata cannot inject HTML');
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".standee .glass")).every(e => e.clientHeight > 70 && e.clientWidth > 50)'), true);
  assert.equal(await evaluate('Array.from(document.querySelector("main").childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim() === "null")'), false);
  checks.push('six mixed device silhouettes, physical shelf, accurate counts and escaped metadata');
  await evaluate(`document.querySelector('.standee.tv img').src += '&missing=1'`);
  await until(() => evaluate(`!document.querySelector('.standee.tv .glass').classList.contains('has-preview')`), 'failed thumbnail fallback');
  assert.match(await evaluate(`document.querySelector('.standee.tv .screen-placeholder').innerText`), /Awaiting preview/);
  await evaluate(`document.querySelector('.standee.tv img').src = document.querySelector('.standee.tv img').src.replace('&missing=1','')`);
  await until(() => evaluate(`document.querySelector('.standee.tv .glass').classList.contains('has-preview')`), 'thumbnail recovery');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.standee.tv img')).visibility`), 'visible');
  checks.push('unavailable thumbnail uses a clear placeholder and recovers without hiding a successful preview');
  await evaluate(`document.querySelector('[data-control="family-ipad"]').click()`);
  assert.equal(await evaluate('document.querySelectorAll(".drawer .row").length'), 1);
  await evaluate(`document.querySelector('[data-control="family-all"]').click(); var s=document.querySelector('.library-search'); s.focus(); s.value='iPhone'; s.dispatchEvent(new Event('input'));`);
  assert.equal(await evaluate('document.querySelectorAll(".drawer .row").length'), 2);
  broadcast(); await wait(120);
  assert.equal(await evaluate('document.activeElement === document.querySelector(".library-search")'), true, 'live inventory updates preserve typing focus');
  await evaluate(`var s=document.querySelector('.library-search'); s.value=''; s.dispatchEvent(new Event('input')); s.blur(); document.querySelector('.agent-card summary').click();`);
  broadcast(); await wait(120);
  assert.equal(await evaluate('document.querySelector(".agent-card").open'), true);
  await evaluate(`document.querySelector('.agent-card summary').click(); document.querySelector('[data-control="pin-${devices[7].udid}"]').click();`);
  await until(() => mutations.some((m) => m.action === 'pin'), 'pin request');
  assert.equal(mutations[0].id, devices[7].udid);
  checks.push('library filters, pin identity and keyboard/expanded state survive live updates');
  await evaluate(`document.querySelector('.search-trigger').click()`);
  assert.equal(await evaluate('document.querySelector(".palette input") === document.activeElement'), true);
  await screenshot('quick-switch');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate(`document.documentElement.dataset.theme='light'; document.querySelector('.theme-toggle').click()`);
  assert.equal(await evaluate('localStorage.getItem("simportal.theme")'), 'dark');
  await call('Page.reload');
  await until(() => evaluate('!!document.querySelector(".standee")'), 'theme reload');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
  checks.push('quick-switch keyboard dismissal and appearance persistence');
  await viewport(390, 844, true);
  await screenshot('workbench-mobile-dark');
  await evaluate(`document.documentElement.dataset.theme='light'`);
  await screenshot('workbench-mobile-light');
  await evaluate(`document.querySelector('.shelf-row').scrollLeft=220`);
  const scroll = await evaluate('document.querySelector(".shelf-row").scrollLeft');
  broadcast(); await wait(200);
  assert.ok(Math.abs(await evaluate('document.querySelector(".shelf-row").scrollLeft') - scroll) < 2, 'live updates preserve shelf scroll');
  await viewport(320, 740, true); await screenshot('workbench-small');
  checks.push('390/320px layouts and horizontal bench scroll retention');
  showEmpty = true; broadcast();
  await until(() => evaluate('!!document.querySelector(".shelf-empty")'), 'empty state');
  assert.match(await evaluate('document.querySelector(".shelf-empty").innerText'), /A quiet workbench/);
  await screenshot('empty-workbench'); showEmpty = false; broadcast();
  // Rasterize a same-origin synthetic screen for the real viewer JPEG decoder.
  const jpeg = await evaluate(`(async()=>{ const im = new Image(); im.src='/api/devices/${devices[0].udid}/thumb'; await im.decode(); const c=document.createElement('canvas'); c.width=402;c.height=874;c.getContext('2d').drawImage(im,0,0,402,874); return c.toDataURL('image/jpeg').split(',')[1]; })()`);
  frame = Buffer.from(jpeg, 'base64');
  await viewport(1440, 1000);
  await call('Page.navigate', { url: base + '/d/' + devices[0].slug });
  await until(() => evaluate('document.querySelector(".status-line")?.innerText.includes("Live")'), 'synthetic viewer frame');
  await screenshot('viewer-desktop');
  const screenRect = await evaluate('(()=>{const r=document.querySelector(".screen").getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()');
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: screenRect.x + screenRect.w * .5, y: screenRect.y + screenRect.h * .5, button: 'left', clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: screenRect.x + screenRect.w * .5, y: screenRect.y + screenRect.h * .5, button: 'left', clickCount: 1 });
  await until(() => messages.some((m) => m.type === 'touch'), 'viewer pointer event');
  const touch = messages.find((m) => m.type === 'touch');
  assert.ok(Math.abs(touch.x - .5) < .02 && Math.abs(touch.y - .5) < .02);
  await viewport(390, 844, true);
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await call('Page.reload');
  await until(() => evaluate('document.querySelector(".status-line")?.innerText.includes("Live")'), 'touch viewport frame');
  assert.equal(await evaluate('matchMedia("(pointer: coarse)").matches'), true);
  assert.match(await evaluate('document.querySelector(".dock").innerText'), /Keyboard/);
  assert.equal(await evaluate('document.querySelector(".dock").getBoundingClientRect().bottom <= innerHeight'), true, 'touch controls fit in viewport');
  await screenshot('viewer-mobile');
  await viewport(320, 740, true);
  assert.equal(await evaluate('document.querySelector(".dock").getBoundingClientRect().bottom <= innerHeight'), true, 'wrapped touch controls still fit');
  await screenshot('viewer-small-touch');
  await viewport(390, 844, true);
  await evaluate(`document.querySelector('.menu-btn').click()`);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".panel")).display'), 'block');
  await screenshot('viewer-mobile-tools');
  checks.push('synthetic viewer decode, normalized pointer coordinates and mobile tools panel');
  await call('Page.navigate', { url: base });
  await until(() => evaluate(`!!document.querySelector('[data-control="open-${devices[8].udid}"]')`), 'standby library');
  await evaluate(`document.querySelector('[data-control="open-${devices[8].udid}"]').click()`);
  await until(() => mutations.some((m) => m.action === 'boot'), 'explicit boot action');
  assert.equal(mutations.find((m) => m.action === 'boot').id, devices[8].udid);
  assert.equal(mutations.filter((m) => m.action === 'boot').length, 1);
  assert.deepEqual(chrome.exceptions, []);
  checks.push('explicit Boot button still targets exactly the selected fixture device');
  console.log(JSON.stringify({ ok: true, checks, mutations: mutations.map((m) => m.action), realSimulatorActions: 0, evidence: evidence || null }, null, 2));
} finally {
  await chrome?.close();
  for (const ws of sockets) ws.close();
  for (const r of subscribers) r.end();
  server.closeAllConnections(); await new Promise((r) => server.close(r));
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
