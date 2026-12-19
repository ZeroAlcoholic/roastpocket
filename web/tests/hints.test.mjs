// Live hints and personal calibration, tested both ways on simulated roasts of each shape:
// a shape hint must appear on the curve that has the shape and never on a clean one.
import test from 'node:test';
import assert from 'node:assert/strict';

import { hint, holdHint, HOLD_MS } from '../src/hints.js';
import { personalCalib, rowFromProfile, MIN_MARKED } from '../src/calib.js';
import { simulateRoast } from '../src/simulate.js';
import { olsRorSeries } from '../src/ror.js';
import { computeProfile, FC_EST_C } from '../src/profile.js';

// Every second of the roast: the hint keys seen (with their first time from charge).
function hintsOver(style, { tapFc = true, targetDropC = null, fcC = 198, seed = 7 } = {}) {
  const { samples, truth } = simulateRoast({ style, seed });
  const ror = olsRorSeries(samples);
  const chargeMs = truth.chargeSec * 1000;
  const tp = { tMs: truth.tpSec * 1000 };
  const seen = new Map();
  for (const s of samples) {
    if (s.tMs < chargeMs || s.tMs > truth.dropSec * 1000 || s.status !== 'ok') continue;
    const h = hint({
      nowMs: s.tMs, btC: s.tempC, ror: ror.filter((p) => p.tMs <= s.tMs), tp: s.tMs >= tp.tMs + 5000 ? tp : null,
      chargeMs, yellowMs: null, crackMs: tapFc && s.tMs >= truth.fcSec * 1000 ? truth.fcSec * 1000 : null,
      fcC, dryC: 150, targetDropC
    });
    if (h && !seen.has(h.key)) seen.set(h.key, { sec: (s.tMs - chargeMs) / 1000, text: h.text });
  }
  return { seen, truth };
}

test('clean curve: only the time hints (yellow and first crack coming), never a shape hint', () => {
  const { seen, truth } = hintsOver('classic');
  for (const k of ['crash', 'flick', 'stall', 'bump']) assert.ok(!seen.has(k), `${k} on a clean curve: ${JSON.stringify([...seen])}`);
  assert.ok(seen.has('dry'), 'near yellow');
  const fc = seen.get('fcSoon');
  assert.ok(fc, 'first crack coming');
  const fcRel = truth.fcSec - truth.chargeSec;
  assert.ok(fc.sec >= fcRel - 75 && fc.sec < fcRel, `first crack hint ${fc.sec} s, crack at ${fcRel} s`);
  assert.ok(fc.text.length <= 10 && /^一爆約 \d+ 秒$/.test(fc.text), fc.text);
});

test('each shape gets its hint: crash, flick, stall, RoR rising before first crack', () => {
  assert.ok(hintsOver('crash').seen.has('crash'));
  assert.ok(hintsOver('flick').seen.has('flick'));
  assert.ok(hintsOver('stall').seen.has('stall'));
  assert.ok(hintsOver('midbump').seen.has('bump'));
});

// The rules themselves need a first-crack time; the app passes the tapped crack or, when it
// was forgotten, its estimate (hints.js autoCrack, forgiving.test.mjs).
test('shape hints after first crack need a first-crack time; with none they stay silent', () => {
  const { seen } = hintsOver('crash', { tapFc: false });
  assert.ok(!seen.has('crash') && !seen.has('flick') && !seen.has('stall'));
});

test('drop temperature: shown after first crack at target − 1 °C; never without a target', () => {
  const { samples, truth } = simulateRoast({ style: 'classic', seed: 7 });
  const dropC = samples.filter((s) => s.status === 'ok' && s.tMs <= truth.dropSec * 1000).pop().tempC;
  const target = Math.round(dropC - 2);
  const withT = hintsOver('classic', { targetDropC: target }).seen.get('drop');
  assert.ok(withT && withT.text === `到下豆溫 ${target}°`, JSON.stringify(withT));
  assert.ok(!hintsOver('classic').seen.has('drop'));
});

test('no hint before charge, before the turning point, or without a reading', () => {
  const base = { nowMs: 100000, btC: 150, ror: [{ tMs: 100000, ror: 10 }], tp: { tMs: 60000 }, chargeMs: 0, yellowMs: null, crackMs: null, fcC: 186, dryC: 150, targetDropC: null };
  assert.ok(hint(base));
  assert.equal(hint({ ...base, chargeMs: null }), null);
  assert.equal(hint({ ...base, tp: null }), null);
  assert.equal(hint({ ...base, btC: null }), null);
  assert.equal(hint({ ...base, yellowMs: 90000, btC: 149 }), null, 'yellow tapped: no near-yellow hint');
});

test('every hint text is at most 10 characters', () => {
  for (const style of ['classic', 'crash', 'flick', 'stall', 'midbump']) {
    for (const [, v] of hintsOver(style, { targetDropC: 210 }).seen) assert.ok([...v.text].length <= 10, v.text);
  }
});

test('hold: a hint stays HOLD_MS after its condition ends; only an as urgent one replaces it meanwhile', () => {
  let st = holdHint(null, { key: 'crash', text: 'a' }, 1000);
  assert.equal(holdHint(st, null, 1000 + HOLD_MS - 1).key, 'crash');
  assert.equal(holdHint(st, null, 1000 + HOLD_MS), null);
  assert.equal(holdHint(st, { key: 'toDrop', text: 'b' }, 2000).key, 'crash', 'less urgent waits');
  assert.equal(holdHint(st, { key: 'toDrop', text: 'b' }, 1000 + HOLD_MS).key, 'toDrop', 'after the hold it shows');
  assert.equal(holdHint(st, { key: 'drop', text: '到下豆溫' }, 2000).key, 'drop', 'drop temperature never waits');
  assert.equal(holdHint(holdHint(null, { key: 'drop', text: 'd' }, 0), { key: 'crash', text: 'a' }, 1000).key, 'drop', 'and is not pushed out');
  // Noise around a threshold: 一爆約 60 秒 does not fall back to 準備降火 and return.
  const fs = holdHint(null, { key: 'fcSoon', text: '一爆約 60 秒' }, 0);
  assert.equal(holdHint(fs, { key: 'cutHeat', text: '準備降火' }, 1000).key, 'fcSoon');
  assert.equal(holdHint(fs, { key: 'fcSoon', text: '一爆約 50 秒' }, 1000).text, '一爆約 50 秒', 'same hint updates');
  st = holdHint(st, { key: 'flick', text: 'c' }, 2000);
  assert.equal(st.key, 'flick', 'as urgent replaces');
  // A tap (new stage) ends the hold at once.
  const fc = holdHint(null, { key: 'fcSoon', text: '一爆約 50 秒' }, 1000, 'pre');
  assert.equal(holdHint(fc, null, 2000, 'pre').key, 'fcSoon');
  assert.equal(holdHint(fc, null, 2000, 'afterFc'), null);
});

const row = (fc, flags = '', bean = 'X', drop = 208, batch = 1) => ({ batch, bean_name: bean, fc_c: fc, drop_c: drop, shape_flags: flags });

test('calibration: first crack from this probe taps once there are enough; default before', () => {
  assert.equal(personalCalib([]).fcC, FC_EST_C);
  const few = [{ sessionId: 'A', rows: [row(185), row(186)] }];
  assert.equal(personalCalib(few).fcC, FC_EST_C, `fewer than ${MIN_MARKED} taps`);
  const enough = [{ sessionId: 'A', rows: [row(186), row(183.9), row(188.2), row(182.5), row(192.9)] }];
  assert.equal(personalCalib(enough).fcC, 186);
  // Estimated cracks and drills never count.
  const mixed = [{ sessionId: 'A', rows: [row(185), row(184), row(196.1, 'flick fc_est')] }, { sessionId: 'SIM_x', rows: [row(198), row(198)] }];
  assert.equal(personalCalib(mixed).fcC, FC_EST_C);
});

test('calibration: last drop per bean is the newest batch of the newest session', () => {
  const c = personalCalib([
    { sessionId: 'new', rows: [row(185, '', '巴西', 210.8, 2), row(185, '', '巴西', 212.9, 4)] },
    { sessionId: 'old', rows: [row(185, '', '巴西', 205, 1), row(185, '', '巴拿馬', 207, 1), row(185, '', '臨時豆', 200, 2)] }
  ]);
  assert.equal(c.lastDropByBean['巴西'], 212.9);
  assert.equal(c.lastDropByBean['巴拿馬'], 207);
  assert.ok(!('臨時豆' in c.lastDropByBean), 'an unnamed bean is no target');
});

test('untapped first crack in the archive uses the probe estimate when given', () => {
  const { samples, truth } = simulateRoast({ seed: 5 });
  const ev = { chargeMs: truth.chargeSec * 1000, crackMs: null, dropMs: truth.dropSec * 1000 };
  const def = computeProfile(samples, ev);
  const own = computeProfile(samples, ev, { fcEstC: 186 });
  assert.equal(def.fc.source, `bt>=${FC_EST_C}`);
  assert.equal(own.fc.source, 'bt>=186');
  assert.ok(own.fc.sec < def.fc.sec && own.devSec > def.devSec, 'lower crack temperature: earlier crack, longer development');
  assert.deepEqual(rowFromProfile(3, 'B', own), { batch: 3, bean_name: 'B', charge_c: own.charge.tempC, fc_c: own.fc.tempC, drop_c: own.drop.tempC, shape_flags: 'fc_est' });
});

test('heat cut ahead of first crack: asked for 60-120 s before it, unless a cut is logged', () => {
  const { seen, truth } = hintsOver('classic');
  const cut = seen.get('cutHeat');
  const fcRel = truth.fcSec - truth.chargeSec;
  // The time is the current RoR held, so a RoR that keeps easing off brings it early;
  // never inside the last minute (that is the first-crack countdown).
  assert.ok(cut && cut.sec >= fcRel - 180 && cut.sec < fcRel - 60, `cut hint at ${cut && cut.sec}, crack ${fcRel}`);
  const base = { nowMs: 100000, btC: 170, ror: [{ tMs: 100000, ror: 10 }], tp: { tMs: 60000 }, chargeMs: 0, yellowMs: 50000, crackMs: null, fcC: 186, dryC: 150, targetDropC: null };
  assert.equal(hint(base).key, 'cutHeat', '16 °C at 10 °C/min = 96 s');
  assert.notEqual((hint({ ...base, heatCutSince: () => true }) || {}).key, 'cutHeat');
  assert.equal(hint({ ...base, btC: 160 }), null, '156 s ahead: too early');
});

test('distance to drop after first crack, then the drop itself', () => {
  const base = { nowMs: 600000, ror: [{ tMs: 600000, ror: 8 }], tp: { tMs: 60000 }, chargeMs: 0, yellowMs: 300000, crackMs: 520000, fcC: 186, dryC: 150 };
  assert.equal(hint({ ...base, btC: 201.2, targetDropC: 208 }).text, '距下豆 7°');
  assert.equal(hint({ ...base, btC: 207.2, targetDropC: 208 }).text, '到下豆溫 208°');
  assert.equal(hint({ ...base, btC: 201.2, targetDropC: null }), null);
});

test('heat cut detection from the knob log, both ways', async () => {
  const { heatCutAfter } = await import('../src/knobs.js');
  const ev = (id, ms, v) => ({ id, batch: 1, event: 'heat', press_ms: ms, confirm_ms: ms, value: v, note: '' });
  assert.equal(heatCutAfter([ev(1, 1000, 85), ev(2, 5000, 90)], 2000), false, 'raised, not cut');
  assert.equal(heatCutAfter([ev(1, 1000, 85), ev(2, 5000, 75)], 2000), true);
  assert.equal(heatCutAfter([ev(1, 1000, 85), ev(2, 1500, 75)], 2000), false, 'cut before the window');
  assert.equal(heatCutAfter([], 0), false);
});

test('calibration: last charge temperature per bean for the charge target line', () => {
  const c = personalCalib([{ sessionId: 'a', rows: [{ batch: 2, bean_name: '巴西', charge_c: 200.3 }, { batch: 1, bean_name: '巴西', charge_c: 204.2 }] }]);
  assert.equal(c.lastChargeByBean['巴西'], 200.3);
  assert.equal(personalCalib([]).lastChargeByBean['巴西'], undefined);
});

test('session calibration rows follow the events: a drop taken back stops counting, a kept one is not recomputed', async () => {
  const { liveCalibRows } = await import('../src/calib.js');
  const b = (batch, dropMs) => ({ batch, beanName: '巴西', charge: { press_ms: 0 }, drop: dropMs === null ? null : { press_ms: dropMs } });
  let calls = 0;
  const prof = () => { calls++; return { charge: { tempC: 200 }, fc: { tempC: 185, source: 'marked' }, drop: { tempC: 200 } }; };
  let cache = liveCalibRows([b(1, 600000), b(2, 300000)], new Map(), prof);
  assert.equal(cache.size, 2);
  // Batch 2's drop was a mistake and is taken back: its 200 °C drop is no target any more.
  cache = liveCalibRows([b(1, 600000), b(2, null)], cache, prof);
  assert.deepEqual([...cache.keys()], [1]);
  assert.equal(calls, 2, 'batch 1 kept, not recomputed');
  // Dropped again later: a new row from the new drop.
  cache = liveCalibRows([b(1, 600000), b(2, 700000)], cache, prof);
  assert.equal(calls, 3);
  assert.equal(cache.get(2).dropMs, 700000);
});
