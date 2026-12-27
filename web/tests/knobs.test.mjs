// What a charge does to the logged knob settings. Both sides: what it sets, what it leaves.
import test from 'node:test';
import assert from 'node:assert/strict';

test('every charge shuts the logged damper and puts the burner at its starting setting', async () => {
  const { RoastStateMachine, extractBatches, CHARGE_KNOBS } = await import('../src/roast.js');
  const { currentKnobs, knobMarks } = await import('../src/knobs.js');
  const r = new RoastStateMachine();
  const rec = (type, ms, value = null, note = '') => assert.ok(r.record(type, { pressMs: ms, confirmMs: ms + 1000, utcMs: 0, value, note }), `${type} recorded`);
  assert.deepEqual(currentKnobs(r.events), { heat: null, air: null }, 'nothing before the first charge');
  rec('charge', 10000);
  assert.deepEqual(currentKnobs(r.events), { heat: CHARGE_KNOBS.heat, air: CHARGE_KNOBS.air });
  rec('air', 200000, 60);
  rec('heat', 400000, 50);
  assert.deepEqual(currentKnobs(r.events), { heat: 50, air: 60 }, 'what the roaster notes stays until the next charge');
  rec('drop', 600000);
  rec('air', 610000, 100);
  rec('heat', 611000, 0);
  rec('charge', 800000);
  assert.deepEqual(currentKnobs(r.events), { heat: 70, air: 0 }, 'damper opened and burner off between batches: both back at the charge');
  assert.deepEqual(extractBatches(r.events).map((b) => b.startKnobs), [{ heat: 70, air: 0 }, { heat: 70, air: 0 }]);
  assert.deepEqual(knobMarks(r.events).filter((m) => m.auto).map((m) => `${m.kind}${m.value}@${m.tMs}`), ['heat70@10000', 'air0@10000', 'heat70@800000', 'air0@800000']);
  // Taken back with its charge: no marks of their own to step over.
  rec('undo', 801000);
  assert.deepEqual(currentKnobs(r.events), { heat: 0, air: 100 });
});

test('charge settings: a burner setting noted for the next batch is kept; one noted at the charge moment is not overwritten', async () => {
  const { RoastStateMachine } = await import('../src/roast.js');
  const { currentKnobs, knobMarks } = await import('../src/knobs.js');
  const r = new RoastStateMachine();
  const rec = (type, pressMs, confirmMs, value = null, note = '') => assert.ok(r.record(type, { pressMs, confirmMs, utcMs: 0, value, note }), `${type} recorded`);
  rec('heat', 5000, 5000, 85);
  rec('air', 6000, 6000, 40);
  rec('charge', 60000, 61000);
  assert.deepEqual(currentKnobs(r.events), { heat: 85, air: 0 }, 'burner chosen in preheat stays; the damper is shut');
  rec('drop', 700000, 701000);
  // An automatic charge is recorded seconds after its moment: the knob noted in between
  // comes first in the list and is later in time.
  rec('heat', 901000, 901000, 80);
  rec('air', 901500, 901500, 20);
  rec('charge', 900000, 903000, null, 'auto-unconfirmed:plunge');
  assert.deepEqual(currentKnobs(r.events), { heat: 80, air: 20 });
  const times = knobMarks(r.events).map((m) => m.tMs);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'marks in time order');
});

test('charge reminder: says what the charge set, goes away by itself, and a new one replaces the old', async () => {
  const { ChargeRemind, chargeRemindText, REMIND_MS } = await import('../src/chargeremind.js');
  assert.equal(chargeRemindText({ heat: 70, air: 0 }), '風門歸 0 · 開火 70');
  assert.equal(chargeRemindText({ heat: 85, air: 20 }), '風門 20 · 開火 85');
  assert.equal(chargeRemindText({ heat: null, air: null }), '');
  const cls = new Set(['hidden']);
  const el = { textContent: '', classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } };
  const timers = [];
  const r = new ChargeRemind(el, { setTimer: (fn, ms) => { timers.push({ fn, ms, on: true }); return timers.length - 1; }, clearTimer: (id) => { timers[id].on = false; } });
  r.show('風門歸 0 · 開火 70');
  assert.equal(cls.has('hidden'), false);
  assert.equal(timers[0].ms, REMIND_MS);
  r.show('again');
  assert.equal(timers[0].on, false, 'the first timer cannot hide the second message');
  timers[1].fn();
  assert.equal(cls.has('hidden'), true, 'gone without a tap');
  r.show('');
  assert.equal(cls.has('hidden'), true, 'nothing to say: nothing shown');
});

test('charge reminder: with the default timers it hides by itself (timers that refuse a foreign receiver, as in a browser)', async () => {
  const { ChargeRemind } = await import('../src/chargeremind.js');
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  // A browser's setTimeout throws "Illegal invocation" when called as a method of anything but window.
  globalThis.setTimeout = function (fn, ms) { if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation'); return real.set(fn, ms); };
  globalThis.clearTimeout = function (id) { if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation'); return real.clear(id); };
  try {
    const cls = new Set(['hidden']);
    const r = new ChargeRemind({ textContent: '', classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } });
    r.show('x', 20);
    assert.equal(cls.has('hidden'), false);
    await new Promise((res) => real.set(res, 80));
    assert.equal(cls.has('hidden'), true);
    r.show('y', 5000);
    r.hide();
  } finally {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test('charge settings: a burner setting noted after the drop moment counts for the next batch even when the automatic drop is recorded later', async () => {
  const { RoastStateMachine } = await import('../src/roast.js');
  const { currentKnobs } = await import('../src/knobs.js');
  const r = new RoastStateMachine();
  const rec = (type, pressMs, confirmMs, value = null, note = '') => assert.ok(r.record(type, { pressMs, confirmMs, utcMs: 0, value, note }), `${type} recorded`);
  rec('charge', 30000, 31000);
  rec('heat', 500000, 500000, 50);
  rec('heat', 730000, 730000, 85);
  rec('drop', 700000, 790000, null, 'auto-unconfirmed:sag');
  rec('charge', 850000, 853000, null, 'auto-unconfirmed:plunge');
  assert.deepEqual(currentKnobs(r.events), { heat: 85, air: 0 });
  // The other side: a setting from inside the roast is not carried over.
  const q = new RoastStateMachine();
  const rq = (type, pressMs, confirmMs, value = null) => assert.ok(q.record(type, { pressMs, confirmMs, utcMs: 0, value }));
  rq('charge', 30000, 31000);
  rq('heat', 500000, 500000, 50);
  rq('drop', 700000, 701000);
  rq('charge', 850000, 851000);
  assert.deepEqual(currentKnobs(q.events), { heat: 70, air: 0 });
});

test('knob bar: the same value again is noted between batches (a choice for the next charge), not during a roast', async () => {
  const { KnobBar } = await import('../src/knobs.js');
  const node = () => ({ dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, style: {}, querySelector: () => node(), querySelectorAll: () => [], addEventListener() {}, textContent: '' });
  const el = { ...node(), ownerDocument: null };
  const sets = [];
  const bar = new KnobBar(el, (kind, value) => sets.push(`${kind}${value}`), () => 0);
  const events = [{ event: 'heat', value: 85, press_ms: 1000, confirm_ms: 1000 }];
  bar.update(events, true, true);
  bar.stage('heat', 85); bar.flush(10);
  assert.deepEqual(sets, [], 'during a roast: nothing new to say');
  bar.update(events, true, false);
  bar.stage('heat', 85); bar.flush(20);
  assert.deepEqual(sets, ['heat85']);
});
