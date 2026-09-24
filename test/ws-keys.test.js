import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocketConnection } from '../lib/ws.js';
import { usageForKeyName, usageForModifier, CODE_TO_USAGE } from '../lib/keys.js';

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.written = [];
    this.writableLength = 0;
    this.destroyed = false;
  }
  setNoDelay() {}
  cork() {}
  uncork() {}
  write(b) {
    this.written.push(Buffer.from(b));
    return true;
  }
  end() {}
  destroy() {
    this.destroyed = true;
  }
}

function clientFrame(opcode, payload, fin = true) {
  const mask = Buffer.from([1, 2, 3, 4]);
  const body = Buffer.from(payload);
  const masked = Buffer.from(body.map((b, i) => b ^ mask[i & 3]));
  const len = body.length;
  const head = len < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len]) : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126]), Buffer.from([len >> 8, len & 0xff])]);
  return Buffer.concat([head, mask, masked]);
}

test('parses masked, fragmented and split client frames', () => {
  const sock = new FakeSocket();
  const ws = new WebSocketConnection(sock, Buffer.alloc(0));
  const got = [];
  ws.on('message', (m, binary) => got.push([binary, String(m)]));
  const long = 'x'.repeat(300);
  const frames = Buffer.concat([clientFrame(0x1, '{"a":1}'), clientFrame(0x1, 'hel', false), clientFrame(0x0, 'lo'), clientFrame(0x2, long)]);
  // Deliver in awkward pieces to exercise buffering.
  for (let i = 0; i < frames.length; i += 7) sock.emit('data', frames.subarray(i, i + 7));
  assert.deepEqual(got, [[false, '{"a":1}'], [false, 'hello'], [true, long]]);
  ws.finish();
});

test('answers ping with pong and writes correct length headers', () => {
  const sock = new FakeSocket();
  const ws = new WebSocketConnection(sock, Buffer.alloc(0));
  sock.emit('data', clientFrame(0x9, 'hi'));
  assert.equal(sock.written[0][0], 0x8a);
  ws.sendParts([Buffer.from([3]), Buffer.alloc(70000)]);
  const header = sock.written.at(-3);
  assert.equal(header[1], 127);
  assert.equal(Number(header.readBigUInt64BE(2)), 70001);
  ws.finish();
});

test('key names and browser codes map to HID usages', () => {
  assert.equal(usageForKeyName('Enter'), 0x28);
  assert.equal(usageForKeyName('return'), 0x28);
  assert.equal(usageForKeyName('a'), 0x04);
  assert.equal(usageForKeyName('Z'), 0x1d);
  assert.equal(usageForKeyName('0'), 0x27);
  assert.equal(usageForKeyName('F5'), 0x3e);
  assert.equal(usageForKeyName('up'), 0x52);
  assert.equal(usageForKeyName('nope'), null);
  assert.equal(usageForModifier('cmd'), 0xe3);
  assert.equal(usageForModifier('ctrl'), 0xe0);
  assert.equal(CODE_TO_USAGE.KeyV, 0x19);
  assert.equal(CODE_TO_USAGE.ShiftLeft, 0xe1);
});
