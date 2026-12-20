import test from 'node:test';
import assert from 'node:assert/strict';
import { touchSender } from '../web/touch.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let bytes = 4096;
  const { touch, reset } = touchSender(msg => sent.push(msg), () => bytes);
  return { sent, touch, reset, drain() { bytes = 0; t.mock.timers.tick(10); } };
}

test('down and first move bypass pressure, drain sends only the latest two-finger position', t => {
  const { sent, touch, drain } = setup(t);
  const down = { phase: 'began', x: 0, x2: 1 };
  const first = { phase: 'moved', x: .1, x2: .9 };
  const last = { phase: 'moved', x: .3, x2: .7 };
  touch(down);
  touch(first);
  touch({ ...first, x: .2 });
  t.mock.timers.tick(5);
  touch(last);
  assert.deepEqual(sent, [down, first]);
  drain();
  assert.deepEqual(sent, [down, first, last]);
  touch(first);
  touch(last);
  assert.equal(sent.length, 5);
});

test('release carries final position, cancels pressure retry and resets first move', t => {
  const { sent, touch, reset, drain } = setup(t);
  for (const phase of ['began', 'moved', 'moved', 'ended', 'began', 'moved', 'moved']) {
    touch({ phase, x: phase === 'ended' ? 1 : 0 });
  }
  reset();
  drain();
  assert.deepEqual(sent.map(m => m.phase), ['began', 'moved', 'ended', 'began', 'moved']);
  assert.equal(sent[2].x, 1);
});
