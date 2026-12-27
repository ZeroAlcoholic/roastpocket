// Virtual roaster + fault injection: the whole intake path (bytes -> parser -> plausibility
// guard -> detector -> profile) under sensor, wire and link faults. Both sides of every gate.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RoasterPlant, FaultyEl600, virtualRoast, replyBytes, FAULT_PROFILES } from '../src/plant.js';
import { parseReply } from '../src/modbus.js';
import { PlausibilityGuard } from '../src/plausibility.js';
import { detectEvents } from '../src/detect.js';
import { computeProfile } from '../src/profile.js';
import { currentKnobs, stepKnob, knobMarks, snapKnob } from '../src/knobs.js';
import { olsRorSeries } from '../src/ror.js';

const guarded = (samples) => {
  const g = new PlausibilityGuard();
  return samples.map((s) => g.check(s));
};

test('guard: single EMI spikes are rejected, real quench and confirmed steps are kept', () => {
  const g = new PlausibilityGuard();
  const seq = [200, 200.1, 120.0, 200.2, 200.1, 500, 200.0];
  const out = seq.map((t, k) => g.check({ status: 'ok', tempC: t, tMs: k * 1000 }).status);
  assert.deepEqual(out, ['ok', 'ok', 'spike', 'ok', 'ok', 'range', 'ok']);
  // Charge quench: ~10 °C/s falls must pass untouched.
  const g2 = new PlausibilityGuard();
  const quench = [200, 199, 190, 180, 171, 163, 156, 150];
  assert.ok(quench.every((t, k) => g2.check({ status: 'ok', tempC: t, tMs: k * 1000 }).status === 'ok'));
  // A real level step (e.g. probe re-seated) is accepted once the next reading confirms it.
  const g3 = new PlausibilityGuard();
  const step = [150, 150.1, 160.2, 160.3, 160.4];
  assert.deepEqual(step.map((t, k) => g3.check({ status: 'ok', tempC: t, tMs: k * 1000 }).status), ['ok', 'ok', 'spike', 'ok', 'ok']);
});

test('guard: frozen sensor is reported only when hot and unchanged for 45 s', () => {
  const g = new PlausibilityGuard();
  for (let k = 0; k < 50; k++) g.check({ status: 'ok', tempC: 180.4, tMs: k * 1000 });
  assert.equal(g.frozen, true);
  g.check({ status: 'ok', tempC: 180.5, tMs: 51000 });
  assert.equal(g.frozen, false);
  const cold = new PlausibilityGuard();
  for (let k = 0; k < 80; k++) cold.check({ status: 'ok', tempC: 24.0, tMs: k * 1000 });
  assert.equal(cold.frozen, false, 'a cold idle machine is allowed to read a constant value');
});

test('virtual EL600 wire faults never reach the data as numbers: corrupt frames fail CRC/format', () => {
  const el = new FaultyEl600('loose', 3);
  let bad = 0;
  let ok = 0;
  for (let k = 0; k < 3000; k++) {
    const r = el.poll(180);
    if (r.disconnected) continue;
    const p = parseReply(r.bytes);
    if (p.status === 'ok') { ok++; assert.ok(Math.abs(p.tempC - 180) < 0.11, `wrong value ${p.tempC} slipped through`); } else bad++;
  }
  assert.ok(bad > 0 && ok > 2500);
  assert.equal(parseReply(replyBytes(1987)).tempC, 198.7);
  assert.throws(() => new FaultyEl600('nope'), /unknown fault profile/);
});

test('plant responds to the knobs: more heat raises RoR, more air lowers drum heat', () => {
  const rorAfter = (heat) => {
    const p = new RoasterPlant();
    for (let k = 0; k < 120; k++) p.step();
    p.charge();
    for (let k = 0; k < 240; k++) p.step();
    p.setKnobs({ heat });
    const a = p.tb;
    for (let k = 0; k < 60; k++) p.step();
    return p.tb - a;
  };
  assert.ok(rorAfter(100) > rorAfter(60) + 1 && rorAfter(60) > rorAfter(20) + 1);
  const air = (v) => { const p = new RoasterPlant(); p.setKnobs({ heat: 80, air: v }); for (let k = 0; k < 400; k++) p.step(); return p.te; };
  assert.ok(air(100) < air(0));
});

test('knob helpers: heat steps 5, air steps 10, both clamp to 0-100; unknown position asks; undo respected', () => {
  assert.equal(stepKnob('heat', 80, 1), 85);
  assert.equal(stepKnob('heat', 100, 1), 100);
  assert.equal(stepKnob('heat', 0, -1), 0);
  assert.equal(stepKnob('air', 40, 1), 50);
  assert.equal(stepKnob('air', 0, -1), 0);
  assert.equal(stepKnob('air', null, 1), null);
  assert.equal(snapKnob('heat', 83), 85);
  assert.equal(snapKnob('air', 34), 30);
  assert.equal(snapKnob('air', 140), 100);
  assert.throws(() => snapKnob('gas', 1), /unknown knob/);
  const ev = [
    { id: 1, event: 'heat', value: 3, press_ms: 1000 },
    { id: 2, event: 'heat', value: 4, press_ms: 2000 },
    { id: 3, event: 'undo', press_ms: 3000 },
    { id: 4, event: 'air', value: 2, press_ms: 4000 }
  ];
  assert.deepEqual(currentKnobs(ev), { heat: 3, air: 2 });
  assert.deepEqual(knobMarks(ev).map((k) => `${k.kind}${k.value}`), ['heat3', 'air2']);
});

// The fault matrix. Tolerances widen only where the fault physically removes information
// (a link outage over the event itself), and that case is reported, not hidden.
test('fault matrix: CHARGE/DROP/TP survive every fault profile; no early drop, no false charge', () => {
  const rows = [];
  for (const profile of Object.keys(FAULT_PROFILES)) {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      for (const emptyProbeC of [-60, 0]) {
        const { samples, truth } = virtualRoast({ profile, seed, emptyProbeC });
        const clean = guarded(samples);
        const ev = detectEvents(clean, { fcMs: truth.fcSec * 1000 });
        const nearGap = (sec) => samples.slice(Math.max(0, sec - 3), sec + 8).some((s) => s.status !== 'ok');
        assert.ok(ev.charge, `${profile}/${seed}: no charge`);
        const dc = ev.charge.tMs / 1000 - truth.chargeSec;
        assert.ok(Math.abs(dc) <= (nearGap(truth.chargeSec) ? 8 : 3), `${profile}/${seed}: charge off ${dc}`);
        if (ev.drop) {
          const dd = ev.drop.tMs / 1000 - truth.dropSec;
          assert.ok(dd >= -5, `${profile}/${seed}/${emptyProbeC}: early drop ${dd}`);
          assert.ok(dd <= (nearGap(truth.dropSec) ? 12 : 5), `${profile}/${seed}/${emptyProbeC}: late drop ${dd}`);
        }
        rows.push({ profile, emptyProbeC, drop: !!ev.drop });
        const p = computeProfile(clean, { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 });
        const trueTp = Math.min(...samples.slice(truth.chargeSec, truth.chargeSec + 240).map((s) => s.trueC));
        assert.ok(Math.abs(p.tp.tempC - trueTp) <= (profile === 'drift' ? 6 : 2), `${profile}/${seed}: TP ${p.tp.tempC} vs ${trueTp.toFixed(1)}`);
        assert.ok(Number.isFinite(p.dtrPct) && Number.isFinite(p.auc));
      }
    }
  }
  // Probe that falls after DROP: drop must still be found in the large majority of faulty runs.
  // Probe that reads drum air after DROP: only "never early" is required (asserted above);
  // temperature alone cannot place that drop, so the human tap stays the record.
  for (const profile of Object.keys(FAULT_PROFILES)) {
    const r = rows.filter((x) => x.profile === profile && x.emptyProbeC < 0);
    assert.ok(r.filter((x) => x.drop).length >= r.length * 0.8, `${profile}: drop found in ${r.filter((x) => x.drop).length}/${r.length}`);
  }
});

test('EMI spikes without the guard would fake a drop; with the guard they do not', () => {
  let rawEarly = 0;
  let guardedEarly = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { samples, truth } = virtualRoast({ profile: 'emi', seed });
    const early = (ss) => {
      const ev = detectEvents(ss, { fcMs: truth.fcSec * 1000 });
      return ev.drop && ev.drop.tMs / 1000 < truth.dropSec - 5 ? 1 : 0;
    };
    rawEarly += early(samples);
    guardedEarly += early(guarded(samples));
  }
  assert.equal(guardedEarly, 0);
  assert.ok(rawEarly >= guardedEarly, 'guard must never make it worse');
});

test('RoR stays finite and never bridges a fault gap', () => {
  const { samples } = virtualRoast({ profile: 'chaos', seed: 9 });
  const ror = olsRorSeries(guarded(samples));
  for (let i = 0; i < ror.length; i++) {
    if (ror[i].ror !== null) assert.ok(Number.isFinite(ror[i].ror) && Math.abs(ror[i].ror) < 400);
  }
});

test('double-tap guard: knob note right after another mark is kept, same-type repeat is not', async () => {
  const { RoastStateMachine } = await import('../src/roast.js');
  const r = new RoastStateMachine();
  const rec = (type, ms, value = null) => r.record(type, { pressMs: ms, confirmMs: ms, utcMs: 0, value });
  assert.ok(r.record('charge', { pressMs: 0, confirmMs: 2000, utcMs: 0 }));
  assert.ok(rec('yellow', 60000));
  assert.ok(rec('heat', 60200, 2), 'heat right after a mark must be kept');
  assert.ok(rec('air', 60300, 3), 'air right after heat must be kept');
  assert.ok(!rec('air', 60400, 4), 'a second air within 450 ms is a double tap');
  assert.ok(rec('crack', 60500), 'a mark right after a knob note is kept');
});

test('drill resume: a recovered virtual roaster continues near the last reading (no false step)', () => {
  const p = new RoasterPlant();
  p.resume(165, true);
  const first = p.step();
  assert.ok(Math.abs(first - 165) < 1, `first reading after resume ${first.toFixed(1)}`);
  const idle = new RoasterPlant();
  idle.resume(180, false);
  assert.ok(Math.abs(idle.step() - 180) < 3);
});

test('double-tap guard is symmetric: a crack right after a knob note is kept', async () => {
  const { RoastStateMachine } = await import('../src/roast.js');
  const r = new RoastStateMachine();
  const rec = (type, ms, value = null) => r.record(type, { pressMs: ms, confirmMs: ms, utcMs: 0, value });
  assert.ok(r.record('charge', { pressMs: 0, confirmMs: 2000, utcMs: 0 }));
  assert.ok(rec('heat', 60000, 2));
  assert.ok(rec('yellow', 60300), 'a mark 300 ms after a heat note must be kept');
  assert.ok(rec('crack', 120000));
  assert.ok(!r.record('drop', { pressMs: 119000, confirmMs: 120300, utcMs: 0 }), 'two non-knob marks keep the guard');
});

test('knob notes between batches belong to the next batch; .alog starts it with them', async () => {
  const { RoastStateMachine, extractBatches } = await import('../src/roast.js');
  const { buildAlog } = await import('../src/alog.js');
  const r = new RoastStateMachine();
  const rec = (type, ms, value = null) => r.record(type, { pressMs: ms - (['charge', 'drop'].includes(type) ? 1000 : 0), confirmMs: ms, utcMs: 0, value });
  assert.ok(rec('heat', 5000, 3));
  assert.ok(rec('charge', 100000));
  assert.ok(rec('heat', 300000, 2));
  assert.ok(rec('drop', 600000));
  assert.ok(rec('heat', 700000, 4));
  assert.ok(rec('air', 701000, 2));
  assert.ok(rec('charge', 800000));
  const [b1, b2] = extractBatches(r.events);
  assert.deepEqual(b1.adjustments.map((e) => `${e.event}${e.value}`), ['heat2'], 'batch 1 keeps only its own in-roast change');
  assert.deepEqual(b1.startKnobs, { heat: 3, air: 0 }, 'burner as noted in preheat; the damper is shut at every charge');
  assert.deepEqual(b2.adjustments, []);
  assert.deepEqual(b2.startKnobs, { heat: 4, air: 0 });
  const samples = [];
  for (let s = 0; s <= 900; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', raw257: 1500, tempC: 150 });
  const alog = buildAlog(b2, samples, { sessionId: 'T' });
  assert.match(alog, /'specialeventsStrings': \['風門 0（入豆時）', '火力 4（入豆時）'\]/);
  const alog1 = buildAlog(b1, samples, { sessionId: 'T' });
  assert.match(alog1, /'specialeventsStrings': \['風門 0（入豆時）', '火力 3（入豆時）', '火力 2'\]/, 'nothing from after the drop is clamped onto batch 1');
});

test('knob bar: undo cancels a change that is still grouping (nothing recorded)', async () => {
  const { KnobBar } = await import('../src/knobs.js');
  const sets = [];
  const bar = Object.create(KnobBar.prototype);
  let pings = 0;
  Object.assign(bar, { onSet: (k, v) => sets.push(`${k}${v}`), now: () => 0, cur: { heat: 3, air: 2 }, pending: {}, render() {}, onPending: () => { pings++; } });
  bar.stage('heat', 80, 30);
  assert.equal(bar.hasPending(), true, 'undo button must be enabled while grouping');
  assert.equal(bar.cancelPending(), true);
  assert.equal(bar.hasPending(), false);
  assert.equal(pings, 2, 'UI is told when grouping starts and when it is cancelled');
  assert.equal(bar.cancelPending(), false, 'nothing left: the undo goes to the roast');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sets, []);
  bar.stage('heat', 80, 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sets, ['heat80'], 'without undo the change is recorded');
  bar.stage('air', 100, 10);
  bar.stage('air', 0, 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sets, ['heat80', 'air0'], 'a full swing in one grouping is one event with the final value');
});

test('detector: after a dismissed charge suggestion the real charge is still found', async () => {
  const { EventDetector } = await import('../src/detect.js');
  const { simulateRoast } = await import('../src/simulate.js');
  const a = simulateRoast({ totalSec: 600, seed: 3 });
  const b = simulateRoast({ totalSec: 600, seed: 4 });
  const run = (forget) => {
    const d = new EventDetector();
    let first = null;
    for (const s of a.samples) {
      const f = d.push(s).find((x) => x.type === 'charge');
      if (f) { first = f; break; }
    }
    assert.ok(first);
    if (forget) d.forget('charge');
    const off = first.atMs + 1000;
    let second = null;
    for (const s of b.samples) {
      const f = d.push({ ...s, tMs: s.tMs + off }).find((x) => x.type === 'charge');
      if (f && !second) second = f;
    }
    return second ? (second.tMs - off) / 1000 - b.truth.chargeSec : null;
  };
  const dt = run(true);
  assert.ok(dt !== null && Math.abs(dt) <= 3, `real charge found after forget (${dt})`);
  assert.equal(run(false), null, 'without forget the detector stays stuck (the bug this guards)');
});

test('knob bar: flush records a grouped change at once; a held slider records nothing until release', async () => {
  const { KnobBar } = await import('../src/knobs.js');
  const sets = [];
  let pings = 0;
  const bar = Object.create(KnobBar.prototype);
  Object.assign(bar, { onSet: (k, v) => sets.push(`${k}${v}`), now: () => 0, cur: { heat: 80, air: 40 }, pending: {}, render() {}, onPending: () => { pings++; } });
  bar.flush();
  assert.equal(pings, 0, 'nothing pending: flush is silent');
  const stamps = [];
  bar.onSet = (k, v, press, confirm) => { sets.push(`${k}${v}`); stamps.push([press, confirm]); };
  bar.now = () => 1000;
  bar.stage('heat', 70);
  bar.flush(900);
  assert.deepEqual(sets, ['heat70'], 'flushed before the next mark, not 600 ms later');
  assert.deepEqual(stamps[0], [900, 900], 'confirmed at the mark\'s own time, never after it');
  assert.equal(bar.hasPending(), false);
  bar.stage('air', 60, null);
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(sets, ['heat70'], 'thumb still down: nothing recorded');
  bar.stage('air', 70, 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sets, ['heat70', 'air70'], 'release records the final value once');
});

test('.alog: knob changes recorded out of touch order are exported in time order', async () => {
  const { buildAlog } = await import('../src/alog.js');
  const batch = {
    batch: 1, beanName: 'x', inG: 0, yellow: null, crack: null, startKnobs: null,
    charge: { press_ms: 10000, utc_ms: 0, note: '' },
    drop: { press_ms: 200000 },
    adjustments: [
      { event: 'heat', value: 80, press_ms: 60500 },
      { event: 'air', value: 40, press_ms: 60000 }
    ]
  };
  const samples = [];
  for (let s = 0; s <= 220; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', raw257: 1500, tempC: 150 });
  const alog = buildAlog(batch, samples, { sessionId: 'S' });
  const idx = alog.match(/'specialevents': \[([^\]]*)\]/)[1].split(',').map(Number);
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  assert.match(alog, /'specialeventsStrings': \['風門 40', '火力 80'\]/);
});

test('flushed knob change and the mark that triggered it are both recorded', async () => {
  const { RoastStateMachine } = await import('../src/roast.js');
  const r = new RoastStateMachine();
  assert.ok(r.record('charge', { pressMs: 0, confirmMs: 2000, utcMs: 0 }));
  // crack tapped at 60 000; the heat change grouped since 59 850 is flushed at that time
  assert.ok(r.record('heat', { pressMs: 59850, confirmMs: 60000, utcMs: 0, value: 75 }));
  assert.ok(r.record('crack', { pressMs: 60000, confirmMs: 60000, utcMs: 0 }));
  assert.deepEqual(r.events.map((e) => e.event), ['charge', 'heat', 'crack']);
  // Same instant with sub-ms times (performance.now() is fractional in the browser).
  const r2 = new RoastStateMachine();
  assert.ok(r2.record('charge', { pressMs: 0, confirmMs: 2000, utcMs: 0 }));
  assert.ok(r2.record('heat', { pressMs: 59850.2, confirmMs: 60000.6, utcMs: 0, value: 75 }));
  assert.ok(r2.record('crack', { pressMs: 60000.6, confirmMs: 60000.6, utcMs: 0 }), 'crack at the same instant as the flushed knob change');
  assert.ok(!r2.record('yellow', { pressMs: 59000.2, confirmMs: 59999.4, utcMs: 0 }), 'a mark truly earlier than the last one is still refused');
});

test('knob bar: closing the picker settles a value a held slider was showing; a closed picker with nothing held records nothing', async () => {
  const { KnobBar } = await import('../src/knobs.js');
  const sets = [];
  const bar = Object.create(KnobBar.prototype);
  const pick = { classList: { add() {} } };
  Object.assign(bar, { onSet: (k, v) => sets.push(`${k}${v}`), now: () => 0, cur: { heat: 80, air: 40 }, pending: {}, pick, open: 'air', render() {}, onPending() {} });
  bar.closePicker();
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(sets, [], 'nothing held: closing records nothing');
  bar.open = 'air';
  bar.stage('air', 60, null);
  bar.closePicker();
  assert.equal(bar.open, null);
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(sets, ['air60'], 'held value is recorded once the picker closes');
});
