// Forgotten taps must not switch anything off (field finding: taps are often forgotten).
// Every rule here is tested both ways: the estimate when the tap is missing, the tap when
// it is there.
import test from 'node:test';
import assert from 'node:assert/strict';

import { autoCrack } from '../src/hints.js';
import { buildChartModel } from '../src/roastview.js';
import { heroSubline } from '../src/hud.js';
import { RoastStateMachine, extractBatches } from '../src/roast.js';
import { liveCalibRows } from '../src/calib.js';

const ramp = (n) => Array.from({ length: n }, (_, k) => ({ slot: k, tMs: k * 1000, status: 'ok', tempC: 100 + 0.25 * k }));

test('untapped first crack: the first reading after TP at the probe crack temperature; none without TP', () => {
  const s = ramp(500);
  assert.deepEqual(autoCrack(s, { tpMs: 10000, fcC: 185 }), { tMs: 340000, tempC: 185 });
  assert.equal(autoCrack(s, { tpMs: null, fcC: 185 }), null);
  assert.equal(autoCrack(s, { tpMs: 10000, fcC: 300 }), null, 'not reached yet');
  // A failed reading is never the crack.
  const gap = s.map((r) => (r.tMs === 340000 ? { ...r, status: 'timeout', tempC: null } : r));
  assert.equal(autoCrack(gap, { tpMs: 10000, fcC: 185 }).tMs, 341000);
});

test('chart: estimated first crack is labelled ≈ and drives the phases; a tap replaces it', () => {
  const base = { samples: ramp(500), ror: [], nowMs: 400000, chargeMs: 0, tp: { tMs: 10000, tempC: 102.5 }, dryEndAuto: { tMs: 200000, tempC: 150 } };
  const est = buildChartModel({ ...base, fcAuto: { tMs: 340000, tempC: 185 } });
  assert.ok(est.events.some((e) => e.key === 'fc' && e.label === '一爆≈ 5:40'));
  assert.equal(est.phases.length, 3, 'drying, Maillard, development');
  const tapped = buildChartModel({ ...base, fcMs: 330000, fcAuto: { tMs: 340000, tempC: 185 } });
  assert.deepEqual(tapped.events.filter((e) => e.key === 'fc').map((e) => e.label), ['一爆 5:30']);
  assert.equal(buildChartModel(base).phases.length, 2, 'no crack yet: two phases');
});

test('time since first crack: ≈ when estimated, plain when tapped', () => {
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, ambientText: '', sinceFcSec: 75, fcApprox: true }), '一爆後≈ 01:15');
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, ambientText: '', sinceFcSec: 75 }), '一爆後 01:15');
});

test('flow highlight moves past an estimated mark instead of pointing back at it', async () => {
  const { renderStepper } = await import('../src/livepanel.js');
  const el = { dataset: {}, innerHTML: '' };
  const st = { sessionOpen: true, live: true, charged: true, tpSec: 80, dryEndSec: null, dryEndAuto: null, fcSec: null, fcAuto: null, dropped: false, nowSec: 300 };
  assert.equal(renderStepper(el, st), 'yellow');
  assert.equal(renderStepper(el, { ...st, dryEndAuto: 280 }), 'crack', 'yellow estimated: first crack is next');
  assert.equal(renderStepper(el, { ...st, dryEndAuto: 280, fcAuto: 500 }), 'drop', 'crack estimated: drop is next');
  assert.equal(renderStepper(el, { ...st, dryEndSec: 280 }), 'crack');
});

test('bean named after the charge: the batch takes it; undo takes it back; before any batch it is refused', () => {
  const m = new RoastStateMachine();
  assert.equal(m.record('bean', { pressMs: 0, confirmMs: 0, utcMs: 0, beanId: 'b1', beanName: '巴西' }), null, 'no batch yet');
  m.record('charge', { pressMs: 1000, confirmMs: 1900, utcMs: 0, beanId: '', beanName: '臨時豆', inG: 400 });
  m.record('drop', { pressMs: 600000, confirmMs: 600900, utcMs: 0 });
  assert.ok(m.record('bean', { pressMs: 620000, confirmMs: 620000, utcMs: 0, beanId: 'b1', beanName: '巴西', inG: 380 }));
  let b = extractBatches(m.events)[0];
  assert.deepEqual([b.beanId, b.beanName, b.inG], ['b1', '巴西', 380]);
  assert.ok(b.drop, 'the drop stays');
  m.record('undo', { pressMs: 625000, confirmMs: 625000, utcMs: 0 });
  b = extractBatches(m.events)[0];
  assert.deepEqual([b.beanName, b.inG], ['臨時豆', 400]);
  assert.ok(b.drop, 'undo took back the bean, not the drop');
});

test('calibration row follows a bean named later (same drop, new name)', () => {
  const prof = () => ({ charge: { tempC: 200 }, fc: { tempC: 185, source: 'marked' }, drop: { tempC: 208 } });
  const b = (name) => ({ batch: 1, beanName: name, charge: { press_ms: 0 }, drop: { press_ms: 600000 } });
  let cache = liveCalibRows([b('臨時豆')], new Map(), prof);
  cache = liveCalibRows([b('巴西')], cache, prof);
  assert.equal(cache.get(1).row.bean_name, '巴西');
});

test('summary card offers 補記豆款 only when asked to', async () => {
  const { renderSummary } = await import('../src/livepanel.js');
  const { simulateRoast } = await import('../src/simulate.js');
  const { computeProfile } = await import('../src/profile.js');
  const { samples, truth } = simulateRoast({ seed: 5 });
  const p = computeProfile(samples, { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 });
  const mk = () => ({ innerHTML: '', classList: { add() {}, remove() {} }, querySelector: () => ({}) });
  const a = mk();
  renderSummary(a, p, { title: 't', onNameBean: () => {} });
  assert.match(a.innerHTML, /補記豆款/);
  const b = mk();
  renderSummary(b, p, { title: 't' });
  assert.doesNotMatch(b.innerHTML, /補記豆款/);
});

test('bean chosen or not, as the summary decides 補記豆款 or 改豆款', async () => {
  const { batchHasBean } = await import('../src/beantag.js');
  assert.equal(batchHasBean({ beanId: '', beanName: '臨時豆' }), false);
  assert.equal(batchHasBean({ beanId: '', beanName: '' }), false);
  assert.equal(batchHasBean({ beanId: 'b1', beanName: '巴西' }), true);
  assert.equal(batchHasBean({ beanId: '', beanName: '巴西' }), true, 'a bean kept by name only');
});

test('shown hint does not flip back and forth on threshold noise (A→B→A within the hold)', async () => {
  const { hint, holdHint, HOLD_MS } = await import('../src/hints.js');
  const { simulateRoast } = await import('../src/simulate.js');
  const { olsRorSeries } = await import('../src/ror.js');
  for (const style of ['classic', 'crash', 'flick', 'stall']) for (let seed = 1; seed <= 6; seed++) {
    const { samples, truth } = simulateRoast({ style, seed, noiseC: 0.4 });
    const ror = olsRorSeries(samples);
    const c = truth.chargeSec * 1000;
    let st = null;
    const shown = [];
    for (const s of samples) {
      if (s.tMs < c || s.tMs > truth.dropSec * 1000 || s.status !== 'ok') continue;
      const fc = s.tMs >= truth.fcSec * 1000 ? truth.fcSec * 1000 : null;
      const h = hint({ nowMs: s.tMs, btC: s.tempC, ror: ror.filter((p) => p.tMs <= s.tMs && p.tMs > s.tMs - 200000), tp: s.tMs > truth.tpSec * 1000 + 5000 ? { tMs: truth.tpSec * 1000 } : null, chargeMs: c, yellowMs: null, crackMs: fc, fcC: 198, dryC: 150, targetDropC: 212 });
      st = holdHint(st, h, s.tMs, `${fc}`);
      const k = st ? st.key : null;
      if (!shown.length || shown[shown.length - 1].k !== k) shown.push({ k, t: s.tMs });
    }
    for (let i = 2; i < shown.length; i++) {
      const flip = shown[i].k !== null && shown[i].k === shown[i - 2].k && shown[i - 1].k !== null && shown[i].t - shown[i - 2].t < HOLD_MS;
      assert.ok(!flip, `${style}#${seed}: ${shown.slice(i - 2, i + 1).map((x) => `${x.k}@${x.t / 1000}`).join(' ')}`);
    }
  }
});
