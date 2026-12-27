// Detection, profile metrics and simulator tests. Each gate has both sides:
// cases it must catch and cases it must leave alone.
import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateRoast, scenarioMatrix } from '../src/simulate.js';
import { detectEvents, EventDetector, checkTop, btBreak, sagDrop } from '../src/detect.js';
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

// --- Plunge test for CHARGE: needs no history, survives lost readings and link holes ---
import { plungeCharge, PLUNGE } from '../src/detect.js';

// A drum on a level, then beans in at chargeSec: the reading falls fallRate °C/s.
// lost: seconds whose reading is missing.
function plungeCurve({ levelSec = 3, level = 200, fallRate = 3, fallSec = 12, lost = [] } = {}) {
  const times = [];
  const temps = [];
  for (let s = 0; s <= levelSec + fallSec; s++) {
    times.push(s * 1000);
    temps.push(lost.includes(s) ? null : level - Math.max(0, s - levelSec) * fallRate);
  }
  return { times, temps, chargeMs: levelSec * 1000 };
}
const firstPlunge = ({ times, temps }) => {
  for (let i = 0; i < times.length; i++) {
    const p = plungeCharge(times, temps, i);
    if (p) return { ...p, seenMs: times[i] };
  }
  return null;
};

test('plunge: a charge is found within seconds with almost no history, at the last reading on the level', () => {
  for (const levelSec of [0, 1, 3, 40]) {
    const c = plungeCurve({ levelSec });
    const p = firstPlunge(c);
    assert.ok(p, `history ${levelSec} s`);
    assert.equal(p.tMs, c.chargeMs);
    assert.equal(p.approx, false);
    assert.ok(p.seenMs - c.chargeMs <= 3000, `seen ${p.seenMs - c.chargeMs} ms after`);
  }
});

test('plunge: lost readings during the fall delay it by the lost time at most', () => {
  for (const lost of [[4], [5], [4, 5], [5, 6]]) {
    const c = plungeCurve({ lost });
    const p = firstPlunge(c);
    assert.ok(p, `lost ${lost}`);
    assert.equal(p.tMs, c.chargeMs);
    assert.ok(p.seenMs - c.chargeMs <= 3000 + lost.length * 1000, `lost ${lost}: seen ${p.seenMs - c.chargeMs} ms after`);
  }
});

test('plunge: a link hole over the charge moment still gives a charge, timed inside the hole and marked approximate', () => {
  for (const [from, to] of [[2, 8], [1, 12], [3, 6]]) {
    const lost = [];
    for (let s = from; s <= to; s++) lost.push(s);
    const c = plungeCurve({ levelSec: 3, fallSec: 25, lost });
    const p = firstPlunge(c);
    assert.ok(p, `hole ${from}-${to}`);
    assert.equal(p.approx, true);
    assert.ok(p.tMs >= (from - 1) * 1000 && p.tMs <= (to + 1) * 1000, `hole ${from}-${to}: ${p.tMs}`);
    assert.equal(p.tempC, 200, 'the level before the hole is the charge temperature');
  }
});

test('plunge: not a charge - one low reading, a slow fall, a level that only steps down once', () => {
  const none = (temps, why) => {
    const times = temps.map((_, k) => k * 1000);
    for (let i = 0; i < temps.length; i++) assert.equal(plungeCharge(times, temps, i), null, `${why} at ${i}`);
  };
  none([200, 200, 200, 188, 200, 200, 200], 'single low reading');
  none([200, 200, 188, 188, 188, 188], 'one step down, then level');
  none([200, 200, 197, 194, 200, 200, 200], 'two low readings that come back');
  none([200, null, null, null, null, 196, 195, 194, 200, 200], 'lower after a hole, two steps down, back up');
  // An emptied drum or a roaster switched off: a long way down, never fast.
  none(Array.from({ length: 80 }, (_, k) => 210 - k * (PLUNGE.rateCPerS * 0.7)), 'slow fall');
  none([200, 200.4, 199.7, 200.3, 199.6, 200.2, 199.8], 'noise on a level');
  none([200, null, null, null, null, null, 196, 196, 196], 'lower after a hole but not falling');
});

test('plunge: the slow start of a fall hidden in lost readings does not hide the charge', () => {
  // Readings lost while the fall starts: the step over them is an average below the fast rate.
  const times = [0, 1000, 4000, 5000, 6000, 7000, 8000];
  const temps = [200, 200, 197.2, 193, 189, 185, 181];
  let hit = null;
  for (let i = 0; i < times.length && !hit; i++) hit = plungeCharge(times, temps, i);
  assert.ok(hit);
  assert.equal(hit.tMs, 1000);
  // A hole the reading comes out of clearly lower, by less than a fast fall over its length.
  const t2 = [0, 1000, 6000, 7000, 8000, 9000];
  const c2 = [200, 200, 197, 194, 191, 188];
  let hit2 = null;
  for (let i = 0; i < t2.length && !hit2; i++) hit2 = plungeCharge(t2, c2, i);
  assert.ok(hit2 && hit2.approx && hit2.tMs >= 1000 && hit2.tMs <= 6000);
});

test('plunge: the middle of a fall is not a second charge (the knee is where the level ends)', () => {
  // Falling fast, one slow step, fast again: the only knee is the first one.
  const temps = [200, 200, 197, 194, 191, 188, 187.4, 184.4, 181.4, 178.4, 175.4, 172.4];
  const times = temps.map((_, k) => k * 1000);
  const hits = new Set();
  for (let i = 0; i < temps.length; i++) { const p = plungeCharge(times, temps, i); if (p) hits.add(p.tMs); }
  assert.deepEqual([...hits], [1000]);
});

test('detector: a charge 10 s after the session opens, and one right after a 30 s link hole, are found on time', () => {
  for (const sc of MATRIX.slice(0, 12)) {
    const { samples, truth } = simulateRoast(sc);
    const chargeMs = truth.chargeSec * 1000;
    const late = samples.filter((s) => s.tMs >= chargeMs - 10000);
    const a = detectEvents(late).charge;
    assert.ok(a && Math.abs(a.tMs - chargeMs) <= 3000 && a.atMs - chargeMs <= 8000, `${sc.id}: short history`);
    const holed = samples.map((s) => (s.tMs >= chargeMs - 40000 && s.tMs < chargeMs - 10000 ? { ...s, status: 'no_device', tempC: null } : s));
    const b = detectEvents(holed).charge;
    assert.ok(b && Math.abs(b.tMs - chargeMs) <= 3000 && b.atMs - chargeMs <= 8000, `${sc.id}: after a link hole`);
  }
});

// ---- DROP on a drum that cools slowly: the reading climbs on, turns and sinks a degree or two.
// 1 Hz curve: rises riseCPerS until the drop, keeps rising for lagSec, then sinks sinkCPerS.
function slowDrop({ preSec = 120, postSec = 60, riseCPerS = 0.15, lagSec = 5, sinkCPerS = 0.08, noise = 0, lose = () => false } = {}) {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const times = [];
  const temps = [];
  for (let s = 0; s <= preSec + postSec; s++) {
    const x = s - preSec;
    const top = 190 + riseCPerS * (preSec + lagSec);
    const c = x <= lagSec ? 190 + riseCPerS * s : top - sinkCPerS * (x - lagSec);
    times.push(s * 1000);
    temps.push(lose(s) ? null : Math.round((c + (rnd() - 0.5) * 2 * noise) * 10) / 10);
  }
  return { times, temps, dropMs: preSec * 1000 };
}
const firstSag = (c) => { for (let i = 0; i < c.times.length; i++) { const k = sagDrop(c.times, c.temps, i); if (k >= 0) return { seenMs: c.times[i], tMs: c.times[k] }; } return null; };

test('sag: a drop that only takes a degree off the reading is found, placed near the turn', () => {
  for (const c of [slowDrop(), slowDrop({ sinkCPerS: 0.05, postSec: 90 }), slowDrop({ noise: 0.2 }), slowDrop({ riseCPerS: 0.02 })]) {
    const hit = firstSag(c);
    assert.ok(hit, 'found');
    assert.ok(hit.seenMs > c.dropMs && hit.seenMs - c.dropMs <= 40000, `seen ${(hit.seenMs - c.dropMs) / 1000} s after`);
    assert.ok(Math.abs(hit.tMs - c.dropMs) <= 12000, `placed ${(hit.tMs - c.dropMs) / 1000} s off`);
  }
});

test('sag: lost readings and a link hole over the turn do not hide the drop; little history is enough', () => {
  const thin = firstSag(slowDrop({ lose: (s) => s % 3 === 0 }));
  assert.ok(thin, 'every third reading lost');
  const hole = slowDrop({ lose: (s) => s >= 115 && s < 130 });
  const h = firstSag(hole);
  assert.ok(h && h.seenMs - hole.dropMs <= 40000, 'hole over the turn');
  const short = slowDrop({ preSec: 12 });
  assert.ok(firstSag(short), '12 s of readings before the drop');
});

test('sag: not a drop — a roast that flattens, a level noisy reading, a short dip, a steady rise', () => {
  const never = (c, why) => assert.equal(firstSag(c), null, why);
  never(slowDrop({ sinkCPerS: 0, postSec: 300 }), 'flattens and stays level');
  never(slowDrop({ sinkCPerS: -0.03, postSec: 300 }), 'slows down but keeps rising');
  never(slowDrop({ riseCPerS: 0, sinkCPerS: 0, postSec: 600, noise: 1 }), 'level, scattered by a degree');
  never(slowDrop({ riseCPerS: 0.1, sinkCPerS: -0.1, postSec: 300, noise: 0.6 }), 'steady noisy rise');
  // Half a degree down and back: within what a burner change does with beans in.
  const dip = slowDrop({ sinkCPerS: 0, postSec: 120 });
  for (let k = 140; k < 150; k++) dip.temps[k] -= 0.5;
  never(dip, 'half a degree down for ten seconds');
});

test('detector: slow-cooling drops are suggested in every scenario, and never before the drop', () => {
  for (const noiseC of [0.15, 0.4]) {
    for (const sc of MATRIX.filter((s) => s.postDrop === 'fall')) {
      const { samples, truth } = simulateRoast({ ...sc, noiseC, postDropFallC: 4, postDropTauSec: 40 });
      const ev = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
      assert.ok(ev.drop, `${sc.id} noise ${noiseC}: no drop`);
      assert.ok(Math.abs(ev.drop.tMs / 1000 - truth.dropSec) <= 8, `${sc.id} noise ${noiseC}: drop off ${ev.drop.tMs / 1000 - truth.dropSec}`);
    }
  }
});

test('sag: on a long fall the drop stays where it was found; once the turn is out of view nothing is reported', () => {
  const c = slowDrop({ postSec: 300 });
  const placed = [];
  let lastSeen = 0;
  for (let i = 0; i < c.times.length; i++) {
    const k = sagDrop(c.times, c.temps, i);
    if (k >= 0) { placed.push(c.times[k]); lastSeen = c.times[i]; }
  }
  assert.ok(placed.length > 5);
  for (const p of placed) assert.ok(Math.abs(p - c.dropMs) <= 12000, `placed ${(p - c.dropMs) / 1000} s off`);
  assert.ok(lastSeen - c.dropMs <= 60000, `still reported ${(lastSeen - c.dropMs) / 1000} s after the drop`);
});
