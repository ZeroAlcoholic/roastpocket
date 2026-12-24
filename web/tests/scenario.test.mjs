// End-to-end roast scenarios: simulated readings + the marks a roaster taps, through the
// same code the app runs (state machine, batch extraction, profile, summary, Artisan export).
// Every scenario of the 6-18 min matrix is driven to the end, with and without second crack.
import test from 'node:test';
import assert from 'node:assert/strict';

import { simulateRoast, scenarioMatrix } from '../src/simulate.js';
import { RoastStateMachine, extractBatches, nextCrackType, HOLD_MS, CRACK2_MIN_GAP_MS } from '../src/roast.js';
import { computeProfile } from '../src/profile.js';
import { summaryKpis } from '../src/livepanel.js';
import { buildAlog } from '../src/alog.js';

const tempAt = (samples, tMs) => samples.reduce((b, s) => (s.status === 'ok' && Math.abs(s.tMs - tMs) < Math.abs(b.tMs - tMs) ? s : b)).tempC;

// Taps a roaster makes. Long-press marks are held 1 s; the crack button is tapped twice
// (first crack, then second crack) when withSecondCrack is set.
function roastIt(sc, withSecondCrack) {
  const { samples, truth } = simulateRoast(sc);
  const m = new RoastStateMachine();
  const tap = (type, sec, held = 0) => {
    const ev = m.record(type, { pressMs: sec * 1000, confirmMs: sec * 1000 + held, utcMs: 0 });
    assert.ok(ev, `${sc.id}: ${type} at ${sec}s refused`);
  };
  tap('heat', truth.chargeSec - 30);
  m.events[m.events.length - 1].value = 80;
  tap('charge', truth.chargeSec, HOLD_MS + 100);
  const yellow = samples.find((s) => s.status === 'ok' && s.tMs > truth.tpSec * 1000 && s.tempC >= 160);
  tap('yellow', yellow.tMs / 1000);
  assert.equal(nextCrackType(m), 'crack');
  tap(nextCrackType(m), truth.fcSec);
  const scSec = truth.dropSec - 20;
  if (withSecondCrack) {
    assert.equal(nextCrackType(m), 'crack2');
    tap(nextCrackType(m), scSec);
    assert.equal(nextCrackType(m), null, 'no third crack');
  }
  tap('drop', truth.dropSec, HOLD_MS + 100);
  tap('end', truth.dropSec + 40, HOLD_MS + 100);
  return { samples, truth, m, scSec };
}

for (const withSecondCrack of [false, true]) {
  test(`full roast, every scenario, ${withSecondCrack ? 'with' : 'without'} second crack: summary and Artisan export agree with the taps`, () => {
    for (const sc of scenarioMatrix()) {
      const { samples, truth, m, scSec } = roastIt(sc, withSecondCrack);
      const [b] = extractBatches(m.events);
      assert.equal(b.startKnobs.heat, 80, `${sc.id}: preheat setting carried into the batch`);
      const p = computeProfile(samples, {
        chargeMs: b.charge.press_ms,
        yellowMs: b.yellow.press_ms,
        crackMs: b.crack.press_ms,
        crack2Ms: b.crack2 ? b.crack2.press_ms : null,
        dropMs: b.drop.press_ms
      });
      // First crack to drop: time, temperature rise, share of the roast.
      const devSec = truth.dropSec - truth.fcSec;
      assert.ok(Math.abs(p.devSec - devSec) < 0.01, `${sc.id}: dev time ${p.devSec} vs ${devSec}`);
      const rise = tempAt(samples, truth.dropSec * 1000) - tempAt(samples, truth.fcSec * 1000);
      assert.ok(Math.abs(p.devDeltaC - rise) <= 0.11, `${sc.id}: dev rise ${p.devDeltaC} vs ${rise}`);
      assert.ok(p.devDeltaC > 0, `${sc.id}: beans heat up after first crack`);
      assert.ok(Math.abs(p.dtrPct - sc.dtrPct) < 0.3, `${sc.id}: DTR ${p.dtrPct} vs ${sc.dtrPct}`);

      const k = Object.fromEntries(summaryKpis(p).map(([l, v, s]) => [l, { v, s }]));
      assert.equal(k['總時間'].v, `${Math.floor(sc.totalSec / 60)}:${String(sc.totalSec % 60).padStart(2, '0')}`);
      assert.match(k['一爆→下豆'].v, /^\d+:\d\d$/);
      assert.match(k['一爆→下豆'].s, /^\+\d+\.\d° · \d+\.\d%$/, `${sc.id}: ${k['一爆→下豆'].s}`);
      assert.match(k['一爆'].s, /^\d+\.\d°$/);
      assert.match(k['下豆'].v, /^\d+\.\d°$/);
      if (withSecondCrack) {
        assert.ok(Math.abs(p.sc.sec - (scSec - truth.chargeSec)) < 0.01, `${sc.id}: second crack time`);
        assert.match(k['下豆'].s, /^二爆 \d+:\d\d \d+\.\d°$/);
      } else {
        assert.equal(p.sc, null);
        assert.equal(k['下豆'].s, '');
      }

      const alog = buildAlog(b, samples, {});
      const ti = alog.match(/'timeindex': \[([^\]]*)\]/)[1].split(',').map(Number);
      assert.ok(ti[2] > ti[0] && ti[6] > ti[2], `${sc.id}: CHARGE < FCs < DROP`);
      if (withSecondCrack) {
        assert.ok(ti[4] > ti[2] && ti[4] < ti[6], `${sc.id}: FCs < SCs < DROP`);
        assert.match(alog, /'SCs_time': /);
      } else {
        assert.equal(ti[4], 0);
        assert.doesNotMatch(alog, /'SCs_time'/);
      }
    }
  });
}

test('crack button: first crack, then second crack, never before first crack; undo and a new batch reset it', () => {
  const m = new RoastStateMachine();
  assert.equal(nextCrackType(m), null, 'not roasting');
  assert.equal(m.record('crack2', { pressMs: 1000, confirmMs: 1000, utcMs: 0 }), null, 'no batch');
  m.record('charge', { pressMs: 10000, confirmMs: 11000, utcMs: 0 });
  assert.equal(m.record('crack2', { pressMs: 20000, confirmMs: 20000, utcMs: 0 }), null, 'second crack before first');
  assert.ok(m.record('crack', { pressMs: 500000, confirmMs: 500000, utcMs: 0 }));
  assert.ok(m.record('crack2', { pressMs: 600000, confirmMs: 600000, utcMs: 0 }));
  assert.equal(m.record('crack2', { pressMs: 610000, confirmMs: 610000, utcMs: 0 }), null, 'only one second crack');
  assert.ok(m.record('undo', { pressMs: 605000, confirmMs: 605000, utcMs: 0 }) || true);
  assert.equal(m.crack2Ms, null, 'undo takes back the second crack');
  assert.equal(m.crackMs, 500000, 'first crack stays');
  assert.equal(nextCrackType(m), 'crack2');
  assert.ok(m.record('crack2', { pressMs: 620000, confirmMs: 620000, utcMs: 0 }));
  assert.ok(m.record('drop', { pressMs: 700000, confirmMs: 701000, utcMs: 0 }));
  assert.equal(nextCrackType(m), null, 'dropped');
  assert.ok(m.record('charge', { pressMs: 900000, confirmMs: 901000, utcMs: 0 }));
  assert.equal(nextCrackType(m), 'crack', 'new batch starts at first crack');
  const [, second] = extractBatches(m.events);
  assert.equal(second.crack2, null);
  // Replay (page reload) restores the same state.
  const r = new RoastStateMachine();
  r.replay(m.events);
  assert.equal(r.crack2Ms, null);
  assert.equal(extractBatches(r.events)[0].crack2.press_ms, 620000);
});

test('crack button double tap: a second tap right after first crack is not a second crack', () => {
  const m = new RoastStateMachine();
  m.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  m.record('crack', { pressMs: 480000, confirmMs: 480000, utcMs: 0 });
  assert.equal(m.record('crack2', { pressMs: 480500, confirmMs: 480500, utcMs: 0 }), null, 'double tap');
  m.record('heat', { pressMs: 485000, confirmMs: 485000, utcMs: 0, value: 60 });
  assert.equal(m.record('crack2', { pressMs: 499999, confirmMs: 480000 + CRACK2_MIN_GAP_MS - 1, utcMs: 0 }), null, 'a knob change in between does not open the gate');
  assert.ok(m.record('crack2', { pressMs: 500000, confirmMs: 480000 + CRACK2_MIN_GAP_MS, utcMs: 0 }), 'real second crack');
});

// --- A roaster who forgets to tap -------------------------------------------------------

test('forgot yellow and first crack: dry end from 150 °C, first crack estimated and marked, Artisan gets no fake FCs', () => {
  for (const sc of scenarioMatrix()) {
    const { samples, truth } = simulateRoast(sc);
    const m = new RoastStateMachine();
    m.record('charge', { pressMs: truth.chargeSec * 1000, confirmMs: truth.chargeSec * 1000 + 1000, utcMs: 0 });
    m.record('drop', { pressMs: truth.dropSec * 1000, confirmMs: truth.dropSec * 1000 + 1000, utcMs: 0 });
    const [b] = extractBatches(m.events);
    // The simulated probe reads 198 °C at first crack, so the estimate is given that probe's
    // temperature (the app passes the phone's own, calib.js): 196 °C lands just before it.
    const p = computeProfile(samples, { chargeMs: b.charge.press_ms, crackMs: null, yellowMs: null, dropMs: b.drop.press_ms }, { fcEstC: 196 });
    assert.equal(p.dryEnd.source, 'bt>=150', `${sc.id}: dry end from temperature`);
    assert.equal(p.fc.source, 'bt>=196', `${sc.id}: first crack estimated`);
    const lead = truth.fcSec - truth.chargeSec - p.fc.sec;
    assert.ok(lead >= 0 && lead <= 45, `${sc.id}: estimate ${lead.toFixed(0)} s before true first crack`);
    assert.ok(p.devSec > 0 && p.dtrPct > 0, `${sc.id}: development numbers still computed`);
    const k = Object.fromEntries(summaryKpis(p).map(([l, v, s]) => [l, { v, s }]));
    assert.ok(k['一爆（估）'], `${sc.id}: summary says the first crack is estimated`);
    const alog = buildAlog(b, samples, {});
    assert.equal(Number(alog.match(/'timeindex': \[([^\]]*)\]/)[1].split(',')[2]), 0, 'no FCs index');
    assert.doesNotMatch(alog, /'FCs_time'|'finishphasetime'|'fcs_ror'/, `${sc.id}: no estimate in Artisan`);
    assert.match(alog, /'dryphasetime'/);
  }
});

test('first crack tapped: no estimate replaces it', () => {
  const sc = scenarioMatrix()[10];
  const { samples, truth } = simulateRoast(sc);
  const p = computeProfile(samples, { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 });
  assert.equal(p.fc.source, 'marked');
  assert.ok(Math.abs(p.fc.sec - (truth.fcSec - truth.chargeSec)) < 0.01);
  assert.ok(summaryKpis(p).some(([l]) => l === '一爆'));
});
