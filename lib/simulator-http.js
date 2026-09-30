import { problem, UUID } from './portal-contract.js';
import { simulatorRow, sortRows, totals, STALE_DAYS } from './simulator-storage.js';

// Simulator inventory and confirmed deletion for this Mac, and the same views of the other
// SimPortal Macs on the tailnet. `/api/fleet/:machine/...` accepts `self` or this Mac's
// tailnet host for local work; anything else must be a discovered peer.
export function registerSimulatorRoutes({ route, readJSON, sendJSON, service, adapter, sim, sessions, loadState, fleet, machine, links, ownerLevel }) {
  const decorate = (r) => (r.portal ? { ...r, portal: { ...r.portal, links: r.portal.viewerPath ? links(r.portal.viewerPath) : null } } : r);
  const isSelf = (id) => id === 'self' || id.toLowerCase() === machine().id;

  function deletionFor(udid, portal) {
    const id = portal ? portal.simulatorDeletionOperationId : service.state.simulators?.[udid]?.operationId;
    const operation = id ? service.state.operations[id] : null;
    if (!operation || operation.kind !== 'delete_simulator') return null;
    return { operationId: operation.id, status: operation.status, error: operation.error || null };
  }

  async function overview() {
    const records = await sim.deviceRecords();
    const state = loadState();
    const now = Date.now();
    const portals = new Map(Object.values(service.state.portals).filter((p) => p.owned && p.udid).map((p) => [p.udid.toUpperCase(), p]));
    const rows = records.map((record) => {
      const udid = record.udid.toUpperCase();
      const portal = portals.get(udid) || null;
      return simulatorRow(record, { portal, session: sessions.peek?.(record.udid), state, ledgerReasons: service.simulatorBlockers(udid), deletion: deletionFor(udid, portal), now });
    });
    let disk = null;
    try { disk = adapter.storage ? await adapter.storage() : null; } catch {}
    return { machine: machine(), serverId: service.state.serverId, observedAt: new Date(now).toISOString(), staleDays: STALE_DAYS, automaticDeletion: false, disk, totals: totals(rows), simulators: sortRows(rows) };
  }

  function relay(res, { status, data }) {
    sendJSON(res, status, data);
  }

  route('GET', '/api/simulators', async (req, res) => sendJSON(res, 200, await overview()));
  // Authenticated browser users may confirm deletion; normal same-origin/CSRF checks apply.
  route('POST', '/api/simulators/:udid/delete', async (req, res, { params }) => sendJSON(res, 202, decorate(await service.deleteSimulator(params.udid, await readJSON(req)))));

  // Other Macs see this Mac's owner, not the person here, so every route that reaches them
  // (and the list of them) is for owner-level sessions only.
  const requireOwner = (auth) => {
    if (!ownerLevel(auth)) throw problem('owner_required', 'Only this Mac’s owner can see or act on other Macs from here.', 403);
  };
  route('GET', '/api/fleet', async (req, res, { query, auth }) => {
    requireOwner(auth);
    const machines = await fleet.discover({ force: query.get('refresh') === '1' });
    sendJSON(res, 200, { self: machine(), machines, discovery: fleet.settings() });
  });
  route('GET', '/api/fleet/:machine/simulators', async (req, res, { params, auth }) => {
    if (isSelf(params.machine)) return sendJSON(res, 200, await overview());
    requireOwner(auth);
    const reply = await fleet.request(params.machine, 'GET', '/api/simulators');
    // A SimPortal from before the Machines page has no such route.
    if (reply.status === 404) throw problem('machine_outdated', `${reply.machine.name} runs an older SimPortal without the Machines page. Update SimPortal there.`, 502);
    relay(res, reply);
  });
  route('POST', '/api/fleet/:machine/simulators/:udid/delete', async (req, res, { params, auth }) => {
    const body = await readJSON(req);
    if (isSelf(params.machine)) return sendJSON(res, 202, decorate(await service.deleteSimulator(params.udid, body)));
    requireOwner(auth);
    if (!UUID.test(params.udid)) throw problem('invalid_request', 'Use the exact simulator UDID.', 400);
    relay(res, await fleet.request(params.machine, 'POST', `/api/simulators/${params.udid.toUpperCase()}/delete`, body));
  });
  route('GET', '/api/fleet/:machine/operations/:id', async (req, res, { params, auth }) => {
    if (isSelf(params.machine)) return sendJSON(res, 200, { operation: service.operation(params.id) });
    requireOwner(auth);
    if (!UUID.test(params.id)) throw problem('invalid_request', 'Use the exact operation ID.', 400);
    relay(res, await fleet.request(params.machine, 'GET', `/api/operations/${params.id.toLowerCase()}`));
  });
}
