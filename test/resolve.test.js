import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDevice, ResolveError, filterDevices } from '../lib/resolve.js';

const dev = (udid, name, type, { booted = false, family = 'iphone', os = 'iOS 26.2' } = {}) => ({
  udid,
  name,
  slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
  state: booted ? 'Booted' : 'Shutdown',
  booted,
  family,
  deviceType: { name: type },
  runtime: { name: os },
});

const devices = [
  dev('11111111-1111-4111-8111-111111111111', 'Checkout Flow — iPhone 17', 'iPhone 17', { booted: true }),
  dev('22222222-2222-4222-8222-222222222222', 'Checkout Flow Archive', 'iPhone 17'),
  dev('33333333-3333-4333-8333-333333333333', 'iPhone 17 Pro', 'iPhone 17 Pro', { booted: true }),
  dev('44444444-4444-4444-8444-444444444444', 'iPhone 17', 'iPhone 17'),
  dev('55555555-5555-4555-8555-555555555555', 'Reader iPad QA', 'iPad Pro 13-inch (M5)', { booted: true, family: 'ipad' }),
  dev('66666666-6666-4666-8666-666666666666', 'Store iPad', 'iPad Pro 13-inch (M5)', { family: 'ipad' }),
];
const state = { aliases: { payments: '44444444-4444-4444-8444-444444444444' }, pinned: [], focus: null, recent: {} };
const name = (q, s = state, opts) => resolveDevice(q, devices, s, opts).name;
const code = (q, s = state) => {
  try {
    resolveDevice(q, devices, s);
    return 'resolved';
  } catch (err) {
    assert.ok(err instanceof ResolveError);
    return err.code;
  }
};

test('exact identifiers win', () => {
  assert.equal(name('33333333-3333-4333-8333-333333333333'), 'iPhone 17 Pro');
  assert.equal(name('payments'), 'iPhone 17');
  assert.equal(name('iphone-17-pro'), 'iPhone 17 Pro'); // slug
  assert.equal(name('iPhone 17'), 'iPhone 17'); // exact name beats booted fuzzy matches
});

test('UDID prefixes', () => {
  assert.equal(name('1111'), 'Checkout Flow — iPhone 17');
});

test('fuzzy words, with a unique booted match breaking ties', () => {
  assert.equal(name('17 pro'), 'iPhone 17 Pro');
  assert.equal(name('checkout'), 'Checkout Flow — iPhone 17');
  assert.equal(name('reader'), 'Reader iPad QA');
  assert.equal(name('ipad'), 'Reader iPad QA');
});

test('ambiguity is an error with candidates, unless first is requested', () => {
  assert.equal(code('iphone'), 'ambiguous');
  assert.equal(code('@booted'), 'ambiguous');
  assert.ok(name('iphone', state, { first: true }));
  try {
    resolveDevice('iphone', devices, state);
  } catch (err) {
    assert.ok(err.candidates.length >= 2);
  }
});

test('focus words use the focused device, else the only booted one', () => {
  assert.equal(code('@focus'), 'no_focus');
  assert.equal(name('', { ...state, focus: '55555555-5555-4555-8555-555555555555' }), 'Reader iPad QA');
  const oneBooted = devices.map((d) => ({ ...d, booted: d.name === 'iPhone 17 Pro' }));
  assert.equal(resolveDevice('@focus', oneBooted, state).name, 'iPhone 17 Pro');
});

test('no match is not_found', () => {
  assert.equal(code('pixel 9'), 'not_found');
});

test('filterDevices matches every word', () => {
  assert.equal(filterDevices('ipad booted', devices, state).length, 1);
  assert.equal(filterDevices('', devices, state).length, devices.length);
});
