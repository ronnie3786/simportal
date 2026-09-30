// SimPortal web UI: the shelf (pick a simulator), the viewer (use it), a ⌘K switcher everywhere.
import { mountViewer } from './viewer.js';
import { mountStorage } from './storage.js';
import { mountMachines } from './machines.js';

const $app = document.getElementById('app');
export const store = { devices: [], focus: null, session: null, loaded: false, listeners: new Set() };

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
  portal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="5" y="3" width="14" height="18" rx="5"/><path d="M9 7h6M9 17h6M3 12h5m8 0h5"/></svg>',
  arrow: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 10h12m-5-5 5 5-5 5"/></svg>',
  phone: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5" y="2.5" width="10" height="15" rx="2.5"/><path d="M8 5h4m-3.5 10h3"/></svg>',
  tablet: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="2.5" width="14" height="15" rx="2"/><path d="M8 15h4"/></svg>',
  monitor: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="3.5" width="15" height="10" rx="2"/><path d="M10 14v3m-4 0h8"/></svg>',
  disk: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><path d="m3 11 2-7h10l2 7"/><rect x="3" y="10" width="14" height="6" rx="2"/><path d="M12 13h2"/></svg>',
  machines: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="3" width="10" height="7" rx="1.5"/><rect x="7.5" y="10" width="10" height="7" rx="1.5"/><path d="M5 12.5v1.5a1.5 1.5 0 0 0 1.5 1.5h1M15 7.5V6a1.5 1.5 0 0 0-1.5-1.5h-1"/></svg>',
  sun: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="10" cy="10" r="3.5"/><path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6 5 5m10 10 1.4 1.4m0-12.8L15 5M5 15l-1.4 1.4"/></svg>',
  moon: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M16.7 12.2A7 7 0 0 1 7.8 3.3a7 7 0 1 0 8.9 8.9Z"/></svg>',
  code: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m6 6-4 4 4 4m8-8 4 4-4 4m-3-10-2 12"/></svg>',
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
export const icon = (name) => h('span', { html: icons[name], class: 'glyph', 'aria-hidden': 'true' });

export async function api(method, url, body, { raw = false, signal } = {}) {
  const init = { method, headers: {}, credentials: 'same-origin', signal };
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
    let msg = `HTTP ${res.status}`, code = null;
    try {
      const body = await res.json();
      msg = body.error || msg;
      code = typeof body.code === 'string' ? body.code : null;
    } catch {}
    throw Object.assign(new Error(msg), { status: res.status, code });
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
    store.loaded = true;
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
  else if (path === '/storage') cleanup = mountStorage($app);
  else if (path === '/machines') cleanup = mountMachines($app);
  else cleanup = renderShelf();
}

// --- top bar ----------------------------------------------------------------------

export function topbar(...middle) {
  const s = store.session || {};
  const viewer = middle.length > 0;
  const themeButton = h('button', { class: 'btn quiet icon theme-toggle', onclick: () => {
    const modes = ['system', 'light', 'dark'];
    const next = modes[(modes.indexOf(document.documentElement.dataset.theme || 'system') + 1) % modes.length];
    if (next === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try { localStorage.setItem('simportal.theme', next); } catch {}
    updateTheme();
  } });
  function updateTheme() {
    const mode = document.documentElement.dataset.theme || 'system';
    themeButton.replaceChildren(icon({ system: 'monitor', light: 'sun', dark: 'moon' }[mode]));
    themeButton.title = `Appearance: ${mode}. Switch to ${{ system: 'light', light: 'dark', dark: 'system' }[mode]}.`;
    themeButton.setAttribute('aria-label', themeButton.title);
    const color = getComputedStyle(document.documentElement).getPropertyValue('--bench').trim();
    if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  }
  updateTheme();
  return h('header', { class: `topbar${viewer ? ' viewer-bar' : ''}` },
    h('a', { class: 'brand', href: '/', 'data-nav': true, 'aria-label': 'SimPortal workbench' }, h('span', { class: 'brand-mark' }, icon('portal')), h('b', {}, 'SimPortal')),
    ...middle,
    h('nav', { class: 'main-nav', 'aria-label': 'Main navigation' },
      h('a', { href: '/', 'data-nav': true, 'aria-label': 'Workbench', 'aria-current': location.pathname === '/' ? 'page' : null }, icon('monitor'), h('span', {}, 'Workbench')),
      h('a', { href: '/machines', 'data-nav': true, 'aria-label': 'Machines', 'aria-current': location.pathname === '/machines' ? 'page' : null }, icon('machines'), h('span', {}, 'Machines')),
      h('a', { href: '/storage', 'data-nav': true, 'aria-label': 'Storage', 'aria-current': location.pathname === '/storage' ? 'page' : null }, icon('disk'), h('span', {}, 'Storage')),
    ),
    h('div', { class: 'spacer' }),
    h('span', { class: 'net', title: s.tailnetUrl ? `Private tailnet · ${s.host || 'this Mac'}` : `Local connection · ${s.host || 'this Mac'}` }, h('span', { class: 'net-dot' }), h('span', { class: 'label' }, s.tailnetUrl ? 'Private tailnet' : 'Local workspace')),
    h('button', { class: 'btn search-trigger', onclick: () => openPalette(), 'aria-label': 'Find a simulator' }, icon('search'), h('span', { class: 'label' }, 'Quick switch'), h('span', { class: 'kbd' }, `${mod}K`)),
    themeButton,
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
  const page = h('main', { class: 'page workbench-page' });
  const search = h('input', { class: 'field library-search', type: 'search', placeholder: 'Name, device or OS…', 'aria-label': 'Filter devices by name, model or runtime', oninput: () => { query = search.value; draw(); } });
  root.append(topbar(), page);
  $app.replaceChildren(root);

  function thumbSrc(d) {
    return `/api/devices/${d.udid}/thumb?t=${Math.floor(Date.now() / 5000)}`;
  }

  function standee(d) {
    const [width, height] = ({ ipad: [768, 1024], tv: [1920, 1080], watch: [198, 242], vision: [1920, 1080] })[d.family] || [402, 874];
    const scr = d.screen?.width > 0 && d.screen?.height > 0 ? d.screen : { width, height };
    const glass = h('span', { class: 'glass', style: `--screen-ratio:${scr.width / scr.height}` }, h('span', { class: 'screen-placeholder', 'aria-hidden': 'true' }, icon('portal'), h('small', {}, 'Awaiting preview')), h('img', { src: thumbSrc(d), alt: '', loading: 'lazy', 'data-thumb': d.udid, onload: (e) => { e.target.style.visibility = ''; e.target.parentElement.classList.add('has-preview'); }, onerror: (e) => { e.target.style.visibility = 'hidden'; e.target.parentElement.classList.remove('has-preview'); } }));
    return h(
      'a',
      { class: `standee ${d.family}${d.focused ? ' is-focused' : ''}`, href: devUrl(d), 'data-nav': true, 'data-control': `preview-${d.udid}`, title: `Open ${d.name}` },
      h('span', { class: 'stand' }, h('span', { class: 'unit' }, glass, d.focused ? h('span', { class: 'tape focus-flag', title: 'Agents and the watch page use this simulator' }, 'Agent focus') : null)),
      h(
        'span',
        { class: 'standee-label' },
        h('span', { class: 'device-caption' }, h('span', { class: 'led on' }), h('span', { class: 'name' }, d.name)),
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
      { class: 'row', role: 'listitem' },
      h('span', { class: `device-type-icon ${d.state === 'Booting' ? 'is-booting' : ''}`, title: d.state }, icon(d.family === 'iphone' ? 'phone' : d.family === 'ipad' ? 'tablet' : 'monitor')),
      h('span', { class: 'row-identity' }, h('span', { class: 'name', title: d.name }, d.name, ...(d.aliases || []).map((a) => h('span', { class: 'alias' }, '@' + a))), h('span', { class: 'mobile-meta' }, deviceMeta(d))),
      h('span', { class: 'type' }, d.deviceType.name),
      h('span', { class: 'os' }, d.runtime.name),
      h(
        'span',
        { class: 'actions' },
        h('button', { class: 'btn quiet icon small', 'data-control': `pin-${d.udid}`, 'aria-pressed': String(!!d.pinned), title: d.pinned ? 'Unpin' : 'Pin to the top', 'aria-label': d.pinned ? 'Unpin' : 'Pin', onclick: () => api('PUT', `/api/devices/${d.udid}/pin`, { pinned: !d.pinned }).catch((e) => toast(e.message, { error: true })) }, icon(d.pinned ? 'pinned' : 'pin')),
        h('button', { class: 'btn small row-open', 'data-control': `open-${d.udid}`, 'aria-label': `${d.booted ? 'Open' : 'Boot and open'} ${d.name}`, onclick: open }, d.state === 'Booting' ? 'Opening…' : d.booted ? 'Open' : 'Boot', icon('arrow')),
      ),
    );
  }

  function draw() {
    const inputFocused = document.activeElement === search;
    const selection = inputFocused ? [search.selectionStart, search.selectionEnd] : null;
    const control = document.activeElement?.dataset?.control;
    const scroll = page.querySelector('.shelf-row')?.scrollLeft || 0;
    const agentOpen = page.querySelector('.agent-card')?.open || false;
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
      h('section', { class: 'workspace-hero' },
        h('div', {}, h('p', { class: 'eyebrow' }, 'A home for your simulators'), h('h1', {}, 'Your device workbench', h('span', { class: 'hero-period', 'aria-hidden': 'true' }, '.')), h('p', { class: 'hero-description' }, 'Live screens. Familiar tools. A little more room to build.')),
        h('div', { class: 'workspace-summary' }, h('div', { class: 'workspace-counts' }, h('span', {}, h('i', { class: `led${all.some((d) => d.booted) ? ' on' : ''}` }), h('b', {}, store.loaded ? all.filter((d) => d.booted).length : '—'), ' running'), h('span', {}, h('b', {}, store.loaded ? all.length : '—'), ' devices')), h('a', { class: 'btn primary', href: '/watch', 'data-nav': true }, 'Follow focus', icon('arrow'))),
      ),
      h('section', { class: 'bench-room', 'aria-label': 'Running simulators' },
        h('div', { class: 'bench-heading' }, h('div', {}, h('span', { class: 'eyebrow' }, '01 / Live workspace'), h('h2', {}, 'On the bench', h('span', { class: 'count' }, booted.length))), h('span', { class: 'bench-hint' }, 'Pick a screen. Make it yours.', icon('arrow'))),
        h('div', { class: 'shelf' }, booted.length
          ? h('div', { class: 'shelf-row' }, booted.map(standee))
          : h('div', { class: 'shelf-empty' }, h('span', { class: 'empty-device', 'aria-hidden': 'true' }, icon('phone')), h('div', {}, h('h3', {}, !store.loaded ? 'Setting up the workbench…' : query ? 'No matching screens' : 'A quiet workbench'), h('p', {}, !store.loaded ? 'Looking for your simulators.' : query ? 'Try a different name, device or OS.' : all.length ? 'Boot a device from the library below to bring it here.' : 'Create a simulator in Xcode or with the CLI to get started.')))),
        h('div', { class: 'bench-footer' }, h('span', {}, h('span', { class: 'focus-indicator' }), focused ? `Agent focus · ${focused.name}` : 'No device in focus'), h('span', {}, 'Screen previews refresh automatically')),
      ),
      h(
        'div',
        { class: 'section-head library-heading' },
        h('div', {}, h('p', { class: 'eyebrow' }, '02 / Ready when you are'), h('h2', {}, 'Device library', h('span', { class: 'count' }, String(rest.length)))),
        h('label', { class: 'search-field' }, icon('search'), search),
        h('div', { class: 'spacer' }),
        h(
          'div',
          { class: 'filters', role: 'group', 'aria-label': 'Filter by device' },
          [['all', 'All'], ...FAMILIES].map(([k, label]) => h('button', { class: 'chip', 'data-control': `family-${k}`, 'aria-pressed': String(family === k), onclick: () => ((family = k), sessionStorageSet('simportal.family', k), draw()) }, label)),
        ),
      ),
      h('div', { class: 'drawer', role: 'list', 'aria-label': 'Device library' }, rest.map(row), rest.length ? null : h('div', { class: 'library-empty' }, icon('search'), h('h3', {}, query ? 'Nothing matches this filter' : 'All clear'), h('p', {}, query ? 'Try fewer words or a different device family.' : 'There are no standby devices in this group.'))),
      agentCard(focused, agentOpen),
      h('footer', { class: 'page-footer' }, h('span', {}, icon('portal'), 'SimPortal'), h('span', {}, 'Your simulators. Your machine.')),
    );
    const shelfRow = page.querySelector('.shelf-row');
    if (shelfRow) shelfRow.scrollLeft = scroll;
    if (inputFocused) { search.focus({ preventScroll: true }); search.setSelectionRange(...selection); }
    else if (control) [...page.querySelectorAll('[data-control]')].find((el) => el.dataset.control === control)?.focus({ preventScroll: true });
  }

  function refreshThumbs() {
    if (document.hidden) return;
    for (const img of page.querySelectorAll('img[data-thumb]')) {
      const next = new Image();
      next.onload = () => { img.src = next.src; img.style.visibility = ''; img.parentElement?.classList.add('has-preview'); };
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

function agentCard(focused, open = false) {
  const target = focused ? focused.slug : '<name>';
  return h(
    'details',
    { class: 'agent-card', open },
    h('summary', { 'data-control': 'agent-details' }, h('span', { class: 'agent-symbol' }, icon('code')), h('span', {}, h('b', {}, 'Good company for your coding agent'), h('small', {}, 'Connect through the CLI, HTTP API or MCP.')), h('span', { class: 'agent-chevron' }, icon('arrow'))),
    h('div', { class: 'agent-card-body' }, h('p', {}, focused ? `Agents act on the focused simulator, ${focused.name}, unless told otherwise. Opening a simulator here focuses it.` : 'Open a simulator to focus it. Agents act on the focused simulator unless told otherwise.'),
    copyLine(`simportal use ${target}`),
    copyLine(`claude mcp add simportal -- node ${store.session?.cliPath || 'bin/simportal.js'} mcp`),
    h('p', {}, 'Watch whatever the agent picks: ', h('a', { href: '/watch', 'data-nav': true }, 'follow the focused simulator'), '.')),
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
