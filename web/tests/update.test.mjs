import test from 'node:test';
import assert from 'node:assert/strict';
import { watchUpdate } from '../src/update.js';

function fakeSw(controller) {
  const sw = { controller, fire: null, addEventListener: (type, fn) => { if (type === 'controllerchange') sw.fire = fn; } };
  return sw;
}

test('a new worker reloads an idle page at once', () => {
  const calls = [];
  const sw = fakeSw({});
  watchUpdate({ sw, isBusy: () => false, reload: () => calls.push('reload'), notify: (t) => calls.push(t) });
  sw.fire();
  assert.deepEqual(calls, ['reload']);
});

test('during a session: no reload, one note; the reload comes when the session is over', () => {
  let busy = true; const calls = [];
  const sw = fakeSw({});
  const apply = watchUpdate({ sw, isBusy: () => busy, reload: () => calls.push('reload'), notify: () => calls.push('note') });
  sw.fire();
  apply();
  assert.deepEqual(calls, ['note']);
  busy = false;
  apply();
  apply();
  assert.deepEqual(calls, ['note', 'reload']);
});

test('no update waiting: apply does nothing; the first install is not an update', () => {
  const calls = [];
  const sw = fakeSw(null);
  const apply = watchUpdate({ sw, isBusy: () => false, reload: () => calls.push('reload'), notify: () => {} });
  apply();
  sw.fire();
  apply();
  assert.deepEqual(calls, []);
  sw.fire();
  assert.deepEqual(calls, ['reload']);
});
