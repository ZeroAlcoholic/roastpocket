// A roaster who never answers the charge/drop suggestions: the app must still record every
// batch (at the detected moment, marked automatic). 不是 must still throw a suggestion away.
import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateSession } from '../src/simulate.js';
import { RoastStateMachine, extractBatches } from '../src/roast.js';

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const { LiveAssist } = await import('../src/assist.js');

function run({ dismiss = false } = {}) {
  const roast = new RoastStateMachine();
  let now = 0;
  const notes = [];
  const el = { addEventListener: () => {}, classList: { add: () => {}, remove: () => {}, toggle: () => {} } };
  const assist = new LiveAssist({
    $: () => el,
    getSamples: () => [],
    getRoast: () => roast,
    getSession: () => ({}),
    nowMs: () => now,
    record: (type, tMs, note) => {
      // Same path as the app: a human event at the detected moment, confirmed now.
      if (roast.record(type, { pressMs: tMs, confirmMs: now, utcMs: 0, note })) notes.push(`${type}:${note}`);
      assist.syncRoast();
    }
  });
  // The probe keeps reading after the last drop (the session is still open), long enough
  // for the last suggestion to run out.
  const readings = simulateSession();
  const last = readings[readings.length - 1];
  for (let k = 0; k < 150; k++) readings.push({ tempC: last.tempC });
  readings.forEach((r, k) => {
    now = k * 1000;
    assist.onSample({ tMs: now, status: r.tempC === null ? 'timeout' : 'ok', tempC: r.tempC });
    if (dismiss && assist.pending) assist.dropSuggestion(assist.pending);
  });
  return { roast, notes };
}

test('nobody taps: every charge and drop of a 3-batch session is still recorded, marked automatic', () => {
  const { roast, notes } = run();
  const batches = extractBatches(roast.events);
  assert.equal(batches.length, 3, notes.join(' | '));
  for (const b of batches) {
    assert.ok(b.charge && b.drop, `batch ${b.batch} complete`);
    assert.match(b.charge.note, /^auto-unconfirmed:/);
    assert.ok(b.drop.press_ms > b.charge.press_ms + 5 * 60000, `batch ${b.batch} at least 5 min`);
  }
});

test('不是 (dismiss) still throws a suggestion away: nothing is recorded', () => {
  const { roast } = run({ dismiss: true });
  assert.equal(extractBatches(roast.events).length, 0);
});

test('an automatic mark stays undoable as the latest mark (nobody saw it happen); a tapped one keeps the 10 s limit', async () => {
  const { RoastStateMachine: M, UNDO_WINDOW_MS } = await import('../src/roast.js');
  const m = new M();
  m.record('charge', { pressMs: 0, confirmMs: 90000, utcMs: 0, note: 'auto-unconfirmed:trend' });
  assert.ok(m.record('undo', { pressMs: 600000, confirmMs: 600000, utcMs: 0 }), 'undo 8 min later');
  assert.equal(m.live, false);
  m.record('charge', { pressMs: 700000, confirmMs: 701000, utcMs: 0 });
  assert.equal(m.record('undo', { pressMs: 0, confirmMs: 701000 + UNDO_WINDOW_MS + 1, utcMs: 0 }), null, 'tapped mark: 10 s only');
});

test('a drop suggestion contradicted by a later crack tap is never recorded behind it', () => {
  const roast = new RoastStateMachine();
  let now = 0;
  const recorded = [];
  const el = { addEventListener: () => {}, classList: { add: () => {}, remove: () => {}, toggle: () => {} } };
  const assist = new LiveAssist({ $: () => el, getSamples: () => [], getRoast: () => roast, getSession: () => ({}), nowMs: () => now,
    record: (type, tMs, note) => { const ok = !!roast.record(type, { pressMs: tMs, confirmMs: now, utcMs: 0, note }); if (ok) recorded.push(type); assist.syncRoast(); return ok; } });
  roast.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  assist.syncRoast();
  // A false drop detection at 400 s, then the roaster taps first crack at 420 s.
  assist.pending = { type: 'drop', tMs: 400000, atMs: 400000, method: 'test' };
  now = 420000;
  roast.record('crack', { pressMs: 420000, confirmMs: 420000, utcMs: 0 });
  assist.syncRoast();
  assert.equal(assist.pending, null, 'suggestion cancelled');
  now = 600000;
  assist.onSample({ tMs: now, status: 'ok', tempC: 205 });
  assert.ok(!recorded.includes('drop'));
  assert.equal(roast.live, true);
});
