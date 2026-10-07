// Runs one `simbridge session <udid>` helper per active simulator and fans its video out to
// every viewer. Sessions start on demand (a viewer, an agent command, a thumbnail) and stop
// after sitting idle; the simulator itself is never touched when a session ends.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { simctl } from './simctl.js';

// Do not infer an external display from displayClass: TVOut and CarPlay share it.
// Powering the selected CarPlay screen makes its framebufferSurface available even
// when the Simulator.app external-display window has not been opened.
export function carPlayScreenID(enumeration) {
  const connected = String(enumeration).split('Connected Screens:')[1]?.split('\nPort:')[0] || '';
  const blocks = connected.split(/(?=^    \(\d+\) [^\n]+:\s*$)/m);
  const matches = blocks.filter((block) => /^\s*Screen Type: CarPlay\s*$/m.test(block))
    .map((block) => Number(block.match(/^\s*Screen ID: (\d+)\s*$/m)?.[1]));
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0]) || matches[0] <= 0 || matches[0] > 0xffffffff)
    throw new Error('No unique connected CarPlay screen; enable it in Simulator > I/O > External Displays > CarPlay.');
  return matches[0];
}

export const PKT = { EVENT: 1, H264_CONFIG: 2, H264_FRAME: 3, JPEG: 4, IMAGE: 5 };
const TYPE_BYTES = Object.fromEntries(Object.values(PKT).map((t) => [t, Buffer.from([t])]));

const H264_BACKLOG_LIMIT = 1.5 * 1024 * 1024;
const JPEG_BACKLOG_LIMIT = 512 * 1024;
const DRAINED = 256 * 1024;
const STALLED = 24 * 1024 * 1024; // a viewer this far behind is gone; drop it and let it reconnect

export class BridgeSession extends EventEmitter {
  constructor(device, { helperPath, idleMs, log }, display = 'main', screenID = null) {
    super();
    this.device = device;
    this.udid = device.udid;
    this.display = display;
    this.screenID = screenID;
    this.helperPath = helperPath;
    this.idleMs = idleMs;
    this.log = log;
    this.viewers = new Set();
    this.pending = new Map();
    this.nextId = 1;
    this.chunks = [];
    this.chunkBytes = 0;
    this.h264Config = null;
    this.lastJpeg = null;
    this.streamKey = '';
    this.lastActivity = Date.now();
    this.lastKeyRequest = 0;
    this.info = null;
    this.closed = false;
    this.closing = false;
  }

  start() {
    this.ready = new Promise((resolve, reject) => {
      this.proc = spawn(this.helperPath, ['session', this.udid, ...(this.display === 'carplay' ? [`carplay:${this.screenID}`] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc.stdout.on('data', (chunk) => this.onData(chunk));
      this.proc.stderr.on('data', (d) => this.log(`[bridge ${this.udid.slice(0, 8)}] ${d.toString().trim()}`));
      this.proc.stdin.on('error', () => {});
      this.once('ready', resolve);
      this.once('fatal', (msg) => reject(new Error(msg)));
      const onGone = (code, spawnError) => {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.idleTimer);
        clearInterval(this.keyTimer);
        const reason = spawnError ? `could not start the helper: ${spawnError.message}` : this.exitReason || (code === 0 ? 'stopped' : `helper exited (${code})`);
        reject(new Error(reason));
        for (const { reject: rej } of this.pending.values()) rej(new Error(`simulator session ended: ${reason}`));
        this.pending.clear();
        this.emit('exit', reason);
      };
      this.proc.on('exit', (code) => onGone(code));
      this.proc.on('error', (err) => onGone(null, err));
    });
    this.idleTimer = setInterval(() => {
      if (this.viewers.size === 0 && Date.now() - this.lastActivity > this.idleMs) this.close('idle');
    }, 5_000);
    // A viewer that fell behind gets a keyframe once its backlog drains, even on a static screen.
    this.keyTimer = setInterval(() => {
      for (const v of this.viewers) {
        if (v.codec === 'h264' && v.needsKey && v.ws.bufferedAmount < DRAINED) return this.requestKeyframe();
      }
    }, 500);
    return this.ready;
  }

  close(reason = 'stopped') {
    if (this.closed || this.closing) return;
    this.closing = true;
    this.exitReason = reason;
    this.write({ cmd: 'quit' });
    setTimeout(() => this.proc?.kill('SIGTERM'), 1_000).unref();
  }

  write(obj) {
    if (this.closed || !this.proc?.stdin.writable) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  /** Sends a helper command and resolves when the helper reports it done. */
  command(cmd, { timeoutMs = 30_000 } = {}) {
    this.lastActivity = Date.now();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${cmd.cmd} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      if (!this.write({ ...cmd, id })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('simulator session is not running'));
      }
    });
  }

  /** Fire-and-forget input (live pointer moves): ordering matters, acknowledgements don't. */
  input(cmd) {
    this.lastActivity = Date.now();
    this.write(cmd);
  }

  screenshot({ format = 'png', scale = 1, quality = 0.85 } = {}) {
    return this.command({ cmd: 'screenshot', format, scale, quality }, { timeoutMs: 15_000 });
  }

  // --- viewers -----------------------------------------------------------

  addViewer(viewer) {
    this.viewers.add(viewer);
    this.lastActivity = Date.now();
    viewer.needsKey = true;
    if (viewer.codec === 'h264' && this.h264Config) viewer.ws.sendParts([TYPE_BYTES[PKT.H264_CONFIG], this.h264Config]);
    if (viewer.codec === 'jpeg' && this.lastJpeg) viewer.ws.sendParts([TYPE_BYTES[PKT.JPEG], this.lastJpeg]);
    this.updateStream();
    this.requestKeyframe(true);
  }

  removeViewer(viewer) {
    this.viewers.delete(viewer);
    this.lastActivity = Date.now();
    this.updateStream();
  }

  updateStream() {
    const list = [...this.viewers];
    const h264 = list.filter((v) => v.codec === 'h264');
    const jpeg = list.filter((v) => v.codec === 'jpeg');
    const cfg = {
      cmd: 'stream',
      h264: h264.length > 0,
      jpeg: jpeg.length > 0,
      scale: Math.max(0.25, ...h264.map((v) => v.scale || 1)),
      jpegScale: Math.max(0.25, ...jpeg.map((v) => v.scale || 0.5)),
      fps: 60,
    };
    const key = JSON.stringify(cfg);
    if (key === this.streamKey) return;
    this.streamKey = key;
    this.write(cfg);
  }

  requestKeyframe(force = false) {
    const now = Date.now();
    if (!force && now - this.lastKeyRequest < 500) return;
    this.lastKeyRequest = now;
    this.write({ cmd: 'keyframe' });
  }

  // --- helper output -----------------------------------------------------

  onData(chunk) {
    this.chunks.push(chunk);
    this.chunkBytes += chunk.length;
    let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.chunkBytes);
    let off = 0;
    while (buf.length - off >= 5) {
      const len = buf.readUInt32BE(off + 1);
      if (buf.length - off < 5 + len) break;
      this.onPacket(buf[off], buf.subarray(off + 5, off + 5 + len));
      off += 5 + len;
    }
    buf = buf.subarray(off);
    this.chunks = buf.length ? [buf] : [];
    this.chunkBytes = buf.length;
  }

  onPacket(type, payload) {
    switch (type) {
      case PKT.EVENT:
        return this.onEvent(JSON.parse(payload.toString('utf8')));
      case PKT.H264_CONFIG:
        this.h264Config = Buffer.from(payload);
        for (const v of this.viewers) if (v.codec === 'h264') v.ws.sendParts([TYPE_BYTES[PKT.H264_CONFIG], this.h264Config]);
        return;
      case PKT.H264_FRAME: {
        this.lastFrameAt = new Date().toISOString();
        const key = (payload[0] & 1) === 1;
        let wantKey = false;
        for (const v of this.viewers) {
          if (v.codec !== 'h264') continue;
          const backlog = v.ws.bufferedAmount;
          if (backlog > STALLED) {
            v.ws.close(4008, 'too far behind');
            continue;
          }
          if (backlog > H264_BACKLOG_LIMIT) {
            // Behind: send nothing (not even keyframes) until it drains, then resync.
            v.needsKey = true;
            continue;
          }
          if (v.needsKey && !key) {
            if (backlog < DRAINED) wantKey = true;
            continue;
          }
          v.needsKey = false;
          v.ws.sendParts([TYPE_BYTES[PKT.H264_FRAME], payload]);
        }
        if (wantKey) this.requestKeyframe();
        return;
      }
      case PKT.JPEG:
        this.lastFrameAt = new Date().toISOString();
        this.lastJpeg = Buffer.from(payload);
        this.lastJpegAt = Date.now();
        for (const v of this.viewers) {
          if (v.codec === 'jpeg' && v.ws.bufferedAmount < JPEG_BACKLOG_LIMIT) v.ws.sendParts([TYPE_BYTES[PKT.JPEG], payload]);
        }
        return;
      case PKT.IMAGE: {
        const id = payload.readUInt32BE(0);
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          p.resolve(Buffer.from(payload.subarray(4)));
        }
        return;
      }
    }
  }

  onEvent(e) {
    switch (e.event) {
      case 'ready':
        this.info = { width: e.width, height: e.height };
        this.emit('ready', this.info);
        break;
      case 'surface':
        this.info = { width: e.width, height: e.height };
        for (const v of this.viewers) v.ws.sendJSON({ type: 'surface', width: e.width, height: e.height });
        break;
      case 'done': {
        const p = this.pending.get(e.id);
        if (!p) break;
        this.pending.delete(e.id);
        if (e.ok) p.resolve(true);
        else p.reject(new Error(e.error || 'command failed'));
        break;
      }
      case 'fatal':
        this.exitReason = e.message;
        this.emit('fatal', e.message);
        break;
      case 'shutdown':
        this.exitReason = 'simulator shut down';
        break;
      case 'hid':
      case 'error':
        this.log(`[bridge ${this.udid.slice(0, 8)}] ${e.message}`);
        for (const v of this.viewers) v.ws.sendJSON({ type: 'notice', level: 'error', message: e.message });
        break;
    }
  }
}

export class SessionManager {
  constructor(opts) {
    this.opts = opts;
    this.sessions = new Map();
  }

  peek(udid, display = 'main') {
    const s = this.sessions.get(`${udid}:${display}`);
    return s && !s.closed && !s.closing ? s : null;
  }

  /** Returns a running session for a booted device, starting one if needed. */
  async get(device, display = 'main') {
    if (!['main', 'carplay'].includes(display)) throw new Error('Unknown display');
    const key = `${device.udid}:${display}`;
    let s = this.peek(device.udid, display);
    if (!s) {
      s = new BridgeSession(device, this.opts, display);
      this.sessions.set(key, s);
      s.on('exit', (reason) => {
        if (this.sessions.get(key) === s) this.sessions.delete(key);
        this.opts.onExit?.(s, reason);
      });
      const ready = (async () => {
        if (display === 'carplay') {
          s.screenID = carPlayScreenID(await simctl(['io', device.udid, 'enumerate'], { timeout: 10_000 }));
          await simctl(['io', device.udid, 'screenConfig', `--display=${s.screenID}`, 'power', 'on'], { timeout: 10_000 });
        }
        return s.start();
      })();
      s.ready = ready;
      ready.catch(() => { if (this.sessions.get(key) === s) this.sessions.delete(key); });
    }
    await s.ready;
    return s;
  }

  closeAll() {
    for (const s of this.sessions.values()) s.close('server stopping');
  }
}
