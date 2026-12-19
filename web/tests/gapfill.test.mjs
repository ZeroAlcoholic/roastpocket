// Field findings of 2026-12-19: a USB plug pulled and pushed back left a hole in the curve
// and a first crack with no temperature; the summary stayed over the chart between batches;
// an untapped yellow had no mark. Each rule is tested both ways.
import test from 'node:test';
import assert from 'node:assert/strict';

import { bridgedTempAt, bridgedRorAt, gapBridges, BRIDGE_MAX_MS } from '../src/gapfill.js';
import { computeProfile } from '../src/profile.js';
import { simulateRoast } from '../src/simulate.js';
import { buildChartModel } from '../src/roastview.js';
import { buildScene } from '../src/chart.js';
import { buildSessionPackage } from '../src/sync.js';

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const { summaryShouldHide, SUMMARY_SHOW_MS } = await import('../src/assist.js');

// 1 Hz readings rising 0.25 °C/s from 100 °C; rows in [fromSec, toSec) are 'no_device'.
function ramp(n, gap = null) {
  return Array.from({ length: n }, (_, k) => {
    const out = gap && k >= gap[0] && k < gap[1];
    return { slot: k, tMs: k * 1000, status: out ? 'no_device' : 'ok', tempC: out ? null : 100 + 0.25 * k };
  });
}

test('bridge: a gap with readings on both sides is a straight line; an open or too long gap is not', () => {
  const s = ramp(400, [100, 237]);
  assert.equal(bridgedTempAt(s, 150000), 137.5);
  assert.equal(bridgedRorAt(s, 150000), 15);
  assert.equal(bridgedTempAt(ramp(200, [100, 200]), 150000), null, 'no reading after the gap');
  const long = ramp(800, [100, 100 + BRIDGE_MAX_MS / 1000 + 5]);
  assert.equal(bridgedTempAt(long, 200000), null, 'longer than BRIDGE_MAX_MS');
  assert.equal(gapBridges(long).length, 0);
});

test('bridge list: failed rows and missing rows (page away) both count; normal 1 s steps do not', () => {
  assert.deepEqual(gapBridges(ramp(50)), []);
  const failed = gapBridges(ramp(300, [100, 237]));
  assert.equal(failed.length, 1);
  assert.deepEqual([failed[0].from.tMs, failed[0].to.tMs], [99000, 237000]);
  const missing = ramp(300).filter((r) => r.slot < 100 || r.slot >= 160);
  assert.deepEqual(gapBridges(missing).map((g) => [g.from.tMs, g.to.tMs]), [[99000, 160000]]);
});

// The 12/19 batch 3 case: first crack tapped inside a 137 s USB gap.
function crackInGap() {
  const { samples, truth } = simulateRoast({ seed: 3 });
  const fcMs = truth.fcSec * 1000;
  const gapped = samples.map((r) => (r.tMs >= fcMs - 90000 && r.tMs < fcMs + 47000 ? { ...r, status: 'no_device', tempC: null } : r));
  return { samples, gapped, ev: { chargeMs: truth.chargeSec * 1000, crackMs: fcMs, dropMs: truth.dropSec * 1000 } };
}

test('profile: first crack inside a gap gets a bridged temperature and RoR, and says so', () => {
  const { samples, gapped, ev } = crackInGap();
  const clean = computeProfile(samples, ev);
  assert.equal(clean.bridged, false);
  const p = computeProfile(gapped, ev);
  assert.equal(p.bridged, true);
  assert.ok(p.fc.tempC !== null && Math.abs(p.fc.tempC - clean.fc.tempC) < 5, `fc ${p.fc.tempC} vs ${clean.fc.tempC}`);
  assert.ok(p.rorAtFc !== null, 'RoR at first crack from the bridge slope');
  assert.ok(p.maxGapSec >= 130, 'the gap is still reported as a gap');
  // AUC follows the bridge instead of dropping 137 s of the roast (12/19 batch 3: 270 -> 453).
  assert.ok(Math.abs(p.auc - clean.auc) <= clean.auc * 0.03, `auc ${p.auc} vs ${clean.auc}`);
});

test('sheet row: gap_fill flag only when a bridge was used', async () => {
  const { samples, gapped, ev } = crackInGap();
  const mk = (s) => [
    { id: 1, batch: 1, event: 'charge', press_ms: ev.chargeMs, confirm_ms: ev.chargeMs, utc_ms: 1797664066819, bean_id: '', bean_name: '', in_g: 400, note: '' },
    { id: 2, batch: 1, event: 'crack', press_ms: ev.crackMs, confirm_ms: ev.crackMs, utc_ms: 1797664066819 + ev.crackMs - ev.chargeMs, note: '' },
    { id: 3, batch: 1, event: 'drop', press_ms: ev.dropMs, confirm_ms: ev.dropMs, utc_ms: 1797664066819 + ev.dropMs - ev.chargeMs, note: '' }
  ];
  const row = async (s) => {
    const { extractBatches } = await import('../src/roast.js');
    const events = mk(s);
    const pkg = await buildSessionPackage({ sessionMeta: { sessionId: 'T', startedUtc: '2026-12-19T07:06:23.657Z' }, samples: s, events, batches: extractBatches(events), alogMap: {} });
    return pkg.payload.summary_rows[0];
  };
  assert.match((await row(gapped)).shape_flags, /\bgap_fill\b/);
  assert.doesNotMatch((await row(samples)).shape_flags, /gap_fill/);
});

test('chart: a gap is a thin dashed bridge, never part of the solid curve', () => {
  const s = ramp(300, [100, 237]);
  const model = buildChartModel({ samples: s, ror: [], nowMs: 300000, chargeMs: 0 });
  assert.equal(model.bridges.length, 1);
  const scene = buildScene(model, { w: 600, h: 300, fontPx: 12 });
  const lines = scene.items.filter((i) => i.kind === 'line' && i.color === '#338ced');
  const dashed = lines.filter((l) => l.dash && l.width === 1);
  assert.equal(dashed.length, 1, 'one dashed bridge');
  const solid = lines.filter((l) => !l.dash);
  assert.equal(solid.length, 2, 'solid curve broken in two at the gap');
  // A first crack tapped inside the gap sits on the bridge (137.5 °C at 150 s), not on the
  // first reading after the gap.
  const fc = buildChartModel({ samples: s, ror: [], nowMs: 300000, chargeMs: 0, fcMs: 150000 }).events.find((e) => e.key === 'fc');
  assert.equal(fc.tempC, 137.5);
  assert.equal(buildChartModel({ samples: s, ror: [], nowMs: 300000, chargeMs: 0, fcMs: 50000 }).events.find((e) => e.key === 'fc').tempC, 112.5);
  // Missing rows (page away) are not joined by the solid line either.
  const away = ramp(300).filter((r) => r.slot < 100 || r.slot >= 160);
  const sc2 = buildScene(buildChartModel({ samples: away, ror: [], nowMs: 300000, chargeMs: 0 }), { w: 600, h: 300, fontPx: 12 });
  assert.equal(sc2.items.filter((i) => i.kind === 'line' && i.color === '#338ced' && !i.dash).length, 2);
});

test('chart: an untapped yellow is marked at 150 °C with ≈; a tapped one is not', () => {
  const s = ramp(400);
  const base = { samples: s, ror: [], nowMs: 400000, chargeMs: 0, tp: { tMs: 10000, tempC: 102.5 } };
  const auto = buildChartModel({ ...base, dryEndAuto: { tMs: 200000, tempC: 150 } });
  assert.ok(auto.events.some((e) => e.key === 'dryEnd' && e.label === '轉黃≈ 3:20'), JSON.stringify(auto.events));
  const tapped = buildChartModel({ ...base, dryEndMs: 190000, dryEndAuto: { tMs: 200000, tempC: 150 } });
  const de = tapped.events.filter((e) => e.key === 'dryEnd');
  assert.deepEqual(de.map((e) => e.label), ['轉黃 3:10']);
});

test('summary card: goes back to the curve after SUMMARY_SHOW_MS or on a detected charge, not before', () => {
  const at = (nowMs, o = {}) => summaryShouldHide({ charged: false, chargeSeen: false, shownMs: 1000, nowMs, ...o });
  assert.equal(at(1000 + SUMMARY_SHOW_MS - 1), false);
  assert.equal(at(1000 + SUMMARY_SHOW_MS), true);
  assert.equal(at(2000, { chargeSeen: true }), true);
  assert.equal(at(2000, { charged: true }), true);
  assert.equal(at(999999, { shownMs: null }), false, 'nothing shown, nothing to hide');
});

// Review counter-examples: the bridge must not leak outside a real gap.
test('bridge stays inside the gap: RoR just after a gap, one missed reading, charge and drop', () => {
  const { samples, truth } = simulateRoast({ seed: 3 });
  const fcMs = truth.fcSec * 1000;
  const ev = { chargeMs: truth.chargeSec * 1000, crackMs: fcMs, dropMs: truth.dropSec * 1000 };
  const clean = computeProfile(samples, ev);
  // Gap ends 10 s before first crack: the 30 s RoR fit has not recovered, but FC is not in
  // the gap, so no bridged slope (a 1 s pair would give noise, e.g. 0).
  const after = samples.map((r) => (r.tMs >= fcMs - 60000 && r.tMs < fcMs - 10000 ? { ...r, status: 'no_device', tempC: null } : r));
  const pa = computeProfile(after, ev);
  assert.equal(pa.rorAtFc, null);
  assert.equal(pa.fc.tempC, clean.fc.tempC);
  // One missed reading is no gap: no gap_fill flag, no bridge drawn.
  const one = samples.map((r) => (Math.abs(r.tMs - fcMs + 120000) < 500 ? { ...r, status: 'timeout', tempC: null } : r));
  assert.equal(computeProfile(one, ev).bridged, false);
  assert.equal(gapBridges(one).length, 0);
  // Gap across charge: the empty drum joined to cold beans is no charge temperature.
  const ch = samples.map((r) => (Math.abs(r.tMs - ev.chargeMs) <= 20000 ? { ...r, status: 'no_device', tempC: null } : r));
  assert.equal(computeProfile(ch, ev).charge.tempC, null);
  const dr = samples.map((r) => (Math.abs(r.tMs - ev.dropMs) <= 20000 ? { ...r, status: 'no_device', tempC: null } : r));
  assert.equal(computeProfile(dr, ev).drop.tempC, null);
  assert.equal(clean.charge.tempC !== null && clean.drop.tempC !== null, true);
});

test('crossing inside a bridged gap is read off the bridge; no gap or too long a gap: first reading', async () => {
  const { crossingAfter } = await import('../src/gapfill.js');
  const mk = (pts) => pts.map(([t, c]) => ({ tMs: t * 1000, status: c === null ? 'timeout' : 'ok', tempC: c }));
  // 180 °C at 100 s, back at 200 °C at 200 s: 186 °C is crossed at 130 s on the bridge.
  const gap = mk([[99, 179.9], [100, 180], [101, null], [199, null], [200, 200], [201, 200.2]]);
  assert.deepEqual(crossingAfter(gap, 0, 186), { tMs: 130000, tempC: 186 });
  // No gap: the first reading at or above.
  const plain = mk([[1, 185], [2, 186.4], [3, 187]]);
  assert.deepEqual(crossingAfter(plain, 0, 186), { tMs: 2000, tempC: 186.4 });
  // A gap longer than a bridge: the first reading after it, as before.
  const long = mk([[0, 180], [400, 200]]);
  assert.deepEqual(crossingAfter(long, -1, 186), { tMs: 400000, tempC: 200 });
  // Never before fromMs, never after untilMs.
  assert.deepEqual(crossingAfter(gap, 150000, 186), { tMs: 200000, tempC: 200 });
  assert.equal(crossingAfter(gap, 0, 186, { untilMs: 150000 }), null);
  assert.equal(crossingAfter(plain, 0, 300), null);
});
