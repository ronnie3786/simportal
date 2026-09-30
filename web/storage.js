import { api, h, icon, topbar, toast } from './app.js';

export function bytes(value) {
  if (!Number.isFinite(value)) return 'Unknown';
  if (value < 1000) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1000, i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${n.toFixed(n < 10 ? 2 : 1)} ${units[i]}`;
}

export function mountStorage(app) {
  let active = true, data = null, pending = {}, loading = false;
  const watching = new Set();
  const page = h('main', { class: 'page storage-page' });
  const notice = h('p', { role: 'status', 'aria-live': 'polite' });
  app.replaceChildren(h('div', {}, topbar(), page));
  const key = () => `simportal.cleanup.${data.serverId}`;
  function persist() { localStorage.setItem(key(), JSON.stringify(pending)); }
  function loadPending() {
    try { pending = JSON.parse(localStorage.getItem(key()) || '{}'); }
    catch { pending = {}; }
    if (!pending || Array.isArray(pending) || typeof pending !== 'object') pending = {};
  }
  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const result = await api('GET', '/api/storage', undefined, { signal: AbortSignal.timeout(15000) });
      if (!active) return;
      data = result; loadPending(); draw();
    } catch (e) { if (active) { notice.textContent = e.message; if (!data) page.replaceChildren(top(), notice); } }
    finally { loading = false; }
  }
  function top() {
    return h('div', { class: 'page-heading' }, h('div', {}, h('p', { class: 'eyebrow' }, 'A little room for what’s next'), h('h1', {}, 'Storage & builds')), h('button', { class: 'btn', onclick: refresh }, 'Refresh'));
  }
  async function observe(id) {
    const item = pending[id];
    if (!item?.operationId || watching.has(id)) return;
    watching.add(id);
    const deadline = Date.now() + 45000;
    try {
      while (active && Date.now() < deadline) {
        const { operation } = await api('GET', `/api/operations/${encodeURIComponent(item.operationId)}`, undefined, { signal: AbortSignal.timeout(10000) });
        if (['succeeded', 'failed', 'interrupted', 'outcome_unknown', 'cancelled'].includes(operation.status)) {
          delete pending[id]; persist();
          if (active) {
            toast(operation.status === 'succeeded' ? 'Saved build copy deleted. Simulator data and original output kept.' : `${operation.status}: ${operation.error?.message || 'Inspect the cleanup receipt before another request.'}`, { error: operation.status !== 'succeeded', timeout: 9000 });
            await refresh();
          }
          return;
        }
        if (active) notice.textContent = `Cleanup ${operation.status}. Leaving this page does not cancel it.`;
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      if (active) notice.textContent = 'Cleanup is still pending. Use Check progress; do not submit another deletion.';
    } catch (e) { if (active) notice.textContent = `${e.message} The saved cleanup request is retained. Check it again below.`; }
    finally { watching.delete(id); }
  }
  async function submit(id) {
    const item = pending[id];
    if (!item || watching.has(id)) return;
    if (item.operationId) return observe(id);
    watching.add(id);
    try {
      const receipt = await api('POST', `/api/builds/${encodeURIComponent(id)}/delete`, item.body, { signal: AbortSignal.timeout(15000) });
      item.operationId = receipt.operationId; persist();
      if (active) draw();
    } catch (e) {
      if (e.status >= 400 && e.status < 500) {
        delete pending[id]; persist();
        if (active) { draw(); notice.textContent = `${e.message} Request refused. Refresh before trying again.`; }
      } else if (active) notice.textContent = `${e.message} No success assumed. Resolve the saved request below using the SAME request ID.`;
    } finally { watching.delete(id); }
    if (active && item.operationId) await observe(id);
  }
  async function confirmDelete(build) {
    if (pending[build.id]) return submit(build.id);
    const message = `Permanently delete the saved copy of “${build.name}”?\n\nProject: ${build.scope.projectId}\nFeature: ${build.scope.featureId}\nCheckpoint: ${build.scope.checkpointLabel}\nBuild: ${build.id}\nSize: ${bytes(build.size?.bytes)} (logical bytes; physical recovery may differ)\n\nThis removes only SimPortal’s managed copy. Original intake output, simulator devices/app data and build history remain. Future previews of this build will be unavailable. This cannot be undone.`;
    if (!window.confirm(message)) return;
    pending[build.id] = { name: build.name, body: { requestId: crypto.randomUUID(), expectedDigest: build.artifact?.digest || null, confirm: true } };
    try { persist(); }
    catch { delete pending[build.id]; toast('Cannot save a retry receipt in this browser. No deletion was submitted.', { error: true }); return; }
    draw(); await submit(build.id);
  }
  function card(build) {
    const date = new Date(build.createdAt);
    return h('article', { class: 'build-card', 'data-build-id': build.id },
      h('div', { class: 'build-heading' }, h('h3', {}, build.name), h('strong', {}, bytes(build.size?.bytes))),
      h('p', {}, `${build.scope.projectId} / ${build.scope.featureId}`),
      h('p', {}, `${build.scope.checkpointLabel} · ${date.toLocaleDateString()} · ${build.status}`),
      h('details', { class: 'build-provenance' }, h('summary', {}, 'Build details'), h('p', { class: 'mono' }, `Build ${build.id}`), h('p', { class: 'mono' }, `Produced by ${build.scope.sessionId}`)),
      build.sizeError ? h('p', {}, build.sizeError, ' A selected build is checked individually before deletion.') : null,
      build.blockers.length ? h('p', { class: 'cleanup-blocked' }, build.blockers.join(' ')) : null,
      h('div', { class: 'build-actions' },
        build.previewIds.map((id) => h('button', { class: 'btn small', onclick: async () => {
          try { const r = await api('GET', `/api/portals/${encodeURIComponent(id)}`); if (r.portal.viewerPath) location.assign(r.portal.viewerPath); else toast('No confirmed simulator for this preview.'); }
          catch (e) { toast(e.message, { error: true }); }
        } }, 'Open preview')),
        h('button', { class: 'btn danger', disabled: !build.cleanupEligible || !!pending[build.id], onclick: () => confirmDelete(build) }, 'Delete saved copy'),
      ),
    );
  }
  function group(title, description, builds) {
    return h('section', {}, h('div', { class: 'section-head' }, h('h2', {}, title), h('span', { class: 'count' }, builds.length)), h('p', { class: 'storage-note' }, description), h('div', { class: 'build-grid' }, builds.map(card)), builds.length ? null : h('div', { class: 'storage-empty' }, icon('disk'), h('p', {}, 'No builds in this group.')));
  }
  function draw() {
    if (!active || !data) return;
    const d = data.disk;
    const pendingRows = Object.entries(pending).filter(([, p]) => p?.body?.requestId);
    page.replaceChildren(top(),
      h('p', { class: 'storage-note' }, 'Machine storage on the volume containing SimPortal. Refreshed ', new Date(d.observedAt).toLocaleTimeString(), '.'),
      h('div', { class: 'storage-metrics' },
        h('section', {}, h('span', {}, 'Available'), h('strong', {}, bytes(d.freeBytes))),
        h('section', {}, h('span', {}, 'Volume capacity'), h('strong', {}, bytes(d.totalBytes))),
        h('section', {}, h('span', {}, 'Managed build copies'), h('strong', {}, `${data.sizesComplete ? '' : 'At least '}${bytes(data.managedBytes)}`)),
      ),
      h('meter', { class: 'disk-meter', min: 0, max: d.totalBytes || 1, value: d.usedOrReservedBytes || 0, style: `--meter-color:var(${d.admissionAllowed ? '--muted' : '--danger'})`, 'aria-label': 'Used or reserved volume space', 'aria-valuetext': `${bytes(d.usedOrReservedBytes)} of ${bytes(d.totalBytes)}` }),
      h('p', { class: d.admissionAllowed ? 'storage-note' : 'storage-warning' }, d.admissionAllowed ? `${bytes(d.minFreeBytes)} minimum free-space floor. New lifecycle work can be admitted.` : `Low disk space. ${bytes(d.minFreeBytes)} must remain free. New lifecycle staging/starts are blocked; cleanup is available.`),
      h('p', { class: 'storage-note' }, 'Cleanup removes registered, server-managed app copies only. It does not touch original intake builds, Xcode DerivedData, runtimes, simulator devices or app data. Sizes are logical bytes; APFS snapshots/clones and other activity can affect actual space recovered.'),
      notice,
      ...(pendingRows.length ? [h('section', { class: 'storage-pending' }, h('h2', {}, 'Saved cleanup requests'), pendingRows.map(([id, p]) => h('p', {}, `${p.name || id} `, h('button', { class: 'btn', onclick: () => submit(id) }, p.operationId ? 'Check progress' : 'Resolve saved request'))))] : []),
      group('Potential cleanup · 14+ days old', 'Age is a suggestion, never automatic deletion. In-use builds stay protected.', data.builds.filter((b) => b.olderThanTwoWeeks)),
      group('Recent builds', 'Keep recent checkpoints by default. You can still explicitly delete an unused saved copy.', data.builds.filter((b) => !b.olderThanTwoWeeks)),
      h('p', { class: 'storage-note' }, `${data.deletedRecords} deleted build record(s) retained as history. Deleting bytes does not erase retry receipts or free catalog record slots.`),
    );
  }
  page.replaceChildren(top(), h('p', { role: 'status' }, 'Measuring managed storage…'));
  refresh();
  return () => { active = false; };
}
