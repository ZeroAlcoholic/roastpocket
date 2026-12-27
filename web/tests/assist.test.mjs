// A roaster who never taps: the app must still record every batch (a charge at once, a drop
// when its suggestion runs out; both at the detected moment, marked automatic). 不是 must
// still throw a drop suggestion away, and 撤回 an automatic charge for good.
import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateSession } from '../src/simulate.js';
import { RoastStateMachine, extractBatches } from '../src/roast.js';

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const { LiveAssist } = await import('../src/assist.js');

function run({ dismiss = false, undoFirstCharge = false } = {}) {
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
      const ok = !!roast.record(type, { pressMs: tMs, confirmMs: now, utcMs: 0, note });
      if (ok) notes.push(`${type}:${note}@${Math.round(tMs / 1000)}/${now / 1000}`);
      assist.syncRoast();
      return ok;
    }
  });
  // The probe keeps reading after the last drop (the session is still open), long enough
  // for the last suggestion to run out.
  let undone = false;
  const readings = simulateSession();
  const last = readings[readings.length - 1];
  for (let k = 0; k < 150; k++) readings.push({ tempC: last.tempC });
  readings.forEach((r, k) => {
    now = k * 1000;
    assist.onSample({ tMs: now, status: r.tempC === null ? 'timeout' : 'ok', tempC: r.tempC });
    if (dismiss && assist.pending) assist.dropSuggestion(assist.pending);
    // 撤回 right after the first automatic charge, while the reading is still plunging.
    if (undoFirstCharge && notes.length === 1 && roast.live && !undone) {
      undone = true;
      const target = roast.lastEvent;
      roast.record('undo', { pressMs: now, confirmMs: now + 500, utcMs: 0 });
      assist.onUndo(target);
      assist.syncRoast();
    }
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

test('a charge is recorded within seconds of the beans going in, not when a suggestion runs out', () => {
  const { notes } = run();
  const charges = notes.filter((n) => n.startsWith('charge:'));
  assert.equal(charges.length, 3);
  for (const n of charges) {
    const [at, seen] = n.split('@')[1].split('/').map(Number);
    assert.ok(seen - at <= 10, `charge at ${at} s recorded at ${seen} s`);
  }
});

test('不是 (dismiss) still throws a drop suggestion away: that drop is not recorded', () => {
  const { roast } = run({ dismiss: true });
  const batches = extractBatches(roast.events);
  assert.equal(batches.length, 1, 'the first charge is recorded; without its drop no second batch starts');
  assert.equal(batches[0].drop, null);
});

test('撤回 of an automatic charge: the same fall does not record it again; the next batch is recorded', () => {
  const { roast, notes } = run({ undoFirstCharge: true });
  const batches = extractBatches(roast.events);
  assert.equal(batches.length, 2, notes.join(' | '));
  const first = Number(notes[0].split('@')[1].split('/')[0]);
  for (const b of batches) assert.ok(b.charge.press_ms / 1000 > first + 300, 'no batch starts from the fall that was taken back');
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

test('撤回 steps back: an automatic charge is still undoable after the bean set on top of it is taken back', async () => {
  const { RoastStateMachine: M } = await import('../src/roast.js');
  const m = new M();
  m.record('charge', { pressMs: 0, confirmMs: 2000, utcMs: 0, note: 'auto-unconfirmed:plunge' });
  m.record('bean', { pressMs: 60000, confirmMs: 60000, utcMs: 0, beanId: 'B', beanName: 'B' });
  assert.ok(m.record('undo', { pressMs: 62000, confirmMs: 62000, utcMs: 0 }), 'bean taken back');
  assert.equal(m.live, true);
  assert.ok(m.record('undo', { pressMs: 300000, confirmMs: 300000, utcMs: 0 }), 'then the automatic charge, minutes later');
  assert.equal(m.live, false);
  assert.equal(extractBatches(m.events).length, 0);
  // The other side: a tapped charge under a knob note keeps its 10 s limit, and a charge
  // taken back does not reopen the batch before it.
  const t = new M();
  t.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  t.record('heat', { pressMs: 30000, confirmMs: 30000, utcMs: 0, value: 80 });
  assert.ok(t.record('undo', { pressMs: 31000, confirmMs: 31000, utcMs: 0 }));
  assert.equal(t.record('undo', { pressMs: 32000, confirmMs: 32000, utcMs: 0 }), null, 'tapped charge is past its 10 s');
  const d = new M();
  d.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  d.record('drop', { pressMs: 600000, confirmMs: 700000, utcMs: 0, note: 'auto-unconfirmed:trend-break' });
  d.record('charge', { pressMs: 800000, confirmMs: 802000, utcMs: 0, note: 'auto-unconfirmed:plunge' });
  assert.ok(d.record('undo', { pressMs: 803000, confirmMs: 803000, utcMs: 0 }));
  assert.equal(d.record('undo', { pressMs: 804000, confirmMs: 804000, utcMs: 0 }), null, 'the earlier batch stays closed');
});
