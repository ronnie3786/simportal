import { PortalError, TERMINAL } from './portals.js';
import { STALE_DAYS } from './simulator-storage.js';

// Subscriber buffers are bounded. A slow/disconnected observer reconnects using its last
// sequence; it never owns the worker and cannot cancel it by closing a connection.
export function operationEvents(service, id, cursor, req, res) {
  if (service.listenerCount('event') >= 128) throw new PortalError(429, 'too_many_observers', 'Too many operation event observers; poll the operation snapshot instead.');
  const replay = service.replay(id, cursor);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  let ended = false, heartbeat;
  const finish = () => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    service.removeListener('event', onEvent);
    service.removeListener('closing', finish);
    res.end();
  };
  const write = (event, sequence, data) => {
    if (ended) return false;
    if (res.writableLength > 256 * 1024) { finish(); return false; }
    try {
      if (!res.write(`id: ${sequence}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) { finish(); return false; }
      return true;
    } catch { finish(); return false; }
  };
  const onEvent = (event) => {
    if (event.operationId !== id) return;
    write('progress', event.sequence, event);
    if (TERMINAL.has(event.status)) finish();
  };
  // No await between replay and subscription: commits cannot race this handoff.
  service.on('event', onEvent);
  service.on('closing', finish);
  res.on('close', finish);
  heartbeat = setInterval(() => { if (!ended && !res.write(': heartbeat\n\n')) finish(); }, 15000);
  heartbeat.unref();
  if (replay.reset) write('reset', replay.snapshot.sequence, replay.snapshot);
  else for (const event of replay.events) if (!write('progress', event.sequence, event)) break;
  if (TERMINAL.has(replay.snapshot.status)) finish();
}

export function registerPortalRoutes({ route, readJSON, sendJSON, service, adapter, sim, sessions, links, settings, network }) {
  const decorate = (portal) => ({ ...portal, links: portal.viewerPath ? links(portal.viewerPath) : null });
  const receipt = (r) => r.portal ? { ...r, portal: decorate(r.portal) } : r;
  route('GET', '/api/capabilities', async (req, res) => {
    const inventory = await sim.inventory();
    let toolchain = null, toolchainError = null;
    try { toolchain = await adapter.toolchain(); } catch { toolchainError = 'toolchain_unavailable'; }
    sendJSON(res, 200, {
      protocolVersion: 1, serverId: service.state.serverId,
      buildCatalog: { version: 1, enabled: !service.faulted, registrationCreatesSimulator: false, scopeFilters: ['projectId', 'featureId', 'sessionId', 'checkpointId'], provenance: 'caller_reported', handoff: { artifactRoots: settings.artifactRoots || [], layout: '<project-id>/<feature-id>/<build-id>/<App>.app', format: 'ios-simulator-app-directory' } },
      storage: adapter.storage ? await adapter.storage() : null,
      buildCleanup: { version: 1, path: '/api/storage', uiPath: '/storage', ageDays: 14, automaticDeletion: false, scope: 'registered_staged_copies_only', retainsHistory: true },
      simulatorCleanup: { version: 1, path: '/api/simulators', uiPath: '/machines', fleetPath: '/api/fleet', staleDays: STALE_DAYS, automaticDeletion: false, scope: 'shut_down_devices_in_default_set', confirmation: 'expected_last_used_at' },
      networkCapture: network.capability(),
      lifecycle: { enabled: !service.faulted, sameHostArtifacts: true, artifactRootsConfigured: !!settings.artifactRoots?.length, freshDeviceOnly: true, autoResume: 'queued_only', scopedViewerGrants: false, readiness: 'encoded_h264_keyframe_not_client_display', limits: { ...service.limits, minFreeBytes: settings.minFreeBytes ?? 20_000_000_000, maxAppBytes: settings.maxAppBytes ?? 2_000_000_000, maxArtifactBytes: settings.maxArtifactBytes ?? 40_000_000_000 } },
      toolchain, toolchainError, deviceTypes: inventory.deviceTypes, runtimes: inventory.runtimes,
    });
  });
  route('GET', '/api/storage', async (req, res) => sendJSON(res, 200, await service.storage()));
  // Authenticated browser users may confirm cleanup; normal same-origin/CSRF checks apply.
  route('POST', '/api/builds/:id/delete', async (req, res, { params }) => sendJSON(res, 202, receipt(await service.deleteBuild(params.id, await readJSON(req)))));
  route('POST', '/api/builds', async (req, res) => sendJSON(res, 202, receipt(service.registerBuild(await readJSON(req)))), { privileged: true });
  route('GET', '/api/builds', (req, res, { query }) => sendJSON(res, 200, service.builds(Object.fromEntries(query))));
  route('GET', '/api/builds/:id', (req, res, { params }) => {
    const build = service.build(params.id);
    const associated = service.list({ buildId: build.id });
    sendJSON(res, 200, { build, operation: service.operation(build.operationId), portals: associated.portals.map(decorate), nextPortalCursor: associated.nextCursor });
  });
  route('POST', '/api/portals', async (req, res) => sendJSON(res, 202, receipt(service.submit(await readJSON(req)))), { privileged: true });
  route('GET', '/api/portals', (req, res, { query }) => {
    const result = service.list({ limit: query.get('limit') || 25, after: query.get('after'), reference: query.get('reference'), buildId: query.get('buildId') });
    sendJSON(res, 200, { ...result, portals: result.portals.map(decorate) });
  });
  route('GET', '/api/portals/:id', async (req, res, { params }) => {
    const portal = service.portal(params.id);
    const observedAt = new Date().toISOString();
    let device = null, inventoryError = null;
    try { if (portal.udid) device = (await sim.inventory({ maxAgeMs: 0 })).devices.find((d) => d.udid === portal.udid) || null; }
    catch { inventoryError = 'inventory_unavailable'; }
    const session = portal.udid ? sessions.peek(portal.udid) : null;
    sendJSON(res, 200, { portal: decorate(portal), operation: service.operation(portal.operationId), observation: { observedAt, deviceState: device?.state || null, inventoryError, helperReady: !!session?.info, viewerCount: session ? [...session.viewers].filter((v) => !v.probe).length : 0, lastFrameAt: session?.lastFrameAt || null, clientDisplayed: null } });
  });
  route('GET', '/api/operations/:id', (req, res, { params }) => sendJSON(res, 200, { operation: service.operation(params.id) }));
  route('GET', '/api/operations/:id/events', (req, res, { params, query }) => {
    const raw = req.headers['last-event-id'] ?? query.get('after') ?? '0';
    if (!/^\d+$/.test(raw)) throw new PortalError(400, 'invalid_cursor', 'Last-Event-ID/after must be a nonnegative integer.');
    operationEvents(service, params.id, Number(raw), req, res);
  });
  route('POST', '/api/operations/:id/cancel', async (req, res, { params }) => sendJSON(res, 202, receipt(service.cancel(params.id, await readJSON(req)))));
  route('POST', '/api/portals/:id/stop', async (req, res, { params }) => sendJSON(res, 202, receipt(service.stop(params.id, await readJSON(req)))));
}
