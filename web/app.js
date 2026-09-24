// SimPortal web UI: the shelf (pick a simulator), the viewer (use it), a ⌘K switcher everywhere.
import { mountViewer } from './viewer.js';

const $app = document.getElementById('app');
export const store = { devices: [], focus: null, session: null, listeners: new Set() };

// --- utilities ------------------------------------------------------------------

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

export const icons = {
  home: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 9.5 10 4l7 5.5V16a1 1 0 0 1-1 1h-3.5v-4.5h-5V17H4a1 1 0 0 1-1-1V9.5Z"/></svg>',
  lock: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="4.5" y="9" width="11" height="8" rx="1.5"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9"/></svg>',
  camera: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7a1.5 1.5 0 0 1 1.5-1.5h2L8 3.5h4l1.5 2h2A1.5 1.5 0 0 1 17 7v8a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15V7Z"/><circle cx="10" cy="11" r="3"/></svg>',
  keyboard: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="5" width="15" height="10" rx="1.5"/><path d="M5.5 8h1M9.5 8h1M13.5 8h1M5.5 11h1M13.5 11h1M8 12.5h4"/></svg>',
  panel: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="14" height="12" rx="1.5"/><path d="M12.5 4v12"/></svg>',
  back: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 4.5 6.5 10l5.5 5.5"/></svg>',
  search: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="9" cy="9" r="5"/><path d="m13 13 4 4"/></svg>',
  copy: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="7" y="7" width="9" height="9" rx="1.5"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7"/></svg>',
  pin: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M7.5 3.5h5l-.7 4.5 2.7 2.5v1h-9v-1L8.2 8l-.7-4.5ZM10 11.5V17"/></svg>',
  pinned: '<svg viewBox="0 0 20 20" fill="currentColor" stroke="currentColor" stroke-width="1.6"><path d="M7.5 3.5h5l-.7 4.5 2.7 2.5v1h-9v-1L8.2 8l-.7-4.5Z"/><path d="M10 11.5V17" fill="none"/></svg>',
  power: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M10 3v6.5M6 5.8a6 6 0 1 0 8 0"/></svg>',
};
export const icon = (name) => h('span', { html: icons[name], style: 'display:contents' });

export async function api(method, url, body, { raw = false } = {}) {
  const init = { method, headers: {}, credentials: 'same-origin' };
  if (body instanceof Blob || body instanceof ArrayBuffer) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, init);
  if (res.status === 401) {
    navigate('/login?next=' + encodeURIComponent(location.pathname), { replace: true });
    throw new Error('Sign in first.');
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = (await res.json()).error || msg;
    } catch {}
    throw new Error(msg);
  }
  return raw ? res : res.json();
}

export function toast(message, { error = false, action, timeout = 3600 } = {}) {
  const el = h('div', { class: `toast${error ? ' error' : ''}`, role: error ? 'alert' : 'status' }, h('span', {}, message));
  if (action) el.append(h('button', { class: 'btn small', onclick: () => (action.run(), el.remove()) }, action.label));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), timeout);
  return el;
}

export async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    prompt('Copy this:', text);
  }
}

export const devUrl = (d) => `/d/${encodeURIComponent(d.slug)}`;
export const deviceMeta = (d) => `${d.deviceType.name}, ${d.runtime.name}`;
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac OS/.test(navigator.userAgent);
export const mod = isMac ? '⌘' : 'Ctrl';

// --- live device list (server-sent events) -------------------------------------------

let events = null;
function connectEvents() {
  if (events) return;
  events = new EventSource('/api/events');
  events.addEventListener('devices', (e) => {
    const data = JSON.parse(e.data);
    store.devices = data.devices;
    store.focus = data.focus;
    for (const fn of store.listeners) fn('devices');
  });
  events.addEventListener('focus', (e) => {
    const data = JSON.parse(e.data);
    const prev = store.focus;
    store.focus = data.udid;
    store.devices = store.devices.map((d) => ({ ...d, focused: d.udid === data.udid }));
    for (const fn of store.listeners) fn('focus', { ...data, prev });
  });
  events.onerror = () => {
    // EventSource retries on its own; a 401 means the cookie expired.
    fetch('/api/session').then((r) => r.json()).then((s) => {
      if (!s.authenticated) {
        events.close();
        events = null;
        navigate('/login', { replace: true });
      }
    }).catch(() => {});
  };
}

export function subscribe(fn) {
  store.listeners.add(fn);
  return () => store.listeners.delete(fn);
}

// --- router ------------------------------------------------------------------------

let cleanup = null;
export function navigate(url, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  route();
}
window.addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-nav]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(a.getAttribute('href'));
});

async function route() {
  cleanup?.();
  cleanup = null;
  closePalette();
  const path = location.pathname;
  if (path === '/login') return renderLogin();
  if (!store.session) {
    store.session = await fetch('/api/session').then((r) => r.json());
  }
  if (!store.session.authenticated) return navigate('/login?next=' + encodeURIComponent(path + location.search), { replace: true });
  connectEvents();
  const m = path.match(/^\/d\/(.+)$/);
  if (m) cleanup = mountViewer($app, { ref: decodeURIComponent(m[1]) });
  else if (path === '/watch') cleanup = mountViewer($app, { follow: true });
  else cleanup = renderShelf();
}

// --- top bar ----------------------------------------------------------------------

export function topbar(...middle) {
  const s = store.session || {};
  return h(
    'header',
    { class: 'topbar' },
    h('a', { class: 'brand', href: '/', 'data-nav': true }, h('b', {}, 'SimPortal'), h('span', {}, s.host ? `on ${s.host}` : '')),
    ...middle,
    h('div', { class: 'spacer' }),
    h(
      'button',
      { class: 'btn search-trigger', onclick: () => openPalette(), 'aria-label': 'Find a simulator' },
      h('span', { style: 'display:flex;gap:8px;align-items:center' }, icon('search'), h('span', { class: 'label' }, 'Find a simulator')),
      h('span', { class: 'kbd' }, `${mod}K`),
    ),
    h('span', { class: 'net', title: s.tailnetUrl ? `Reachable on your tailnet at ${s.tailnetUrl}` : 'Only reachable on this Mac' }, h('span', { class: `led ${s.tailnetUrl ? 'on' : ''}` }), h('span', { class: 'label' }, s.tailnetUrl ? 'Tailnet' : 'Local only')),
  );
}

// --- shelf page -------------------------------------------------------------------

const FAMILIES = [
  ['iphone', 'iPhone'],
  ['ipad', 'iPad'],
  ['other', 'Watch, TV, Vision'],
];

function renderShelf() {
  let query = '';
  let family = sessionStorageGet('simportal.family') || 'all';
  let thumbTimer = null;
  const root = h('div');
  const page = h('main', { class: 'page' });
  root.append(topbar(), page);
  $app.replaceChildren(root);

  function thumbSrc(d) {
    return `/api/devices/${d.udid}/thumb?t=${Math.floor(Date.now() / 5000)}`;
  }

  function standee(d) {
    const scr = d.screen || { width: 1206, height: 2622 };
    const standH = window.innerWidth <= 860 ? 180 : 232;
    let hgt = standH - 12;
    let w = (hgt * scr.width) / scr.height;
    if (w > 190) {
      w = 190;
      hgt = (w * scr.height) / scr.width;
    }
    const glass = h('span', { class: 'glass', style: `width:${Math.round(w)}px;height:${Math.round(hgt)}px` }, h('img', { src: thumbSrc(d), alt: '', loading: 'lazy', 'data-thumb': d.udid, onerror: (e) => (e.target.style.visibility = 'hidden') }));
    return h(
      'a',
      { class: `standee ${d.family}`, href: devUrl(d), 'data-nav': true, title: `Open ${d.name}` },
      h('span', { class: 'stand' }, h('span', { class: 'unit' }, glass, d.focused ? h('span', { class: 'tape focus-flag', title: 'Agents and the watch page use this simulator' }, 'focus') : null)),
      h(
        'span',
        { class: 'standee-label' },
        h('span', { class: 'tape' }, h('span', { class: 'led on' }), h('span', { class: 'name' }, d.name)),
        h('span', { class: 'meta' }, deviceMeta(d)),
        d.viewers ? h('span', { class: 'watchers' }, `${d.viewers} watching`) : null,
      ),
    );
  }

  function row(d) {
    const open = async () => {
      if (!d.booted) {
        toast(`Booting ${d.name}…`);
        api('POST', `/api/devices/${d.udid}/boot`, { wait: false }).catch((e) => toast(e.message, { error: true }));
      }
      navigate(devUrl(d));
    };
    return h(
      'div',
      { class: 'row' },
      h('span', { class: `led ${d.booted ? 'on' : d.state === 'Booting' ? 'busy' : ''}`, title: d.state }),
      h('span', { class: 'name', title: d.name }, d.name, ...(d.aliases || []).map((a) => h('span', { class: 'alias' }, '@' + a))),
      h('span', { class: 'type' }, d.deviceType.name),
      h('span', { class: 'os' }, d.runtime.name),
      h(
        'span',
        { class: 'actions' },
        h('button', { class: 'btn quiet icon small', title: d.pinned ? 'Unpin' : 'Pin to the top', 'aria-label': d.pinned ? 'Unpin' : 'Pin', onclick: () => api('PUT', `/api/devices/${d.udid}/pin`, { pinned: !d.pinned }).catch((e) => toast(e.message, { error: true })) }, icon(d.pinned ? 'pinned' : 'pin')),
        h('button', { class: 'btn small', onclick: open }, d.booted ? 'Open' : 'Boot and open'),
      ),
    );
  }

  function draw() {
    const all = store.devices;
    const matches = query ? filter(all, query) : all;
    const booted = matches.filter((d) => d.booted);
    const familyOrder = { iphone: 0, ipad: 1 };
    const rest = matches
      .filter((d) => !d.booted)
      .filter((d) => family === 'all' || (family === 'other' ? !['iphone', 'ipad'].includes(d.family) : d.family === family))
      .sort((a, b) => (b.pinned - a.pinned) || ((familyOrder[a.family] ?? 2) - (familyOrder[b.family] ?? 2)));
    const focused = all.find((d) => d.focused);
    page.replaceChildren(
      h('div', { class: 'section-head' }, h('h2', {}, 'Running'), h('span', { class: 'count' }, booted.length ? `${booted.length} booted` : ''), h('div', { class: 'spacer' }), query ? h('button', { class: 'btn small quiet', onclick: () => ((query = ''), draw()) }, `Clear "${query}"`) : null),
      h(
        'div',
        { class: 'shelf' },
        booted.length
          ? h('div', { class: 'shelf-row' }, booted.map(standee))
          : h('div', { class: 'shelf-empty' }, all.length ? (query ? 'Nothing running matches.' : 'Nothing is running. Boot a simulator from the list below.') : 'Loading simulators…'),
      ),
      h(
        'div',
        { class: 'section-head' },
        h('h2', {}, 'Switched off'),
        h('span', { class: 'count' }, String(rest.length)),
        h('div', { class: 'spacer' }),
        h(
          'div',
          { class: 'filters', role: 'group', 'aria-label': 'Filter by device' },
          [['all', 'All'], ...FAMILIES].map(([k, label]) => h('button', { class: 'chip', 'aria-pressed': String(family === k), onclick: () => ((family = k), sessionStorageSet('simportal.family', k), draw()) }, label)),
        ),
      ),
      h('div', { class: 'drawer' }, rest.map(row), rest.length ? null : h('p', { class: 'shelf-empty', style: 'height:auto' }, 'None.')),
      agentCard(focused),
    );
  }

  function refreshThumbs() {
    if (document.hidden) return;
    for (const img of page.querySelectorAll('img[data-thumb]')) {
      const next = new Image();
      next.onload = () => (img.src = next.src, (img.style.visibility = ''));
      next.src = `/api/devices/${img.dataset.thumb}/thumb?t=${Date.now()}`;
    }
  }

  draw();
  const unsub = subscribe((kind) => (kind === 'devices' || kind === 'focus') && draw());
  thumbTimer = setInterval(refreshThumbs, 5000);
  const onKey = (e) => {
    if (e.key === '/' && document.activeElement === document.body) {
      e.preventDefault();
      openPalette();
    }
  };
  document.addEventListener('keydown', onKey);
  return () => {
    unsub();
    clearInterval(thumbTimer);
    document.removeEventListener('keydown', onKey);
  };
}

function agentCard(focused) {
  const target = focused ? focused.slug : '<name>';
  return h(
    'section',
    { class: 'agent-card' },
    h('h3', {}, 'Working with a coding agent'),
    h('p', {}, focused ? `Agents act on the focused simulator, ${focused.name}, unless told otherwise. Opening a simulator here focuses it.` : 'Open a simulator to focus it. Agents act on the focused simulator unless told otherwise.'),
    copyLine(`simportal use ${target}`),
    copyLine(`claude mcp add simportal -- node ${store.session?.cliPath || 'bin/simportal.js'} mcp`),
    h('p', {}, 'Watch whatever the agent picks: ', h('a', { href: '/watch', 'data-nav': true }, 'follow the focused simulator'), '.'),
  );
}

export function copyLine(text) {
  return h('div', { class: 'copyline' }, h('span', {}, text), h('button', { class: 'btn quiet icon small', 'aria-label': 'Copy', title: 'Copy', onclick: () => copyText(text) }, icon('copy')));
}

// --- ⌘K switcher -----------------------------------------------------------------

export function filter(list, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((d) => {
    const hay = [d.name, d.deviceType.name, d.runtime.name, d.family, d.state, d.slug, d.udid, ...(d.aliases || [])].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

let paletteClose = null;
export function closePalette() {
  paletteClose?.();
}

export function openPalette({ onPick } = {}) {
  closePalette();
  const root = document.getElementById('palette-root');
  const input = h('input', { type: 'search', placeholder: 'Type a name, device, OS, alias or UDID', 'aria-label': 'Find a simulator', autocomplete: 'off', spellcheck: 'false' });
  const list = h('ul', { role: 'listbox' });
  let items = [];
  let index = 0;
  const pick = (d) => {
    closePalette();
    if (onPick) return onPick(d);
    if (!d.booted) api('POST', `/api/devices/${d.udid}/boot`, { wait: false }).catch((e) => toast(e.message, { error: true }));
    navigate(devUrl(d));
  };
  const draw = () => {
    const order = (d) => (d.focused ? 0 : d.booted ? 1 : d.pinned ? 2 : d.family === 'iphone' ? 3 : d.family === 'ipad' ? 4 : 5);
    items = filter(store.devices, input.value).sort((a, b) => order(a) - order(b)).slice(0, 60);
    index = Math.min(index, Math.max(0, items.length - 1));
    list.replaceChildren(
      ...items.map((d, i) =>
        h(
          'li',
          { role: 'option', 'aria-selected': String(i === index), onclick: () => pick(d), onmousemove: () => { if (index !== i) { index = i; draw(); } } },
          h('span', { class: `led ${d.booted ? 'on' : ''}` }),
          h('span', { class: 't' }, h('b', {}, d.name), h('small', {}, deviceMeta(d), ...(d.aliases || []).map((a) => h('span', { class: 'alias' }, '@' + a)))),
          h('span', { class: 'hint' }, d.focused ? 'focused' : d.booted ? 'running' : 'boots on open'),
        ),
      ),
    );
    if (!items.length) list.append(h('li', {}, h('span'), h('span', { class: 't' }, h('b', {}, 'No match'), h('small', {}, 'Try fewer words.'))));
    list.children[index]?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => ((index = 0), draw()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') (index = Math.min(items.length - 1, index + 1)), draw(), e.preventDefault();
    else if (e.key === 'ArrowUp') (index = Math.max(0, index - 1)), draw(), e.preventDefault();
    else if (e.key === 'Enter' && items[index]) pick(items[index]);
    else if (e.key === 'Escape') closePalette();
  });
  const veil = h(
    'div',
    { class: 'palette-veil', onclick: (e) => e.target === veil && closePalette() },
    h('div', { class: 'palette', role: 'dialog', 'aria-label': 'Switch simulator' }, input, list, h('div', { class: 'foot' }, h('span', {}, '↑↓ to move'), h('span', {}, 'Enter to open'), h('span', {}, 'Esc to close'))),
  );
  root.replaceChildren(veil);
  const prevFocus = document.activeElement;
  draw();
  input.focus();
  paletteClose = () => {
    root.replaceChildren();
    paletteClose = null;
    prevFocus?.focus?.({ preventScroll: true });
  };
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && location.pathname !== '/login') {
    e.preventDefault();
    e.stopPropagation();
    paletteClose ? closePalette() : openPalette();
  }
}, true);

// --- login ------------------------------------------------------------------------

async function renderLogin() {
  const s = await fetch('/api/session').then((r) => r.json());
  store.session = s;
  const next = new URLSearchParams(location.search).get('next') || '/';
  if (s.authenticated) return navigate(next, { replace: true });
  const input = h('input', { class: 'field', type: 'password', autocomplete: 'current-password', placeholder: 'Access token', 'aria-label': 'Access token', required: true });
  const error = h('p', { class: 'error', role: 'alert' });
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        try {
          await api('POST', '/api/login', { token: input.value });
          store.session = null;
          navigate(next, { replace: true });
        } catch (err) {
          error.textContent = err.message;
        }
      },
    },
    h('h1', {}, 'Sign in to SimPortal'),
    h('p', {}, `Simulators on ${s.host || 'this Mac'}. Paste the access token. On the Mac, run `, h('code', {}, 'simportal token'), ' to see it.'),
    h('p', {}, 'On your tailnet, devices signed in as the Mac’s owner skip this step.'),
    input,
    h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'),
    error,
  );
  $app.replaceChildren(h('main', { class: 'login' }, form));
  input.focus();
}

function sessionStorageGet(k) {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
}
function sessionStorageSet(k, v) {
  try {
    sessionStorage.setItem(k, v);
  } catch {}
}

route();
