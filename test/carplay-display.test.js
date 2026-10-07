import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carPlayScreenID, SessionManager } from '../lib/bridge.js';

const screens = `Port:
    Class: DisplayAdapter
    Connected Screens:
    (2) TVOut:
        Screen ID: 2
        Screen Type: TVOut
    (3) Wireless:
        Screen ID: 3
        Screen Type: CarPlay
    (1) LCD:
        Screen ID: 1
        Screen Type: Integrated

Port:
    Class: Audio
`;

test('CarPlay screen is selected by screen type, never another external display', () => {
  assert.equal(carPlayScreenID(screens), 3);
  assert.throws(() => carPlayScreenID(screens.replace('CarPlay', 'TVOut')), /No unique connected CarPlay/);
  assert.throws(() => carPlayScreenID(screens.replace('Screen ID: 3', 'Screen ID: 0')), /No unique connected CarPlay/);
  assert.throws(() => carPlayScreenID(screens.replace('Screen Type: CarPlay', 'Screen Type: CarPlay\n    (4) Other:\n        Screen ID: 4\n        Screen Type: CarPlay')), /No unique connected CarPlay/);
});

test('display-specific sessions are independently addressed', () => {
  const manager = new SessionManager({});
  const main = { closed: false, closing: false };
  const carplay = { closed: false, closing: false };
  manager.sessions.set('device:main', main);
  manager.sessions.set('device:carplay', carplay);
  assert.equal(manager.peek('device'), main);
  assert.equal(manager.peek('device', 'carplay'), carplay);
  carplay.closed = true;
  assert.equal(manager.peek('device', 'carplay'), null);
  assert.equal(manager.peek('device'), main);
});
