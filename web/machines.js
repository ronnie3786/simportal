import { api, h, icon, topbar, toast } from './app.js';
import { bytes } from './storage.js';

// Every SimPortal Mac on the tailnet and its simulators. Stale ones are suggestions: nothing is
// deleted until a person confirms it, one saved request at a time, so a lost response is
// resolved by resending the same request instead of risking a second action.
const PENDING_KEY = 'simportal.simulatorCleanup.v1';
const TERMINAL = ['succeeded', 'failed', 'interrupted', 'outcome_unknown', 'cancelled'];
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function ago(stamp, now = Date.now()) {
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return 'unknown';
  const days = Math.floor((now - at) / 86_400_000);
  if (days < 1) return 'today';
  if (days < 14) return relative.format(-days, 'day');
  if (days < 60) return relative.format(-Math.floor(days / 7), 'week');
  if (days < 730) return relative.format(-Math.floor(days / 30), 'month');
  return relative.format(-Math.floor(days / 365), 'year');
}

export function usage(row) {
  if (row.state === 'Booted') return 'Running now';
  if (!row.available) return `Can’t boot · ${row.availabilityError || 'runtime missing'}`;
  if (row.lastUsedAt || row.lastActivityAt !== row.createdAt) return `Last used ${ago(row.lastActivityAt)}`;
  return row.createdAt ? `Never used · created ${ago(row.createdAt)}` : 'Never used';
}

function deviceIcon(row) {
  return icon(row.family === 'iphone' ? 'phone' : row.family === 'ipad' ? 'tablet' : 'monitor');
}

export function mountMachines(app) {
  let active = true, fleet = null, pending = {};
  const machines = new Map(); // id -> { info, data, error, loading }
  const busy = new Set();
  const page = h('main', { class: 'page machines-page' });
  const notice = h('p', { class: 'storage-note', role: 'status', 'aria-live': 'polite' });
  const openGroups = new Set();
  app.replaceChildren(h('div', {}, topbar(), page));

  function loadPending() {
    try { pending = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}'); } catch { pending = {}; }
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) pending = {};
  }
  function persist() { localStorage.setItem(PENDING_KEY, JSON.stringify(pending)); }

  const route = (id, rest) => `/api/fleet/${encodeURIComponent(id)}${rest}`;

  async function loadMachine(id) {
    const entry = machines.get(id);
    if (!entry) return;
    entry.loading = true; draw();
    try {
      entry.data = await api('GET', route(id, '/simulators'), undefined, { signal: AbortSignal.timeout(20000) });
      entry.error = null;
      if (id === 'self' && entry.data.machine) entry.info = { ...entry.info, name: entry.data.machine.name, host: entry.data.machine.id };
    } catch (e) {
      entry.error = e.message;
    } finally {
      entry.loading = false;
      if (active) draw();
    }
  }

  async function refresh({ force = false } = {}) {
    notice.textContent = '';
    // This Mac first: it needs no discovery, so the page is useful right away. Its routes and
    // saved requests always use `self`, whatever its tailnet name turns out to be.
    if (!machines.size) machines.set('self', { info: { id: 'self', host: null, name: 'This Mac', self: true, online: true }, data: null, error: null, loading: true });
    const self = loadMachine('self');
    try {
      fleet = await api('GET', `/api/fleet${force ? '?refresh=1' : ''}`, undefined, { signal: AbortSignal.timeout(30000) });
      const selfEntry = machines.get('self');
      selfEntry.info = { ...selfEntry.info, name: fleet.self.name, host: fleet.self.id };
      for (const info of fleet.machines) {
        const entry = machines.get(info.id) || { data: null, error: null, loading: false };
        entry.info = { ...info, host: info.id, self: false };
        machines.set(info.id, entry);
      }
      for (const id of [...machines.keys()]) if (id !== 'self' && !fleet.machines.some((m) => m.id === id)) machines.delete(id);
      draw();
      await Promise.all([self, ...fleet.machines.filter((m) => m.online).map((m) => loadMachine(m.id))]);
    } catch (e) {
      notice.textContent = `${e.message} Showing this Mac only.`;
      await self;
    }
  }

  function key(machineId, udid) { return `${machineId}/${udid}`; }

  // `quiet` leaves success messages to a caller that reports a whole batch at once.
  async function observe(k, { quiet = false } = {}) {
    const item = pending[k];
    if (!item?.operationId || busy.has(`watch:${k}`)) return 'busy';
    busy.add(`watch:${k}`);
    const deadline = Date.now() + 60000;
    try {
      while (active && Date.now() < deadline) {
        const { operation } = await api('GET', route(item.machine, `/operations/${encodeURIComponent(item.operationId)}`), undefined, { signal: AbortSignal.timeout(15000) });
        if (TERMINAL.includes(operation.status)) {
          delete pending[k]; persist();
          const ok = operation.status === 'succeeded';
          if (!ok) toast(`“${item.name}” was not deleted: ${operation.error?.message || operation.status}.`, { error: true, timeout: 9000 });
          else if (!quiet) toast(`Deleted “${item.name}” on ${item.machineName}${item.bytes ? `, about ${bytes(item.bytes)}` : ''}.`, { timeout: 6000 });
          return ok ? 'deleted' : 'failed';
        }
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      if (active) notice.textContent = `Deleting “${item.name}” is still in progress. Leaving this page does not cancel it.`;
      return 'pending';
    } catch (e) {
      if (active) notice.textContent = `${e.message} The saved request for “${item.name}” is kept; check it again below.`;
      return 'unknown';
    } finally {
      busy.delete(`watch:${k}`);
      if (active) draw();
    }
  }

  async function submit(k, { quiet = false } = {}) {
    const item = pending[k];
    if (!item || busy.has(k)) return 'busy';
    if (item.operationId) return observe(k, { quiet });
    busy.add(k); draw();
    try {
      const receipt = await api('POST', route(item.machine, `/simulators/${encodeURIComponent(item.udid)}/delete`), item.body, { signal: AbortSignal.timeout(20000) });
      item.operationId = receipt.operationId; persist();
    } catch (e) {
      if (e.status >= 400 && e.status < 500) {
        delete pending[k]; persist();
        toast(`“${item.name}” was not deleted: ${e.message}`, { error: true, timeout: 8000 });
        return 'refused';
      }
      if (active) notice.textContent = `${e.message} Nothing is assumed. Resolve the saved request for “${item.name}” below; it reuses the same request.`;
      return 'unknown';
    } finally {
      busy.delete(k);
      if (active) draw();
    }
    return observe(k, { quiet });
  }

  function save(machine, row) {
    pending[key(machine.id, row.udid)] = { machine: machine.id, machineName: machine.name, udid: row.udid, name: row.name, bytes: row.dataBytes, body: { requestId: crypto.randomUUID(), expectedLastUsedAt: row.lastUsedAt ?? null, confirm: true } };
  }

  async function deleteOne(machine, row) {
    const k = key(machine.id, row.udid);
    if (pending[k]) return submit(k);
    const message = `Permanently delete “${row.name}” on ${machine.name}?\n\n${row.deviceType.name || 'Simulator'}, ${row.runtime.name}\n${usage(row)}\nSize: ${bytes(row.dataBytes)}\nUDID: ${row.udid}\n\nThis deletes the simulator and all of its app data. Saved builds and SimPortal history stay. This cannot be undone.`;
    if (!window.confirm(message)) return;
    save(machine, row);
    try { persist(); }
    catch { delete pending[k]; toast('This browser cannot keep a retry receipt, so nothing was deleted.', { error: true }); return; }
    await submit(k);
    await loadMachine(machine.id);
  }

  async function deleteStale(machine, rows) {
    const total = rows.reduce((n, r) => n + (r.dataBytes || 0), 0);
    const names = rows.slice(0, 10).map((r) => `• ${r.name} (${r.runtime.name}, ${bytes(r.dataBytes)})`).join('\n');
    const more = rows.length > 10 ? `\n…and ${rows.length - 10} more` : '';
    if (!window.confirm(`Permanently delete ${rows.length} stale simulator${rows.length === 1 ? '' : 's'} on ${machine.name}, about ${bytes(total)}?\n\n${names}${more}\n\nEach one is shut down and has not been used for ${fleetDays()} days or more. Their app data is deleted too. This cannot be undone.`)) return;
    for (const row of rows) save(machine, row);
    try { persist(); }
    catch { for (const row of rows) delete pending[key(machine.id, row.udid)]; toast('This browser cannot keep retry receipts, so nothing was deleted.', { error: true }); return; }
    let done = 0, freed = 0;
    for (const [index, row] of rows.entries()) {
      if (!active) return;
      notice.textContent = `Deleting ${index + 1} of ${rows.length} on ${machine.name}: ${row.name}…`;
      if (await submit(key(machine.id, row.udid), { quiet: true }) === 'deleted') { done++; freed += row.dataBytes || 0; }
    }
    const summary = `Deleted ${done} of ${rows.length} stale simulator${rows.length === 1 ? '' : 's'} on ${machine.name}, about ${bytes(freed)}.`;
    notice.textContent = done === rows.length ? '' : `${summary} The rest were not deleted; each has its own message.`;
    if (done) toast(summary, { timeout: 8000 });
    await loadMachine(machine.id);
  }

  const fleetDays = () => [...machines.values()].find((m) => m.data)?.data.staleDays ?? 7;

  function simRow(machine, row) {
    const k = key(machine.id, row.udid);
    const saved = pending[k];
    const working = busy.has(k) || busy.has(`watch:${k}`) || (row.deletion && !TERMINAL.includes(row.deletion.status));
    const owner = row.owner ? `Preview${row.owner.scope ? ` · ${row.owner.scope.projectId} / ${row.owner.scope.featureId}` : ''}${row.owner.scope?.checkpointLabel ? ` · ${row.owner.scope.checkpointLabel}` : ''}` : null;
    const reason = row.blockers.join(' ');
    return h('div', { class: `sim-row${row.stale ? ' is-stale' : ''}`, role: 'listitem', 'data-udid': row.udid },
      h('span', { class: `device-type-icon${row.state === 'Booted' ? ' is-live' : ''}`, title: row.state }, deviceIcon(row)),
      h('span', { class: 'sim-identity' },
        h('span', { class: 'name', title: row.name }, row.name),
        h('span', { class: 'sim-meta' }, `${row.deviceType.name || 'Simulator'} · ${row.runtime.name}`),
        h('span', { class: 'sim-tags' },
          row.state === 'Booted' ? h('span', { class: 'sim-tag live' }, h('span', { class: 'led on' }), 'Booted') : null,
          owner ? h('span', { class: 'sim-tag', title: row.owner.name }, owner) : null,
          row.pinned ? h('span', { class: 'sim-tag' }, 'Pinned') : null,
          ...(row.aliases || []).map((a) => h('span', { class: 'alias' }, '@' + a)),
          row.deletion?.status === 'outcome_unknown' ? h('span', { class: 'sim-tag warn' }, 'Last deletion outcome unknown') : null,
        ),
      ),
      h('span', { class: 'sim-usage' }, usage(row)),
      h('span', { class: 'sim-size' }, bytes(row.dataBytes)),
      h('span', { class: 'actions' },
        saved && !working
          ? h('button', { class: 'btn small', onclick: () => submit(k).then(() => loadMachine(machine.id)) }, saved.operationId ? 'Check progress' : 'Resolve saved request')
          : h('button', { class: 'btn small danger', 'data-control': `delete-${k}`, disabled: working || !row.deletable || !machine.online, title: working ? 'Deleting…' : reason || `Delete ${row.name}`, 'aria-label': `Delete ${row.name}`, onclick: () => deleteOne(machine, row) }, working ? 'Deleting…' : 'Delete'),
      ),
    );
  }

  function group(machine, id, title, rows, { open = true, action = null, empty = null } = {}) {
    const listId = `${machine.id}:${id}`;
    const body = [
      rows.length ? h('div', { class: 'drawer sim-list', role: 'list', 'aria-label': `${title} on ${machine.name}` }, rows.map((r) => simRow(machine, r))) : empty ? h('div', { class: 'storage-empty' }, icon('disk'), h('p', {}, empty)) : null,
    ];
    if (open) {
      return h('section', { class: 'sim-group' }, h('div', { class: 'group-head' }, h('h3', {}, title, h('span', { class: 'count' }, rows.length)), h('span', { class: 'group-size' }, bytes(rows.reduce((n, r) => n + (r.dataBytes || 0), 0))), h('div', { class: 'spacer' }), action), ...body);
    }
    return h('details', { class: 'sim-group more', open: openGroups.has(listId), ontoggle: (e) => (e.target.open ? openGroups.add(listId) : openGroups.delete(listId)) },
      h('summary', {}, h('span', { class: 'group-title' }, title, h('span', { class: 'count' }, rows.length)), h('span', { class: 'group-size' }, bytes(rows.reduce((n, r) => n + (r.dataBytes || 0), 0))), icon('arrow')), ...body);
  }

  function machineCard(entry) {
    const machine = entry.info;
    const data = entry.data;
    const disk = data?.disk;
    const lowDisk = disk && !disk.admissionAllowed;
    const head = h('header', { class: 'machine-head' },
      h('div', { class: 'machine-title' },
        h('span', { class: `led${machine.online ? ' on' : ''}` }),
        h('h2', {}, machine.name || machine.id),
        machine.self ? h('span', { class: 'tape' }, 'This Mac') : null,
      ),
      h('span', { class: 'machine-host' }, machine.host && machine.host !== 'local' ? machine.host : machine.self ? 'Tailscale off' : machine.id),
      h('div', { class: 'spacer' }),
      disk ? h('div', { class: 'machine-disk' },
        h('span', {}, h('b', {}, bytes(disk.freeBytes)), ` free of ${bytes(disk.totalBytes)}`),
        h('meter', { class: 'disk-meter', min: 0, max: disk.totalBytes || 1, value: disk.usedOrReservedBytes || 0, style: `--meter-color:var(${lowDisk ? '--danger' : '--muted'})`, 'aria-label': `${machine.name} disk used`, 'aria-valuetext': `${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)}` }),
      ) : null,
    );
    const parts = [head];
    if (!machine.online) parts.push(h('p', { class: 'storage-note' }, `Offline. Last seen ${ago(machine.lastSeenAt)}.`));
    else if (entry.error) parts.push(h('p', { class: 'storage-warning' }, entry.error, ' ', machine.url ? h('a', { href: machine.url + '/machines', target: '_blank', rel: 'noopener' }, `Open SimPortal on ${machine.name}`) : null));
    else if (!data) parts.push(h('p', { class: 'storage-note' }, `Checking ${machine.name}…`));
    if (data) {
      const rows = data.simulators;
      const stale = rows.filter((r) => r.stale);
      const deletable = stale.filter((r) => r.deletable && !pending[key(machine.id, r.udid)]);
      if (lowDisk) parts.push(h('p', { class: 'storage-warning' }, `Below the ${bytes(disk.minFreeBytes)} free-space floor, so new previews can’t start here.${stale.length ? ` Deleting the stale simulators below frees about ${bytes(data.totals.staleBytes)}.` : ''}`));
      parts.push(h('p', { class: 'machine-summary' }, `${rows.length} simulator${rows.length === 1 ? '' : 's'} · ${data.totals.sizesComplete ? '' : 'at least '}${bytes(data.totals.bytes)}${data.totals.bootedCount ? ` · ${data.totals.bootedCount} running` : ''}`));
      parts.push(group(machine, 'stale', `Stale · not used in ${data.staleDays}+ days`, stale, {
        empty: 'Nothing stale here.',
        action: deletable.length > 1 ? h('button', { class: 'btn small danger', 'data-control': `stale-${machine.id}`, disabled: !machine.online || [...busy].some((b) => b.includes(`${machine.id}/`)), onclick: () => deleteStale(machine, deletable) }, `Delete all ${deletable.length}`) : null,
      }));
      parts.push(group(machine, 'other', 'In use or recent', rows.filter((r) => !r.stale), { open: false }));
    }
    return h('section', { class: `machine-card${machine.online ? '' : ' is-offline'}`, 'data-machine': machine.id, 'aria-busy': entry.loading ? 'true' : null }, ...parts);
  }

  function metrics() {
    const loaded = [...machines.values()].filter((m) => m.data);
    const online = [...machines.values()].filter((m) => m.info.online).length;
    const sum = (f) => loaded.reduce((n, m) => n + f(m.data.totals), 0);
    return h('div', { class: 'storage-metrics' },
      h('section', {}, h('span', {}, 'Macs online'), h('strong', {}, `${online}`), h('small', {}, machines.size > online ? `${machines.size - online} offline` : 'Every Mac found on your tailnet')),
      h('section', {}, h('span', {}, 'Simulators'), h('strong', {}, `${sum((t) => t.count)}`), h('small', {}, bytes(sum((t) => t.bytes)))),
      h('section', { class: 'is-stale' }, h('span', {}, `Stale · ${fleetDays()}+ days`), h('strong', {}, bytes(sum((t) => t.staleBytes))), h('small', {}, `${sum((t) => t.staleCount)} simulators you could delete`)),
    );
  }

  function draw() {
    if (!active) return;
    const control = document.activeElement?.dataset?.control;
    paint();
    if (control) [...page.querySelectorAll('[data-control]')].find((el) => el.dataset.control === control)?.focus({ preventScroll: true });
  }

  function paint() {
    const saved = Object.entries(pending).filter(([, p]) => p?.body?.requestId);
    const order = [...machines.values()].sort((a, b) => (b.info.self - a.info.self) || (b.info.online - a.info.online) || String(a.info.name).localeCompare(String(b.info.name)));
    page.replaceChildren(
      h('div', { class: 'page-heading' },
        h('div', {}, h('p', { class: 'eyebrow' }, 'Every Mac on your tailnet'), h('h1', {}, 'Machines & simulators')),
        h('button', { class: 'btn', 'data-control': 'refresh', onclick: () => refresh({ force: true }) }, 'Refresh'),
      ),
      h('p', { class: 'storage-note' }, `Simulators on each Mac running SimPortal. Stale means shut down and not used for ${fleetDays()} days or more. Nothing is deleted until you confirm it, and booted or in-use simulators can’t be deleted.`),
      metrics(),
      notice,
      ...(saved.length ? [h('section', { class: 'storage-pending' }, h('h2', {}, 'Saved delete requests'), saved.map(([k, p]) => h('p', {}, `${p.name} on ${p.machineName} `, h('button', { class: 'btn small', disabled: busy.has(k) || busy.has(`watch:${k}`), onclick: () => submit(k).then(() => loadMachine(p.machine)) }, p.operationId ? 'Check progress' : 'Resolve saved request'))))] : []),
      ...order.map(machineCard),
      h('p', { class: 'storage-note' }, 'Deleting a simulator removes its device and app data. It never touches saved builds, Xcode caches or runtimes. Sizes are what CoreSimulator reports; APFS can reclaim slightly more or less.'),
    );
  }

  loadPending();
  draw();
  refresh();
  for (const [k, item] of Object.entries(pending)) if (item?.operationId) observe(k);
  return () => { active = false; };
}
