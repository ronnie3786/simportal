// MCP server (stdio, JSON-RPC 2.0) exposing simportal to coding agents. Every tool takes an
// optional `simulator` selector; omitted means the focused simulator, the one the person is
// watching in the browser, so agent and human stay on the same device by default.
import { api, dev, ApiError } from './client.js';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const SIM = {
  type: 'string',
  description:
    'Which simulator: name or fragment ("17 pro"), alias, UDID/prefix, "@booted", or omit for the focused one (what the user is watching). Ambiguous selectors return the candidate list.',
};
const xy = (d) => ({ type: 'number', description: d });

const TOOLS = [
  {
    name: 'list_simulators',
    description: 'List iOS simulators on the host, focused and booted first. Use this to pick a simulator before other tools.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Optional filter words, e.g. "ipad", "booted", "26.2".' }, booted_only: { type: 'boolean' } } },
    run: async ({ query, booted_only }) => {
      const q = new URLSearchParams();
      if (query) q.set('q', query);
      if (booted_only) q.set('booted', '1');
      const { devices } = await api('GET', `/api/devices?${q}`);
      const rows = devices
        .filter((d) => booted_only || query || d.family === 'iphone' || d.family === 'ipad' || d.booted)
        .map((d) => `${d.focused ? '▶' : ' '} ${d.booted ? 'booted  ' : 'shutdown'} ${d.name} | ${d.deviceType.name} | ${d.runtime.name} | ${d.udid}${d.aliases.length ? ' | @' + d.aliases.join(' @') : ''}`);
      return text(`${rows.length} simulators (▶ = focused):\n${rows.join('\n')}`);
    },
  },
  {
    name: 'select_simulator',
    description: 'Focus a simulator so later tools (and the user\'s "watch" page) use it. Returns its live preview link to share with the user.',
    inputSchema: { type: 'object', properties: { simulator: SIM, boot: { type: 'boolean', description: 'Boot it if it is shut down (default true).' } }, required: ['simulator'] },
    run: async ({ simulator, boot = true }) => {
      let { device } = await api('PUT', '/api/focus', { device: simulator, source: 'agent' });
      if (!device.booted && boot) ({ device } = await api('POST', `${dev(device.udid)}/boot`, { wait: true }));
      return text(`Focused ${deviceText(device)}`);
    },
  },
  {
    name: 'get_preview_url',
    description: 'Get the browser link where the user can watch and control the simulator live. Share it at the start of a UI task.',
    inputSchema: { type: 'object', properties: { simulator: SIM } },
    run: async ({ simulator }) => {
      const { device } = await api('GET', dev(simulator));
      const watch = device.links.tailnet ? device.links.tailnet.replace(/\/d\/.*$/, '/watch') : device.links.local.replace(/\/d\/.*$/, '/watch');
      return text(`Live view of ${device.name}: ${device.links.tailnet || device.links.local}\nFollow whatever the agent focuses: ${watch}`);
    },
  },
  {
    name: 'boot_simulator',
    description: 'Boot a simulator (waits until it is ready) and focus it.',
    inputSchema: { type: 'object', properties: { simulator: SIM }, required: ['simulator'] },
    run: async ({ simulator }) => {
      const { device } = await api('POST', `${dev(simulator)}/boot`, { wait: true });
      return text(`Booted ${deviceText(device)}`);
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture the simulator screen. The image is in iOS points, so a pixel (x, y) in it is exactly the (x, y) to pass to tap/swipe.',
    inputSchema: { type: 'object', properties: { simulator: SIM, format: { type: 'string', enum: ['jpeg', 'png'], description: 'Default jpeg (smaller).' } } },
    run: async ({ simulator, format = 'jpeg' }) => {
      const res = await api('GET', `${dev(simulator)}/screenshot?format=${format}&scale=points&quality=0.8`, undefined, { raw: true });
      const data = Buffer.from(await res.arrayBuffer()).toString('base64');
      return {
        content: [
          { type: 'image', data, mimeType: format === 'png' ? 'image/png' : 'image/jpeg' },
          { type: 'text', text: `${res.headers.get('x-image-width')}x${res.headers.get('x-image-height')} points. Use these coordinates with tap/swipe.` },
        ],
      };
    },
  },
  {
    name: 'tap',
    description: 'Tap at (x, y) in iOS points (the screenshot tool\'s coordinate space). Use duration >= 0.6 for a long press.',
    inputSchema: { type: 'object', properties: { x: xy('points from the left'), y: xy('points from the top'), duration: { type: 'number', description: 'seconds held (default 0.06)' }, simulator: SIM }, required: ['x', 'y'] },
    run: async ({ simulator, ...b }) => ok(await api('POST', `${dev(simulator)}/tap`, b), `Tapped ${b.x},${b.y}`),
  },
  {
    name: 'swipe',
    description: 'Drag from (x1, y1) to (x2, y2) in points. To scroll content down, swipe upward (y2 < y1). Short durations (0.1-0.2s) fling; longer ones (0.5s+) drag precisely.',
    inputSchema: { type: 'object', properties: { x1: xy('start x'), y1: xy('start y'), x2: xy('end x'), y2: xy('end y'), duration: { type: 'number', description: 'seconds (default 0.3)' }, simulator: SIM }, required: ['x1', 'y1', 'x2', 'y2'] },
    run: async ({ simulator, ...b }) => ok(await api('POST', `${dev(simulator)}/swipe`, b), `Swiped ${b.x1},${b.y1} → ${b.x2},${b.y2}`),
  },
  {
    name: 'type_text',
    description: 'Type text into the focused field (tap the field first). Any Unicode works. submit=true presses Return afterwards.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, submit: { type: 'boolean' }, simulator: SIM }, required: ['text'] },
    run: async ({ simulator, ...b }) => ok(await api('POST', `${dev(simulator)}/type`, b), `Typed ${JSON.stringify(b.text)}`),
  },
  {
    name: 'press_key',
    description: 'Press a hardware keyboard key, optionally with modifiers. Keys: Enter, Tab, Backspace, Escape, ArrowUp/Down/Left/Right, Home, End, a-z, 0-9, F1-F12. Modifiers: cmd, shift, alt, ctrl (e.g. cmd+a selects all).',
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string' } }, simulator: SIM }, required: ['key'] },
    run: async ({ simulator, ...b }) => ok(await api('POST', `${dev(simulator)}/key`, b), `Pressed ${(b.modifiers || []).concat(b.key).join('+')}`),
  },
  {
    name: 'press_button',
    description: 'Press a hardware button: home (go to the home screen), lock, siri, side.',
    inputSchema: { type: 'object', properties: { button: { type: 'string', enum: ['home', 'lock', 'siri', 'side'] }, simulator: SIM }, required: ['button'] },
    run: async ({ simulator, button }) => ok(await api('POST', `${dev(simulator)}/button`, { button }), `Pressed ${button}`),
  },
  {
    name: 'open_url',
    description: 'Open a URL or deep link (https://…, myapp://…) in the simulator.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, simulator: SIM }, required: ['url'] },
    run: async ({ simulator, url }) => ok(await api('POST', `${dev(simulator)}/openurl`, { url }), `Opened ${url}`),
  },
  {
    name: 'list_apps',
    description: 'List apps installed on the simulator (user apps by default).',
    inputSchema: { type: 'object', properties: { include_system: { type: 'boolean' }, simulator: SIM } },
    run: async ({ simulator, include_system }) => {
      const { apps } = await api('GET', `${dev(simulator)}/apps${include_system ? '?all=1' : ''}`);
      return text(apps.map((a) => `${a.name} | ${a.bundleId} | ${a.version}${a.build ? ` (${a.build})` : ''}`).join('\n') || 'No user apps installed.');
    },
  },
  {
    name: 'launch_app',
    description: 'Launch (or relaunch) an installed app by bundle identifier.',
    inputSchema: { type: 'object', properties: { bundle_id: { type: 'string' }, simulator: SIM }, required: ['bundle_id'] },
    run: async ({ simulator, bundle_id }) => ok(await api('POST', `${dev(simulator)}/launch`, { bundleId: bundle_id, relaunch: true }), `Launched ${bundle_id}`),
  },
  {
    name: 'terminate_app',
    description: 'Terminate a running app by bundle identifier.',
    inputSchema: { type: 'object', properties: { bundle_id: { type: 'string' }, simulator: SIM }, required: ['bundle_id'] },
    run: async ({ simulator, bundle_id }) => ok(await api('POST', `${dev(simulator)}/terminate`, { bundleId: bundle_id }), `Terminated ${bundle_id}`),
  },
  {
    name: 'install_app',
    description: 'Install a simulator build (.app directory or a .zip containing one) from a path on the host Mac.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, launch: { type: 'boolean' }, simulator: SIM }, required: ['path'] },
    run: async ({ simulator, path, launch }) => {
      const r = await api('POST', `${dev(simulator)}/install${launch ? '?launch=1' : ''}`, { path });
      return text(`Installed ${r.app.name || r.app.bundleId} (${r.app.bundleId})${launch ? ' and launched it' : ''}`);
    },
  },
  {
    name: 'uninstall_app',
    description: 'Remove an installed app (and its data) from the simulator.',
    inputSchema: { type: 'object', properties: { bundle_id: { type: 'string' }, simulator: SIM }, required: ['bundle_id'] },
    run: async ({ simulator, bundle_id }) => ok(await api('POST', `${dev(simulator)}/uninstall`, { bundleId: bundle_id }), `Uninstalled ${bundle_id}`),
  },
  {
    name: 'create_simulator',
    description: 'Create a new named simulator, e.g. one per project or build. Optionally alias and boot it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        device_type: { type: 'string', description: 'e.g. "iPhone 17 Pro" (default), "iPad Pro 13-inch (M5)"' },
        runtime: { type: 'string', description: 'e.g. "iOS 26.2" (default: newest installed)' },
        alias: { type: 'string' },
        boot: { type: 'boolean' },
      },
      required: ['name'],
    },
    run: async ({ name, device_type, runtime, alias, boot }) => {
      const { device } = await api('POST', '/api/devices', { name, deviceType: device_type, runtime, alias, boot });
      return text(`Created ${deviceText(device)}`);
    },
  },
  {
    name: 'set_alias',
    description: 'Give a simulator a short alias (e.g. "checkout-qa") usable anywhere a simulator selector is accepted.',
    inputSchema: { type: 'object', properties: { alias: { type: 'string' }, simulator: SIM }, required: ['alias', 'simulator'] },
    run: async ({ alias, simulator }) => {
      const r = await api('POST', '/api/aliases', { alias, device: simulator });
      return text(`@${alias} → ${r.device.name} (${r.device.udid})`);
    },
  },
  {
    name: 'set_appearance',
    description: 'Switch the simulator between light and dark mode.',
    inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['light', 'dark'] }, simulator: SIM }, required: ['mode'] },
    run: async ({ simulator, mode }) => ok(await api('POST', `${dev(simulator)}/appearance`, { mode }), `Appearance: ${mode}`),
  },
];

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const ok = (_r, message) => text(message);

function deviceText(d) {
  return `${d.name} (${d.deviceType.name}, ${d.runtime.name}, ${d.state})\nUDID: ${d.udid}\nLive view for the user: ${d.links.tailnet || d.links.local}`;
}

function errorText(err) {
  if (err instanceof ApiError && err.body?.candidates?.length) {
    const rows = err.body.candidates.map((c) => `- ${c.name} | ${c.type} | ${c.os} | ${c.state} | ${c.udid}`);
    return `${err.message}\nCandidates:\n${rows.join('\n')}`;
  }
  return err.message || String(err);
}

export async function runMcpServer() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  let buffer = '';
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

  async function handle(msg) {
    const { id, method, params } = msg;
    if (id === undefined) return; // notification
    try {
      if (method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'simportal', version },
            instructions:
              'SimPortal drives the iOS simulators on this Mac. Start with list_simulators or select_simulator, share get_preview_url with the user so they can watch, then loop screenshot → tap/swipe/type_text. Coordinates are iOS points and match the screenshot image exactly. Omitting `simulator` targets the focused one.',
          },
        });
      }
      if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') {
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
      }
      if (method === 'tools/call') {
        const tool = TOOLS.find((t) => t.name === params?.name);
        if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } });
        try {
          const result = await tool.run(params.arguments || {});
          return send({ jsonrpc: '2.0', id, result });
        } catch (err) {
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: errorText(err) }], isError: true } });
        }
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
    }
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      handle(msg);
    }
  });
  await new Promise((resolve) => process.stdin.on('end', resolve));
}
