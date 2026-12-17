// Detection, profile metrics and simulator tests. Each gate has both sides:
// cases it must catch and cases it must leave alone.
import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateRoast, scenarioMatrix } from '../src/simulate.js';
import { detectEvents, EventDetector, checkTop, btBreak } from '../src/detect.js';
import { computeProfile, wcrcScore, weightLossPct, compareToReference } from '../src/profile.js';
import { olsRorSeries } from '../src/ror.js';
import { computeOlsRor } from '../src/roast.js';

const MATRIX = scenarioMatrix();
const truthEvents = (t) => ({ chargeMs: t.chargeSec * 1000, crackMs: t.fcSec * 1000, dropMs: t.dropSec * 1000 });

test('simulator covers 6-18 min and every scenario hits its first-crack and turning-point targets', () => {
  const mins = new Set(MATRIX.map((s) => s.totalSec / 60));
  for (const m of [6, 8, 10, 12, 14, 16, 18]) assert.ok(mins.has(m), `missing ${m} min`);
  for (const sc of MATRIX) {
    const { samples, truth } = simulateRoast(sc);
    const fc = samples.find((s) => s.tMs >= truth.fcSec * 1000);
    assert.ok(Math.abs(fc.tempC - 198) <= 0.8, `${sc.id} FC temp ${fc.tempC}`);
    assert.ok(truth.tpSec - truth.chargeSec >= 45 && truth.tpSec - truth.chargeSec <= 110, `${sc.id} TP time`);
    assert.ok(truth.tpC >= 65 && truth.tpC <= 120, `${sc.id} TP temp ${truth.tpC}`);
  }
});

test('Artisan checkTop/btBreak port: fires on a sharp fall, ignores a steady rise and gaps', () => {
  assert.equal(checkTop(-0.67, 0.5, 0.78, 200, 200.1, 200, 195, 188, 180), true);
  assert.equal(checkTop(-0.67, 0.5, 0.78, 100, 101, 102, 103, 104, 105), false);
  const rise = Array.from({ length: 20 }, (_, k) => 150 + k * 0.2);
  for (let i = 5; i < rise.length; i++) assert.equal(btBreak(rise, i, 'drop'), 0);
  const fall = [200, 200.1, 200, 200.1, 200, 199.9, 194, 186, 178, 171];
  assert.ok(fall.some((_, i) => btBreak(fall, i, 'charge') > 0));
  const gapped = [...fall];
  gapped[7] = null;
  for (let i = 5; i < gapped.length; i++) assert.equal(btBreak(gapped, i, 'charge'), 0, `gap must void test at ${i}`);
});

test('CHARGE and DROP detection: every scenario, nominal and noisy, within tolerance', () => {
  for (const noiseC of [0.15, 0.4, 0.6]) {
    for (const sc of MATRIX) {
      const { samples, truth } = simulateRoast({ ...sc, noiseC });
      const ev = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
      assert.ok(ev.charge, `${sc.id} noise ${noiseC}: no charge`);
      assert.ok(Math.abs(ev.charge.tMs / 1000 - truth.chargeSec) <= 3, `${sc.id} charge off`);
      assert.ok(ev.drop, `${sc.id} noise ${noiseC}: no drop`);
      assert.ok(Math.abs(ev.drop.tMs / 1000 - truth.dropSec) <= 5, `${sc.id} noise ${noiseC}: drop off ${ev.drop.tMs / 1000 - truth.dropSec}`);
      // The bottom of the curve is flat (RoR = 0), so TP time is ill-conditioned under noise;
      // TP temperature is the number roasters compare and must stay tight.
      const tpTol = noiseC <= 0.4 ? 10 : 15;
      assert.ok(Math.abs(ev.tp.tMs / 1000 - truth.tpSec) <= tpTol, `${sc.id} noise ${noiseC}: TP time off ${ev.tp.tMs / 1000 - truth.tpSec}`);
      assert.ok(Math.abs(ev.tp.tempC - truth.tpC) <= 1.0, `${sc.id} noise ${noiseC}: TP temp off`);
    }
  }
});

test('detection survives gaps at charge and mid-roast', () => {
  for (const gaps of [[{ startSec: -2, lenSec: 3 }], [{ startSec: 30, lenSec: 4 }, { startSec: 200, lenSec: 3 }]]) {
    for (const sc of MATRIX) {
      const { samples, truth } = simulateRoast({ ...sc, gaps });
      const ev = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
      assert.ok(ev.charge && Math.abs(ev.charge.tMs / 1000 - truth.chargeSec) <= 3, `${sc.id} charge with gaps`);
      assert.ok(ev.drop && Math.abs(ev.drop.tMs / 1000 - truth.dropSec) <= 5, `${sc.id} drop with gaps`);
    }
  }
});

test('no false CHARGE during preheat hover with burner cycling and noise', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const { samples } = simulateRoast({ seed, preheatSec: 900, totalSec: 0, postDropSec: 0, noiseC: 0.5, preheatWobbleC: 3 });
    assert.equal(detectEvents(samples).charge, null, `seed ${seed}`);
  }
});

test('no early DROP: crash, stall and flick before the real drop are not drops', () => {
  for (const sc of MATRIX) {
    const { samples, truth } = simulateRoast({ ...sc, noiseC: 0.4 });
    const ev = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
    if (ev.drop) assert.ok(ev.drop.tMs / 1000 >= truth.dropSec - 5, `${sc.id} early drop`);
  }
});

test('flat post-drop probe: detector stays silent instead of guessing', () => {
  const { samples, truth } = simulateRoast({ postDrop: 'flat' });
  const ev = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
  assert.ok(ev.charge);
  assert.equal(ev.drop, null);
});

test('empty-drum rise path catches probes that read hotter after drop, only after first crack', () => {
  const { samples, truth } = simulateRoast({ postDrop: 'rise', totalSec: 660 });
  const withFc = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
  assert.ok(withFc.drop && Math.abs(withFc.drop.tMs / 1000 - truth.dropSec) <= 5);
  assert.equal(withFc.drop.method, 'empty-drum-rise');
  const noFc = detectEvents(samples);
  assert.equal(noFc.drop, null, 'without a first-crack anchor a rise must not count as a drop');
});

test('detector re-arms for the next batch after a drop', () => {
  const a = simulateRoast({ seed: 3, postDropSec: 0 });
  const b = simulateRoast({ seed: 4, preheatSec: 150 });
  const offset = a.samples[a.samples.length - 1].tMs + 1000;
  const joined = [...a.samples, ...b.samples.map((s) => ({ ...s, tMs: s.tMs + offset }))];
  const det = new EventDetector();
  for (const s of joined) {
    if (det.chargeIdx >= 0 && det.fcMs === null) {
      const fc = det.times[det.chargeIdx] < offset ? a.truth.fcSec * 1000 : b.truth.fcSec * 1000 + offset;
      if (s.tMs >= fc) det.setFirstCrack(fc);
    }
    det.push(s);
  }
  assert.equal(det.suggestions.filter((x) => x.type === 'charge').length, 2);
});

test('OLS RoR series equals the live computeOlsRor at every sample, gaps included', () => {
  const { samples } = simulateRoast({ gaps: [{ startSec: 100, lenSec: 3 }] });
  const ser = olsRorSeries(samples);
  for (let i = 1; i < samples.length; i += 7) {
    const live = computeOlsRor(samples.slice(0, i + 1));
    if (live === null) assert.equal(ser[i].ror, null);
    else assert.ok(Math.abs(live - ser[i].ror) < 1e-6);
  }
});

test('profile metrics match ground truth on every scenario', () => {
  for (const sc of MATRIX) {
    const { samples, truth } = simulateRoast(sc);
    const p = computeProfile(samples, truthEvents(truth));
    assert.equal(p.totalSec, sc.totalSec);
    assert.ok(Math.abs(p.dtrPct - sc.dtrPct) < 0.3, `${sc.id} DTR`);
    assert.ok(Math.abs(p.tp.sec - (truth.tpSec - truth.chargeSec)) <= 8, `${sc.id} TP`);
    assert.equal(p.dryEnd.source, 'bt>=150');
    const sum = p.phases.drying.pct + p.phases.maillard.pct + p.phases.development.pct;
    assert.ok(Math.abs(sum - 100) < 0.01, `${sc.id} phases sum ${sum}`);
    assert.ok(p.auc > 0 && p.rorAtFc > 0);
  }
});

test('curve shape flags: crash, flick, stall and pre-FC RoR rise match the simulated style (both sides)', () => {
  for (const sc of MATRIX) {
    const { samples, truth } = simulateRoast(sc);
    const s = computeProfile(samples, truthEvents(truth)).shape;
    const st = sc.style;
    assert.equal(s.crash.detected, ['crash', 'crashflick', 'stall'].includes(st), `${sc.id} crash`);
    assert.equal(s.flick.detected, ['flick', 'crashflick'].includes(st), `${sc.id} flick`);
    assert.equal(s.preFcBump.detected, st === 'midbump', `${sc.id} pre-FC bump`);
    if (['classic', 'flick', 'longdry', 'midbump'].includes(st)) assert.equal(s.stall.detected, false, `${sc.id} stall`);
    if (st === 'stall' && sc.totalSec >= 540) assert.equal(s.stall.detected, true, `${sc.id} stall`);
  }
});

test('human yellow mark wins over the 150 °C threshold for DRY END', () => {
  const { samples, truth } = simulateRoast({});
  const p = computeProfile(samples, { ...truthEvents(truth), yellowMs: (truth.chargeSec + 250) * 1000 });
  assert.equal(p.dryEnd.source, 'marked');
  assert.equal(p.dryEnd.sec, 250);
});

test('incomplete batch (no drop yet) reports live numbers without inventing a drop', () => {
  const { samples, truth } = simulateRoast({});
  const cut = samples.filter((s) => s.tMs <= (truth.fcSec + 60) * 1000);
  const p = computeProfile(cut, { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000 });
  assert.equal(p.complete, false);
  assert.equal(p.drop, null);
  assert.ok(p.devSec >= 59 && p.devSec <= 61);
});

test('weight loss and WCRC 2023 roast-plan scoring bands (each edge both sides)', () => {
  assert.equal(weightLossPct(1000, 860).toFixed(1), '14.0');
  assert.equal(weightLossPct(0, 860), null);
  assert.equal(weightLossPct(800, 900), null);
  const cases = [
    ['weightLossPct', 14, 16, 3], ['weightLossPct', 14, 16.1, 2], ['weightLossPct', 14, 18, 2], ['weightLossPct', 14, 18.1, 1],
    ['weightLossPct', 14, 20, 1], ['weightLossPct', 14, 20.1, 0],
    ['tempC', 200, 200, 3], ['tempC', 200, 200.1, 2], ['tempC', 200, 204, 2], ['tempC', 200, 204.1, 1], ['tempC', 200, 192, 1], ['tempC', 200, 191.9, 0],
    ['color', 60, 63, 3], ['color', 60, 63.1, 2], ['color', 60, 54, 2], ['color', 60, 53.9, 1], ['color', 60, 69, 1], ['color', 60, 69.1, 0]
  ];
  for (const [kind, plan, act, score] of cases) assert.equal(wcrcScore(kind, plan, act).score, score, `${kind} ${plan}->${act}`);
  assert.equal(wcrcScore('tempC', null, 200), null);
  assert.throws(() => wcrcScore('agtron', 1, 2), /unknown kind/);
});

test('profile carries WCRC plan scoring when a plan is given', () => {
  const { samples, truth } = simulateRoast({});
  const p = computeProfile(samples, truthEvents(truth), { inG: 1000, outG: 860, color: 62, plan: { chargeC: 200, dropC: 214, weightLossPct: 14.5, color: 60 } });
  assert.equal(p.weightLossPct, 14);
  assert.equal(p.wcrc.weightLoss.score, 3);
  assert.equal(p.wcrc.color.score, 3);
  assert.equal(p.wcrc.max, 12);
  assert.ok(p.wcrc.total >= 0 && p.wcrc.total <= 12);
});

test('reference comparison: identical curves agree, a hotter batch shows its offset', () => {
  const { truth } = simulateRoast({});
  const ref = truth.curve.map((t, k) => ({ sec: k, tempC: t }));
  const same = compareToReference(ref, ref);
  assert.ok(same.rmseC < 1e-9);
  const hot = ref.map((p) => ({ sec: p.sec, tempC: p.tempC + 3 }));
  const d = compareToReference(hot, ref);
  assert.ok(Math.abs(d.rmseC - 3) < 1e-9 && Math.abs(d.nowDeltaC - 3) < 1e-9);
});
