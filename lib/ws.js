// Minimal RFC 6455 WebSocket server side: enough for binary video out and JSON input in,
// with direct access to the socket's buffered bytes for latency-aware frame dropping.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 32 * 1024 * 1024;

export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WebSocketConnection(socket, head);
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.open = true;
    this.buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.parse();
    });
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
    this.pingTimer = setInterval(() => this.frame(0x9, Buffer.alloc(0)), 25_000);
    this.pingTimer.unref?.();
    if (this.buffer.length) setImmediate(() => this.parse());
  }

  /** Bytes queued in the kernel/user-space socket buffer: the viewer's backlog. */
  get bufferedAmount() {
    return this.socket.writableLength;
  }

  send(data) {
    if (!this.open) return;
    if (typeof data === 'string') this.frame(0x1, Buffer.from(data));
    else this.frame(0x2, data);
  }

  sendJSON(obj) {
    this.send(JSON.stringify(obj));
  }

  /** Sends a binary message assembled from parts without concatenating them first. */
  sendParts(parts) {
    if (!this.open) return;
    const len = parts.reduce((n, p) => n + p.length, 0);
    this.socket.cork();
    this.socket.write(header(0x2, len));
    for (const p of parts) this.socket.write(p);
    this.socket.uncork();
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.frame(0x8, body);
    this.socket.end();
    this.finish();
  }

  frame(opcode, payload) {
    if (!this.open || this.socket.destroyed) return;
    this.socket.cork();
    this.socket.write(header(opcode, payload.length));
    this.socket.write(payload);
    this.socket.uncork();
  }

  finish() {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.pingTimer);
    this.socket.destroy();
    this.emit('close');
  }

  parse() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (len > MAX_MESSAGE) return this.close(1009, 'message too big');
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + len) return;
      let payload = this.buffer.subarray(offset, offset + len);
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buffer = this.buffer.subarray(offset + len);
      this.handleFrame(fin, opcode, payload);
      if (!this.open) return;
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) return this.close();
    if (opcode === 0x9) return this.frame(0xa, payload);
    if (opcode === 0xa) return;
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (!fin) return;
      const whole = Buffer.concat(this.fragments);
      this.fragments = [];
      return this.deliver(this.fragmentOpcode, whole);
    }
    if (!fin) {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      return;
    }
    this.deliver(opcode, payload);
  }

  deliver(opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'), false);
    else if (opcode === 0x2) this.emit('message', payload, true);
  }
}

function header(opcode, len) {
  if (len < 126) return Buffer.from([0x80 | opcode, len]);
  if (len < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x80 | opcode;
    h[1] = 126;
    h.writeUInt16BE(len, 2);
    return h;
  }
  const h = Buffer.alloc(10);
  h[0] = 0x80 | opcode;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(len), 2);
  return h;
}
