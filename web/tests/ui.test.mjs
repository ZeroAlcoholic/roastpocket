// Chart layout and offline-shell tests (no browser needed: the chart is a pure scene).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { simulateRoast, scenarioMatrix, simulateSession } from '../src/simulate.js';
import { olsRorSeries } from '../src/ror.js';
import { computeProfile } from '../src/profile.js';
import { buildChartModel } from '../src/roastview.js';
import { buildScene, sceneToSvg, textWidth } from '../src/chart.js';
import { phaseBarModel, beanColor, fitLabel } from '../src/livepanel.js';
import { EventDetector } from '../src/detect.js';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function modelAt(sc, cutSec, extra = {}) {
  const { samples, truth } = simulateRoast(sc);
  const now = (truth.chargeSec + cutSec) * 1000;
  const sm = samples.filter((s) => s.tMs <= now);
  const ror = olsRorSeries(sm);
  const chargeMs = truth.chargeSec * 1000;
  const fcMs = truth.fcSec * 1000 <= now ? truth.fcSec * 1000 : null;
  const p = computeProfile(sm, { chargeMs, crackMs: fcMs });
  return buildChartModel({
    samples: sm, ror, nowMs: now, chargeMs, fcMs, dryEndMs: null,
    dryEndAuto: p.dryEnd ? { tMs: chargeMs + p.dryEnd.sec * 1000, tempC: p.dryEnd.tempC } : null,
    tp: p.tp ? { tMs: chargeMs + p.tp.sec * 1000, tempC: p.tp.tempC } : null,
    targetDropC: 212, rorNow: ror[ror.length - 1].ror, ...extra
  });
}

const boxes = (scene, role) => scene.items.filter((i) => i.kind === 'text' && (!role || i.role === role)).map((i) => {
  const w = textWidth(i.text, i.size) + (i.swatch ? i.size * 1.2 : 0);
  const x0 = i.align === 'right' ? i.x - w : i.align === 'center' ? i.x - w / 2 : i.x;
  return { t: i.text, x0, x1: x0 + w, y0: i.y - i.size, y1: i.y + 2 };
});
const overlap = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

test('chart: event labels never overlap each other and stay inside the canvas, at every phone width', () => {
  for (const sc of scenarioMatrix().filter((_, k) => k % 5 === 0)) {
    for (const w of [320, 360, 400, 680]) {
      for (const cut of [40, sc.totalSec * 0.5, sc.totalSec - 5]) {
        const scene = buildScene(modelAt(sc, cut), { w, h: 300, fontPx: w < 420 ? 11 : 12 });
        const ev = boxes(scene, 'event');
        for (let a = 0; a < ev.length; a++) {
          assert.ok(ev[a].x0 >= -0.5 && ev[a].x1 <= w + 0.5, `${sc.id} w${w}: label "${ev[a].t}" outside`);
          for (let b = a + 1; b < ev.length; b++) assert.ok(!overlap(ev[a], ev[b]), `${sc.id} w${w} t${cut}: "${ev[a].t}" overlaps "${ev[b].t}"`);
        }
        const axis = boxes(scene, 'axis').filter((b) => /^\d+:\d\d$/.test(b.t));
        for (let a = 1; a < axis.length; a++) assert.ok(axis[a].x0 >= axis[a - 1].x1, `${sc.id} w${w}: time ticks collide`);
        const titles = boxes(scene, 'axis').filter((b) => /豆溫|升溫率/.test(b.t));
        for (const t of titles) for (const e of ev) assert.ok(!overlap(t, e), `${sc.id} w${w}: title "${t.t}" under "${e.t}"`);
      }
    }
  }
});

test('chart: knob lane labels never overlap time labels, each other or the canvas edge', () => {
  const sc = scenarioMatrix().find((x) => x.totalSec === 600 && x.style === 'classic');
  const { truth } = simulateRoast(sc);
  const c = truth.chargeSec * 1000;
  // Dense, realistic knob work: one change every 20 s, both knobs, incl. the window edges.
  const knobs = [];
  for (let t = -20; t <= 540; t += 20) knobs.push({ tMs: c + t * 1000, kind: t % 40 ? 'air' : 'heat', value: (t / 20) % 5 + 1 });
  for (const w of [320, 360, 640, 680]) {
    const h = Math.round(w * 0.62);
    const scene = buildScene(modelAt(sc, 540, { knobs }), { w, h, fontPx: w < 500 ? 11 : 12 });
    const kn = boxes(scene, 'knob');
    const ax = boxes(scene, 'axis');
    assert.ok(kn.length >= 4, `w${w}: knob labels drawn (${kn.length})`);
    for (const a of ax) assert.ok(a.x0 >= 0 && a.x1 <= w, `w${w}: axis label "${a.t}" cut off (${a.x0.toFixed(1)}..${a.x1.toFixed(1)})`);
    for (const k of kn) {
      assert.ok(k.x0 >= 0 && k.x1 <= w && k.y0 >= 0 && k.y1 <= h + 2, `w${w}: "${k.t}" outside canvas`);
      for (const a of ax) assert.ok(!overlap(k, a), `w${w}: "${k.t}" overlaps axis "${a.t}"`);
    }
    for (let i = 0; i < kn.length; i++) for (let j = i + 1; j < kn.length; j++) assert.ok(!overlap(kn[i], kn[j]), `w${w}: "${kn[i].t}" overlaps "${kn[j].t}"`);
  }
  // No knobs -> no lane: the plot keeps its full height.
  const a = buildScene(modelAt(sc, 300), { w: 360, h: 230, fontPx: 11 });
  const b = buildScene(modelAt(sc, 300, { knobs: [] }), { w: 360, h: 230, fontPx: 11 });
  assert.ok(a.panels.ror.top + a.panels.ror.h > b.panels.ror.top + b.panels.ror.h, 'lane must only take space when knobs are recorded');
});

test('chart: a knob setting made before the window shows at the left edge; none when nothing was set before', () => {
  const sc = scenarioMatrix().find((x) => x.totalSec === 600 && x.style === 'classic');
  const { truth } = simulateRoast(sc);
  const c = truth.chargeSec * 1000;
  const pre = [{ tMs: c - 200000, kind: 'heat', value: 80 }, { tMs: c - 100000, kind: 'heat', value: 85 }, { tMs: c - 150000, kind: 'air', value: 40 }];
  const scene = buildScene(modelAt(sc, 300, { knobs: pre }), { w: 360, h: 230, fontPx: 11 });
  const kn = boxes(scene, 'knob').map((b) => b.t);
  assert.deepEqual(kn.sort(), ['火85', '風40'], 'the latest setting of each knob, not an older one');
  const inWin = [{ tMs: c + 60000, kind: 'heat', value: 70 }];
  const kn2 = boxes(buildScene(modelAt(sc, 300, { knobs: inWin }), { w: 360, h: 230, fontPx: 11 }), 'knob').map((b) => b.t);
  assert.deepEqual(kn2, ['火70'], 'no carry-in label without an earlier setting');
  // A change just inside the window's left edge must show, not the carried-in old value.
  const idle = (offSec) => {
    const m = modelAt(sc, 300, { knobs: [] });
    const x0Ms = m.originMs + m.startSec * 1000;
    m.knobs = [{ tMs: x0Ms - 60000, kind: 'heat', value: 50 }, { tMs: x0Ms + offSec * 1000, kind: 'heat', value: 90 }];
    return boxes(buildScene(m, { w: 360, h: 230, fontPx: 11 }), 'knob').map((b) => b.t);
  };
  for (const off of [0, 1, 3, 8]) assert.deepEqual(idle(off), ['火90'], `change ${off} s inside the window`);
  assert.deepEqual(idle(120), ['火50', '火90'], 'room for both: the carried-in value and the change');
});

test('chart: phase labels never sit on the BT curve or an event dot', () => {
  for (const sc of scenarioMatrix().filter((x) => x.seed % 3 === 0)) {
    for (const cut of [150, 300, sc.totalSec - 5]) {
      const scene = buildScene(modelAt(sc, cut), { w: 360, h: 230, fontPx: 11 });
      const pts = [];
      for (const i of scene.items) {
        if (i.kind === 'dot' && i.layer === 5) pts.push([i.x, i.y]);
        if (i.kind === 'line' && i.color === '#338ced' && !i.dash) for (const p of i.pts) pts.push(p);
      }
      for (const b of boxes(scene, 'phase')) {
        const hit = pts.find(([x, y]) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
        assert.ok(!hit, `${sc.id} t${cut}: phase label "${b.t}" on the curve at ${hit}`);
      }
    }
  }
});

test('chart: BT and RoR live in separate panels (no dual axis) and gaps break the line', () => {
  const sc = { totalSec: 600, gaps: [{ startSec: 200, lenSec: 4 }] };
  const scene = buildScene(modelAt(sc, 400), { w: 400, h: 300 });
  const { bt, ror } = scene.panels;
  assert.ok(bt.top + bt.h < ror.top, 'panels must not overlap');
  const btLines = scene.items.filter((i) => i.kind === 'line' && i.color === '#338ced' && !i.dash);
  assert.ok(btLines.length >= 2, 'a 4 s gap must split the BT polyline');
  for (const l of btLines) for (const [, y] of l.pts) assert.ok(y >= bt.top - 0.5 && y <= bt.top + bt.h + 0.5);
  const rorLines = scene.items.filter((i) => i.kind === 'line' && i.color === '#e76624');
  for (const l of rorLines) for (const [, y] of l.pts) assert.ok(y >= ror.top - 0.5 && y <= ror.top + ror.h + 0.5);
});

test('chart: RoR is not drawn while the probe is still quenched (before TP + 30 s)', () => {
  const m = modelAt({ totalSec: 600 }, 300);
  const tpEv = m.events.find((e) => e.key === 'tp');
  assert.ok(tpEv);
  assert.ok(m.ror.every((p) => p.tMs >= tpEv.tMs + 30000));
});

test('chart: crosshair readout shows time, BT and RoR, and flips side near the right edge', () => {
  const m = modelAt({ totalSec: 600 }, 500, { cursorSec: 480 });
  const scene = buildScene(m, { w: 400, h: 300 });
  const tips = scene.items.filter((i) => i.role === 'tooltip').map((i) => i.text);
  assert.ok(tips[0] === '8:00' && tips.some((t) => t.startsWith('豆溫 ')) && tips.some((t) => t.startsWith('升溫率 ')));
  const box = scene.items.find((i) => i.kind === 'rect' && i.layer === 9);
  assert.ok(box.x + box.w <= 400, 'tooltip must stay inside the chart');
});

test('chart: SVG export is well-formed and labelled', () => {
  const svg = sceneToSvg(buildScene(modelAt({ totalSec: 600 }, 610), { w: 400, h: 300 }), '測試 <鍋>');
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('<title>測試 &lt;鍋&gt;</title>'));
});

test('phase bar model: three segments after first crack, DTR target tick and ETA', () => {
  const m = phaseBarModel({ totalSec: 520, deSec: 260, fcSec: 480, targetDtr: 20 });
  assert.deepEqual([m.segs.dry[0], m.segs.mai[0], m.segs.dev[0]], [260, 220, 40]);
  assert.equal(m.targetAt, 600);
  assert.equal(m.scale, 600);
  assert.equal(m.segs.todo[0], 80);
  assert.ok(m.eta.includes('20% @ 10:00'), m.eta);
  const before = phaseBarModel({ totalSec: 200, deSec: null, fcSec: null, targetDtr: 20 });
  assert.equal(before.targetAt, null);
  assert.equal(before.segs.dry[0], 200);
});

test('phase bar labels: the longest variant that fits, never a clipped one; short ETA for the one-row layout', () => {
  const m = phaseBarModel({ totalSec: 520, deSec: 260, fcSec: 480, targetDtr: 20 });
  assert.deepEqual(m.segs.dev[1], ['發展 0:40 · 7.7%', '發展 7.7%', '7.7%']);
  assert.equal(fitLabel(m.segs.dev[1], 400), '發展 0:40 · 7.7%');
  assert.equal(fitLabel(m.segs.dev[1], 80), '發展 7.7%');
  assert.equal(fitLabel(m.segs.dev[1], 48), '7.7%');
  assert.equal(fitLabel(m.segs.dev[1], 20), '', 'no room: no label (the chart and summary carry it)');
  assert.equal(m.etaShort, '剩 1:20');
  assert.equal(phaseBarModel({ totalSec: 640, deSec: 260, fcSec: 480, targetDtr: 20 }).etaShort, '已達 20%');
  assert.equal(phaseBarModel({ totalSec: 640, deSec: 260, fcSec: 480, targetDtr: 20, dropped: true }).etaShort, '');
  assert.equal(phaseBarModel({ totalSec: 200, deSec: null, fcSec: null, targetDtr: 20 }).etaShort, '');
});

test('bean glyph color darkens monotonically with temperature', () => {
  const lum = (c) => c.match(/\d+/g).map(Number).reduce((a, v) => a + v, 0);
  let prev = Infinity;
  for (const t of [150, 175, 196, 215, 235]) { const l = lum(beanColor(t)); assert.ok(l < prev); prev = l; }
});

test('drill session: the detector finds all three charges and drops in order', () => {
  const s = simulateSession();
  const det = new EventDetector();
  s.forEach((x, k) => det.push({ tMs: k * 1000, status: x.tempC === null ? 'timeout' : 'ok', tempC: x.tempC }));
  const seq = det.suggestions.filter((e) => e.type !== 'tp').map((e) => e.type);
  assert.deepEqual(seq, ['charge', 'drop', 'charge', 'drop', 'charge', 'drop']);
});

test('offline shell: every module reachable from app.js is in the service-worker cache list', () => {
  const sw = readFileSync(path.join(WEB, 'sw.js'), 'utf8');
  const listed = new Set([...sw.matchAll(/'\.\/(src\/[\w.-]+\.js)'/g)].map((m) => m[1]));
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const code = readFileSync(path.join(WEB, rel), 'utf8');
    for (const m of code.matchAll(/from\s+'\.\/([\w.-]+\.js)'/g)) walk(`src/${m[1]}`);
  };
  walk('src/app.js');
  for (const rel of seen) assert.ok(listed.has(rel), `${rel} missing from sw.js ASSETS`);
  const onDisk = readdirSync(path.join(WEB, 'src')).filter((f) => f.endsWith('.js')).map((f) => `src/${f}`);
  for (const rel of listed) assert.ok(onDisk.includes(rel), `sw.js lists ${rel}, which does not exist`);
});

test('summary card: headline figures first; a drop with no reading shows a dash instead of failing', async () => {
  const { renderSummary } = await import('../src/livepanel.js');
  const { simulateRoast } = await import('../src/simulate.js');
  const { computeProfile } = await import('../src/profile.js');
  const fakeEl = () => ({ innerHTML: '', classList: { add() {}, remove() {} }, querySelector: () => ({}) });
  const { samples, truth } = simulateRoast({ seed: 5 });
  const ev = { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 };
  const p = computeProfile(samples, ev);
  const el = fakeEl();
  renderSummary(el, p, { title: 't' });
  const kpis = el.innerHTML.slice(el.innerHTML.indexOf('class="kpis"'), el.innerHTML.indexOf('class="flags"'));
  assert.ok(kpis.includes(`${p.dtrPct.toFixed(1)}%`) && kpis.includes(`${p.drop.tempC.toFixed(1)}°`), 'DTR and drop temperature lead the card');
  assert.ok(el.innerHTML.indexOf('class="kpis"') < el.innerHTML.indexOf('class="flags"'));
  // Readings stop before the drop and never come back: no bridge, so no drop temperature.
  const gap = samples.map((s) => (s.tMs >= ev.dropMs - 3000 ? { ...s, status: 'timeout', tempC: null } : s));
  const el2 = fakeEl();
  assert.doesNotThrow(() => renderSummary(el2, computeProfile(gap, ev), { title: 't' }));
  assert.match(el2.innerHTML, /<span>下豆<\/span><b>—<\/b>/);
});

test('chart: event labels never cover the bean-temperature curve or an event dot, even on a short portrait chart', () => {
  for (const sc of scenarioMatrix().filter((_, k) => k % 4 === 0)) {
    const { truth } = simulateRoast(sc);
    // Second crack 20 s before drop: the hottest marks, right where the label rows used to sit.
    const scMs = (truth.dropSec - 20) * 1000;
    for (const [w, h] of [[340, 180], [360, 230], [620, 300]]) {
      const model = modelAt(sc, sc.totalSec - 5, { scMs });
      const scene = buildScene(model, { w, h, fontPx: w < 420 ? 11 : 12 });
      const plates = scene.items.filter((i) => i.role === 'event-plate');
      assert.ok(plates.length >= 3, `${sc.id}: labels drawn`);
      const curve = scene.items.filter((i) => i.kind === 'line' && i.color === '#338ced' && !i.dash).flatMap((i) => i.pts);
      const dots = scene.items.filter((i) => i.kind === 'dot').map((d) => [d.x, d.y]);
      for (const p of plates) {
        for (const [x, y] of [...curve, ...dots]) {
          const inside = x > p.x && x < p.x + p.w && y > p.y && y < p.y + p.h;
          assert.ok(!inside, `${sc.id} ${w}x${h}: a label covers the curve at (${x.toFixed(0)}, ${y.toFixed(0)})`);
        }
      }
    }
  }
});

test('chart: temperature range follows the data in 25 °C steps and holds still during a roast', async () => {
  const { btRange } = await import('../src/roastview.js');
  assert.deepEqual(btRange([]), {}, 'no data: the chart keeps its default range');
  assert.deepEqual(btRange([201]), { btMin: 175, btMax: 225 }, 'preheat: at least 50 °C around one value');
  assert.deepEqual(btRange([88, 100, 200, 208]), { btMin: 75, btMax: 225 });
  // A roast between 85 and 215 °C keeps one range from charge to drop (100 and 200 always count).
  const a = btRange([100, 200, 199, 150]);
  const b = btRange([100, 200, 199, 92, 140, 215]);
  assert.deepEqual(a, b);
  assert.deepEqual(btRange([100, 200, 232]), { btMin: 75, btMax: 250 }, 'a darker roast widens it');
});

test('chart: a short chart (compact) gives the label rows to the curve and still fits every label', () => {
  const sc = scenarioMatrix()[10];
  for (const cut of [200, 420, 600]) {
    const model = modelAt(sc, cut, { knobs: [{ tMs: 60000, kind: 'heat', value: 80 }, { tMs: 200000, kind: 'air', value: 40 }] });
    const full = buildScene(model, { w: 334, h: 190, fontPx: 11 });
    const compact = buildScene(model, { w: 334, h: 190, fontPx: 11, compact: true });
    const dataH = (s) => s.panels.bt.dataH;
    assert.ok(dataH(compact) > dataH(full) * 1.5, `cut ${cut}: curve height ${dataH(full).toFixed(0)} -> ${dataH(compact).toFixed(0)} px`);
    assert.equal(boxes(compact, 'knob').length, 0, 'no knob lane text when compact');
    assert.equal(boxes(compact, 'axis').filter((b) => /豆溫|升溫率/.test(b.t)).length, 0, 'no panel titles when compact');
    assert.ok(boxes(full, 'knob').length > 0 && boxes(full, 'axis').some((b) => /豆溫/.test(b.t)), 'both are there when not compact');
    const ev = boxes(compact, 'event');
    assert.ok(ev.length >= 1, 'event labels drawn');
    for (const b of ev) assert.ok(b.x0 >= 0 && b.x1 <= 334, `event label inside the canvas: ${b.t}`);
    for (let i = 0; i < ev.length; i++) for (let j = i + 1; j < ev.length; j++) {
      assert.ok(!overlap(ev[i], ev[j]), `labels apart: ${ev[i].t} / ${ev[j].t}`);
    }
  }
});

test('chart: the forecast line keeps its slope when it leaves the panel; target label stays clear of event labels', () => {
  const sc = scenarioMatrix()[10];
  const base = modelAt(sc, 600);
  const proj = { fromSec: 600, fromC: 210, toSec: 720, toC: 240 };
  const scene = buildScene({ ...base, btMin: 75, btMax: 225, endSec: 780, projection: proj }, { w: 334, h: 190, fontPx: 11, compact: true });
  const line = scene.items.find((i) => i.role === 'projection');
  const [[xa, ya], [xb, yb]] = line.pts;
  // Slope in px of the full forecast, from the scene's own scales.
  const full = buildScene({ ...base, btMin: 75, btMax: 300, endSec: 780, projection: proj }, { w: 334, h: 190, fontPx: 11, compact: true }).items.find((i) => i.role === 'projection');
  assert.ok(xb < scene.xOf(720) - 1, 'cut short of its end time, not flattened');
  assert.ok(Math.abs((xb - xa) / (full.pts[1][0] - full.pts[0][0]) - 0.5) < 0.02, 'ends where it meets 225 °C (half way to 240)');
  assert.ok(yb < ya, 'still rising');
  // Inside the range the line is whole.
  const whole = buildScene({ ...base, btMin: 75, btMax: 250, endSec: 780, projection: proj }, { w: 334, h: 190, fontPx: 11, compact: true }).items.find((i) => i.role === 'projection');
  assert.ok(Math.abs(whole.pts[1][0] - scene.xOf(720)) < 0.5);

  for (const compact of [true, false]) {
    for (const cut of [200, 420, 600]) {
      const m = { ...modelAt(sc, cut), btMin: 75, btMax: 225, targets: [{ panel: 'bt', value: 212, label: '目標下豆' }] };
      const sn = buildScene(m, { w: 334, h: compact ? 170 : 300, fontPx: 11, compact });
      const tg = boxes(sn, 'target');
      assert.equal(tg.length, 1);
      for (const e of boxes(sn, 'event')) assert.ok(!overlap(tg[0], e), `compact ${compact} cut ${cut}: ${tg[0].t} / ${e.t}`);
    }
  }
});

test('bean tag: the process is its own tag; the live batch wins over the next selection', async () => {
  const { beanTagModel } = await import('../src/beantag.js');
  const catalog = [
    { id: '衣索比亞 古吉 水洗', name: '衣索比亞 古吉 水洗', label: '古吉 水洗', process: '水洗' },
    { id: 'K1', name: '肯亞 涅里 AA 日曬', label: '涅里 AA 日曬', process: '日曬' },
    { id: 'OLD', name: '耶加雪菲' }
  ];
  const sel = { beanId: 'K1', beanName: '肯亞 涅里 AA 日曬' };
  assert.deepEqual(beanTagModel({ batch: null, selected: sel, catalog }), { name: '涅里 AA', process: '日曬' });
  // Roasting: the bean that went in, even after the list moved on to the next one.
  const batch = { beanId: '衣索比亞 古吉 水洗', beanName: '衣索比亞 古吉 水洗' };
  assert.deepEqual(beanTagModel({ batch, selected: sel, catalog }), { name: '古吉', process: '水洗' });
  // Not in the list any more (rotated out of the newest 20), or an older cache: the recorded name, no tag.
  assert.deepEqual(beanTagModel({ batch: { beanId: 'GONE', beanName: '巴西 喜拉朵 日曬' }, selected: sel, catalog }), { name: '巴西 喜拉朵 日曬', process: '' });
  assert.deepEqual(beanTagModel({ batch: null, selected: { beanId: 'OLD', beanName: '耶加雪菲' }, catalog }), { name: '耶加雪菲', process: '' });
  // No bean chosen: nothing to show.
  assert.equal(beanTagModel({ batch: null, selected: { beanId: '', beanName: '臨時豆' }, catalog }), null);
  assert.equal(beanTagModel({ batch: { beanId: '', beanName: '' }, selected: sel, catalog }), null);
});

test('settings panel: says when the deployed Code.gs is older than this page, and what it read of the bean sheet', async () => {
  const { bridgeVersionLine, beanSheetLines, BRIDGE_VERSION_WANTED } = await import('../src/sync.js');
  assert.match(bridgeVersionLine({ bridge_version: BRIDGE_VERSION_WANTED }), /最新/);
  assert.match(bridgeVersionLine({ bridge_version: BRIDGE_VERSION_WANTED + 1 }), /最新/);
  assert.match(bridgeVersionLine({ bridge_version: BRIDGE_VERSION_WANTED - 1 }), /舊版/);
  assert.match(bridgeVersionLine({}), /舊版（無版本號/);
  // The page and the script must name the same version.
  const gs = readFileSync(new URL('../../apps-script/Code.gs', import.meta.url), 'utf8');
  assert.equal(Number(/var BRIDGE_VERSION = (\d+);/.exec(gs)[1]), BRIDGE_VERSION_WANTED);
  assert.deepEqual(beanSheetLines({ bean_count: 20, bean_total: 57, bean_header_row: 1, bean_preview: ['古吉 水洗'], bean_columns: { name: '產區品名', process: '處理法', country: '', date: '日期' } }), [
    '豆單欄位（第 1 列）：品名=「產區品名」 處理法=「處理法」 國家=無 日期=「日期」',
    '豆單共 57 支，手機列最新 20 支（新豆在試算表下方）',
    '最新：古吉 水洗'
  ]);
  assert.deepEqual(beanSheetLines({ bean_count: 3 }), [], 'an older script: nothing to say');
});
