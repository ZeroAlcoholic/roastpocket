// Roast chart: a pure "scene" builder plus two painters (canvas for the phone, SVG for
// reports). The scene is a flat list of primitives with resolved coordinates, so layout
// rules (label collisions, axis bands) are testable without a browser.
//
// Layout: two panels sharing one time axis - BT on top, RoR below. Never one plot with
// two y-scales: a dual axis invites false crossings between unrelated units.
// Color jobs: BT = series slot 1 (blue), RoR = slot 2 (orange), validated together on the
// panel surface; reference curves, event rules and target lines use text inks only.

export const THEME = Object.freeze({
  surface: '#0e1d17',
  grid: '#1d3329',
  axis: '#5f7a6d',
  text: '#eaf4ee',
  textMute: '#9db3a7',
  bt: '#338ced',
  ror: '#e76624',
  ref: '#8fa99b',
  // Phase bands follow the bean itself: pale khaki (drying) -> caramel (Maillard) -> brown
  // (development). One yellow-brown hue family, light to dark = an ordinal ramp.
  phase: ['rgba(196,190,120,0.07)', 'rgba(201,143,62,0.13)', 'rgba(140,88,48,0.24)'],
  phaseInk: ['#c9c48a', '#d7a35c', '#c28a5e'],
  pending: '#fbb315',
  font: 'system-ui, "Segoe UI", "Microsoft JhengHei", sans-serif'
});

const PHASE_NAMES = ['乾燥', '梅納', '發展'];

export function fmtMmSs(sec) {
  const neg = sec < 0;
  const s = Math.round(Math.abs(sec));
  return `${neg ? '-' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Text width estimate shared by layout and tests: CJK glyphs ~1 em, others ~0.58 em.
export function textWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += /[⺀-￿]/.test(ch) ? size : size * 0.58;
  return w;
}

function niceStep(range, target) {
  const raw = range / Math.max(1, target);
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

// model:
//   startSec/endSec: visible window in seconds relative to originMs (CHARGE, or now when idle)
//   originMs: time zero (CHARGE ms, or null => labels relative to now)
//   bt: [{tMs, tempC|null}], ror: [{tMs, ror|null}]
//   bridges: [{ from: {tMs, tempC}, to: {tMs, tempC} }] straight lines across reading gaps
//   ref: { bt: [{sec, tempC}], ror: [{sec, ror}], label } | null
//   events: [{ key, tMs, tempC, label, pending }]
//   phases: [{ fromSec, toSec, label }] (0..3)
//   targets: [{ panel: 'bt'|'ror', value, label }]
//   projection: { fromSec, fromC, toSec, toC } | null
//   cursorSec: number | null
export function buildScene(model, size) {
  const W = size.w;
  const H = size.h;
  const fs = size.fontPx || 12;
  // Compact (a short chart, e.g. a phone held upright): everything that only repeats what the
  // screen shows elsewhere gives its rows to the curves. Out go the panel titles (the big
  // numbers carry the same swatches), the knob lane (the knob bar shows the settings; the
  // ticks stay), the phase names (the phase bar) and the second label row.
  const compact = !!size.compact;
  const pad = { l: Math.round(fs * 3.0), r: Math.round(fs * 0.8), t: Math.round(fs * (compact ? 0.3 : 1.7)), b: Math.round(fs * (compact ? 1.5 : 1.9)) };
  const gapPx = Math.round(fs * (compact ? 0.5 : 1.1));
  const plotW = W - pad.l - pad.r;
  // Knob lane: two thin rows (heat, air) under the RoR panel for the mechanical knob settings.
  const laneH = model.knobs && !compact ? Math.round(fs * 2.3) : 0;
  const labelRowsH = fs * (compact ? 1.35 : 2.5);
  const plotH = H - pad.t - pad.b - gapPx - laneH;
  const btH = Math.round(plotH * 0.64);
  const rorH = plotH - btH;
  const plotBottom = pad.t + btH + gapPx + rorH;
  // Time labels sit right under the plot; the knob lane goes below them.
  const laneTop = plotBottom + pad.b - fs * 0.2;
  const btTop = pad.t;
  const rorTop = pad.t + btH + gapPx;
  const items = [];
  const S = model;
  const x0 = S.startSec;
  const x1 = S.endSec;
  const xOf = (sec) => pad.l + ((sec - x0) / (x1 - x0)) * plotW;
  const sec = (tMs) => (tMs - S.originMs) / 1000;

  // --- y scales ---
  const btMin = S.btMin ?? 50;
  const btMax = S.btMax ?? 275;
  // The two event-label rows own the top of the BT panel; temperatures are drawn below them,
  // so a label can never hide the curve. (A fixed temperature headroom did not work: on a
  // short portrait panel the rows reached down to 215 °C, where second crack happens.)
  const btDataTop = btTop + Math.round(labelRowsH);
  const btDataH = btTop + btH - btDataTop;
  const yBt = (t) => btTop + btH - ((Math.max(btMin, Math.min(btMax, t)) - btMin) / (btMax - btMin)) * btDataH;
  let rMin = 0;
  let rMax = 25;
  for (const p of S.ror || []) {
    if (p.ror === null || sec(p.tMs) < x0) continue;
    if (p.ror > rMax) rMax = Math.min(45, Math.ceil(p.ror / 5) * 5);
    if (p.ror < rMin) rMin = Math.max(-10, Math.floor(p.ror / 5) * 5);
  }
  const yRor = (r) => rorTop + rorH - ((Math.max(rMin, Math.min(rMax, r)) - rMin) / (rMax - rMin)) * rorH;

  // Does a box touch the BT curve or an event dot? (used to place phase labels)
  const btPts = (S.bt || []).filter((p) => p.tempC !== null).map((p) => [xOf(sec(p.tMs)), yBt(p.tempC)]);
  for (const ev of S.events || []) if (typeof ev.tempC === 'number') btPts.push([xOf(sec(ev.tMs)), yBt(ev.tempC)]);
  const hitsBt = (bx0, bx1, by0, by1) => btPts.some(([x, y]) => x >= bx0 - 5 && x <= bx1 + 5 && y >= by0 - 5 && y <= by1 + 5);

  // --- phase bands (under everything); labels avoid the curve ---
  (S.phases || []).forEach((ph, k) => {
    const a = Math.max(x0, ph.fromSec);
    const b = Math.min(x1, ph.toSec);
    if (b <= a) return;
    items.push({ kind: 'rect', layer: 0, x: xOf(a), y: btTop, w: xOf(b) - xOf(a), h: btH, fill: THEME.phase[k] });
    items.push({ kind: 'rect', layer: 0, x: xOf(a), y: rorTop, w: xOf(b) - xOf(a), h: rorH, fill: THEME.phase[k] });
    const name = `${PHASE_NAMES[k]} ${ph.label || ''}`.trim();
    const size = fs * 0.92;
    const tw = textWidth(name, size);
    if (!compact && xOf(b) - xOf(a) > tw + 6) {
      // Bottom of the band first, then a row under the event labels; a label that would sit
      // on the curve or on an event dot is dropped (the phase bar carries the same numbers).
      const lx = xOf(a) + 4;
      for (const y of [btTop + btH - 6, btTop + fs * 3.35]) {
        if (!hitsBt(lx - 2, lx + tw + 2, y - size - 2, y + 4)) {
          items.push({ kind: 'text', layer: 3, role: 'phase', x: lx, y, text: name, size, color: THEME.phaseInk[k], align: 'left' });
          break;
        }
      }
    }
  });

  // --- grid + axes (recessive, solid) ---
  // Temperature grid: the finest step whose lines keep a label's height apart.
  const btStep = [10, 25, 50, 100].find((st) => (st / (btMax - btMin)) * btDataH >= fs * 1.7) || 100;
  const btTicks = [];
  for (let t = Math.ceil((btMin + 1e-9) / btStep) * btStep; t <= btMax; t += btStep) if (t > btMin) btTicks.push(t);
  for (const t of btTicks) {
    items.push({ kind: 'line', layer: 1, pts: [[pad.l, yBt(t)], [W - pad.r, yBt(t)]], color: THEME.grid, width: 1 });
    items.push({ kind: 'text', layer: 1, role: 'axis', x: pad.l - 5, y: yBt(t) + fs * 0.35, text: `${t}°`, size: fs * 0.9, color: THEME.axis, align: 'right' });
  }
  const rStep = niceStep(rMax - rMin, 3);
  for (let r = Math.ceil(rMin / rStep) * rStep; r <= rMax + 1e-9; r += rStep) {
    items.push({ kind: 'line', layer: 1, pts: [[pad.l, yRor(r)], [W - pad.r, yRor(r)]], color: r === 0 ? THEME.axis : THEME.grid, width: 1 });
    items.push({ kind: 'text', layer: 1, role: 'axis', x: pad.l - 5, y: yRor(r) + fs * 0.35, text: `${r}`, size: fs * 0.9, color: THEME.axis, align: 'right' });
  }
  if (!compact) {
    items.push({ kind: 'text', layer: 1, role: 'axis', x: pad.l + 2, y: fs * 1.15, text: '豆溫 °C', size: fs * 0.85, color: THEME.textMute, align: 'left', swatch: THEME.bt });
    items.push({ kind: 'text', layer: 1, role: 'axis', x: pad.l + 2, y: rorTop - 3, text: '升溫率 °C/分', size: fs * 0.85, color: THEME.textMute, align: 'left', swatch: THEME.ror });
  }
  // Tick step: the smallest of 30 s / 1 / 2 / 5 min whose labels keep an 8 px gap.
  const labW = textWidth('00:00', fs * 0.9) + 8;
  const xStep = [30, 60, 120, 300, 600].find((st) => (st / (x1 - x0)) * plotW >= labW) || 600;
  for (let s = Math.ceil(x0 / xStep) * xStep; s <= x1; s += xStep) {
    const x = xOf(s);
    items.push({ kind: 'line', layer: 1, pts: [[x, btTop], [x, btTop + btH]], color: THEME.grid, width: 1 });
    items.push({ kind: 'line', layer: 1, pts: [[x, rorTop], [x, rorTop + rorH]], color: THEME.grid, width: 1 });
    const label = fmtMmSs(s);
    const half = textWidth(label, fs * 0.9) / 2;
    // The last label is right-aligned to the canvas edge instead of being cut off.
    const edge = x + half > W - 1;
    items.push({ kind: 'text', layer: 1, role: 'axis', x: edge ? W - 1 : x, y: plotBottom + fs * 1.25, text: label, size: fs * 0.9, color: THEME.axis, align: edge ? 'right' : 'center' });
  }

  // --- target / reference lines: 1.5px dashed, text ink, ends in name + number ---
  for (const tg of S.targets || []) {
    const y = tg.panel === 'ror' ? yRor(tg.value) : yBt(tg.value);
    items.push({ kind: 'line', layer: 2, pts: [[pad.l, y], [W - pad.r, y]], color: THEME.textMute, width: 1.5, dash: [6, 4] });
    // Label sits a third of the way in: the curve is far below a drop target there and the
    // projection line (which ends at the right edge) never crosses it.
    // Near the top of the panel the event labels own the rows above the line: write below it.
    const below = tg.panel !== 'ror' && y - fs < btDataTop;
    items.push({ kind: 'text', layer: 3, role: 'target', x: pad.l + plotW * 0.3, y: below ? y + fs * 0.95 : y - 4, text: `${tg.label} ${tg.value}°`, size: fs * 0.85, color: THEME.textMute, align: 'left' });
  }

  // --- polylines (broken at gaps) ---
  // maxStepSec: points further apart than this are not joined (a reading gap); the BT
  // curve passes 2.5 s, so a gap is never drawn as a solid line that looks read.
  const poly = (points, yFn, color, width, layer, dash, maxStepSec = Infinity) => {
    let run = [];
    let lastS = null;
    const flush = () => {
      if (run.length > 1) items.push({ kind: 'line', layer, pts: run, color, width, dash });
      run = [];
    };
    for (const p of points) {
      if (p.v === null || p.s < x0 || p.s > x1) { flush(); lastS = null; continue; }
      if (lastS !== null && p.s - lastS > maxStepSec) flush();
      run.push([xOf(p.s), yFn(p.v)]);
      lastS = p.s;
    }
    flush();
  };
  if (S.ref) {
    poly(S.ref.bt.map((p) => ({ s: p.sec, v: p.tempC })), yBt, THEME.ref, 1.5, 2);
    poly((S.ref.ror || []).map((p) => ({ s: p.sec, v: p.ror })), yRor, THEME.ref, 1.5, 2);
  }
  poly((S.bt || []).map((p) => ({ s: sec(p.tMs), v: p.tempC })), yBt, THEME.bt, 2, 4, null, 2.5);
  // Reading gaps: thin dashed line between the readings on either side (see gapfill.js).
  for (const g of S.bridges || []) {
    poly([{ s: sec(g.from.tMs), v: g.from.tempC }, { s: sec(g.to.tMs), v: g.to.tempC }], yBt, THEME.bt, 1, 4, [4, 4]);
  }
  poly((S.ror || []).map((p) => ({ s: sec(p.tMs), v: p.ror })), yRor, THEME.ror, 2, 4);
  if (S.projection) {
    const pr = S.projection;
    // Cut the line where it leaves the panel (right edge or temperature range) instead of
    // clamping its end point: a clamped end would draw a slope the forecast does not have.
    let k = 1;
    if (pr.toSec > x1) k = Math.min(k, (x1 - pr.fromSec) / (pr.toSec - pr.fromSec));
    if (pr.toC > btMax) k = Math.min(k, (btMax - pr.fromC) / (pr.toC - pr.fromC));
    if (pr.toC < btMin) k = Math.min(k, (btMin - pr.fromC) / (pr.toC - pr.fromC));
    if (k > 0) {
      const endSec = pr.fromSec + (pr.toSec - pr.fromSec) * k;
      const endC = pr.fromC + (pr.toC - pr.fromC) * k;
      items.push({ kind: 'line', layer: 4, role: 'projection', pts: [[xOf(pr.fromSec), yBt(pr.fromC)], [xOf(endSec), yBt(endC)]], color: THEME.bt, width: 1.5, dash: [3, 4] });
    }
  }

  // --- reference label at its curve end ---
  if (S.ref && S.ref.bt.length) {
    const last = S.ref.bt[S.ref.bt.length - 1];
    if (last.sec <= x1) {
      items.push({ kind: 'text', layer: 3, role: 'ref', x: Math.min(W - pad.r - 2, xOf(last.sec) + 4), y: yBt(last.tempC) + fs * 1.2, text: S.ref.label || '參考', size: fs * 0.85, color: THEME.ref, align: xOf(last.sec) + 60 > W ? 'right' : 'left' });
    }
  }

  // --- event rules + collision-free label rows above the BT panel ---
  // Label rows inside the top of the BT panel (above any real roast temperature): two, or
  // one when compact. With one row the marks nearest to the decision at hand get it first
  // (first crack, then yellowing, the turning point); 入豆 is always at 0:00 and is left out.
  const labelRows = compact ? [[]] : [[], []];
  const rowY = [btTop + fs * 1.05, btTop + fs * 2.2];
  const RANK = { fc: 0, sc: 1, drop: 2, dryEnd: 3, tp: 4, charge: 5 };
  const byTime = [...(S.events || [])].sort((a, b) => a.tMs - b.tMs);
  const order = compact ? [...byTime].sort((a, b) => (a.pending ? -1 : RANK[a.key] ?? 9) - (b.pending ? -1 : RANK[b.key] ?? 9)) : byTime;
  for (const ev of order) {
    const s = sec(ev.tMs);
    if (s < x0 || s > x1) continue;
    const x = xOf(s);
    const color = ev.pending ? THEME.pending : THEME.textMute;
    items.push({ kind: 'line', layer: 2, pts: [[x, btTop + labelRowsH], [x, rorTop + rorH]], color, width: 1, dash: ev.pending ? [2, 3] : null });
    if (typeof ev.tempC === 'number') {
      items.push({ kind: 'dot', layer: 5, x, y: yBt(ev.tempC), r: 4, fill: ev.pending ? THEME.surface : THEME.text, stroke: ev.pending ? THEME.pending : THEME.surface, strokeW: 2 });
    }
    const size = fs * 0.88;
    const tw = textWidth(ev.label, size);
    let lx = Math.max(pad.l, Math.min(W - pad.r - tw, x - tw / 2));
    let placed = compact && ev.key === 'charge' && !ev.pending;
    for (let r = 0; r < labelRows.length && !placed; r++) {
      const row = labelRows[r];
      const clash = row.some((b) => lx < b.x1 + 6 && lx + tw > b.x0 - 6);
      if (!clash) {
        row.push({ x0: lx, x1: lx + tw });
        // A plate under the label: grid lines and event rules never cut through the text.
        items.push({ kind: 'rect', layer: 6, role: 'event-plate', x: lx - 3, y: rowY[r] - size * 0.95, w: tw + 6, h: size * 1.2, fill: 'rgba(14,29,23,0.86)', radius: 3 });
        items.push({ kind: 'text', layer: 6, role: 'event', x: lx, y: rowY[r], text: ev.label, size, color: ev.pending ? THEME.pending : THEME.text, align: 'left', box: { x0: lx, x1: lx + tw, y0: rowY[r] - size, y1: rowY[r] + 2 } });
        placed = true;
      }
    }
    // A third collision drops the label; the rule, the dot and the table still carry it.
  }

  // --- knob lane: '火4' / '風3' at each change; a later label that would collide is dropped
  // (the tick still marks the change, the batch summary lists every value) ---
  if (S.knobs && S.knobs.length && compact) {
    for (const k of S.knobs) {
      const s2 = sec(k.tMs);
      if (s2 < x0 || s2 > x1) continue;
      items.push({ kind: 'line', layer: 2, pts: [[xOf(s2), rorTop + rorH - fs * 0.5], [xOf(s2), rorTop + rorH]], color: THEME.textMute, width: 1.5 });
    }
  } else if (S.knobs && S.knobs.length) {
    const rows = { heat: [], air: [] };
    const rowY2 = { heat: laneTop + fs * 0.95, air: laneTop + fs * 2.05 };
    const size = fs * 0.82;
    const sorted = [...S.knobs].sort((a, b) => a.tMs - b.tMs);
    // A setting made before the window (e.g. during preheat) is still in effect: show it
    // at the left edge, without a tick, so the lane never reads as "no setting".
    for (const kind of ['heat', 'air']) {
      const carry = sorted.filter((k) => k.kind === kind && sec(k.tMs) < x0).pop();
      if (!carry) continue;
      const text = `${kind === 'heat' ? '火' : '風'}${carry.value}`;
      const right = pad.l + textWidth(text, size);
      // The first change inside the window wins the left edge: a carried-in value that would
      // crowd it out would show a setting that no longer holds.
      const first = sorted.find((k) => k.kind === kind && sec(k.tMs) >= x0 && sec(k.tMs) <= x1);
      if (first) {
        const ft = `${kind === 'heat' ? '火' : '風'}${first.value}`;
        const fx = Math.max(pad.l, Math.min(W - pad.r - textWidth(ft, size), xOf(sec(first.tMs)) - textWidth(ft, size) / 2));
        if (fx < right + 3) continue;
      }
      rows[kind].push(right);
      items.push({ kind: 'text', layer: 6, role: 'knob', x: pad.l, y: rowY2[kind], text, size, color: kind === 'heat' ? THEME.text : THEME.textMute, align: 'left' });
    }
    for (const k of sorted) {
      const s2 = sec(k.tMs);
      if (s2 < x0 || s2 > x1) continue;
      const x = xOf(s2);
      items.push({ kind: 'line', layer: 2, pts: [[x, rorTop + rorH - fs * 0.5], [x, rorTop + rorH]], color: THEME.textMute, width: 1.5 });
      const text = `${k.kind === 'heat' ? '火' : '風'}${k.value}`;
      const tw = textWidth(text, size);
      const lx = Math.max(pad.l, Math.min(W - pad.r - tw, x - tw / 2));
      const row = rows[k.kind];
      const prev = row[row.length - 1];
      if (prev && lx < prev + 3) continue;
      row.push(lx + tw);
      items.push({ kind: 'text', layer: 6, role: 'knob', x: lx, y: rowY2[k.kind], text, size, color: k.kind === 'heat' ? THEME.text : THEME.textMute, align: 'left' });
    }
  }

  // --- live head: current point with surface ring ---
  const lastBt = [...(S.bt || [])].reverse().find((p) => p.tempC !== null);
  let head = null;
  if (lastBt && sec(lastBt.tMs) >= x0) {
    head = { x: xOf(sec(lastBt.tMs)), y: yBt(lastBt.tempC), tMs: lastBt.tMs };
    items.push({ kind: 'dot', layer: 7, x: head.x, y: head.y, r: 5, fill: THEME.bt, stroke: THEME.surface, strokeW: 2 });
  }
  const lastRor = [...(S.ror || [])].reverse().find((p) => p.ror !== null);
  if (lastRor && sec(lastRor.tMs) >= x0) {
    items.push({ kind: 'dot', layer: 7, x: xOf(sec(lastRor.tMs)), y: yRor(lastRor.ror), r: 4, fill: THEME.ror, stroke: THEME.surface, strokeW: 2 });
  }

  // --- crosshair readout (touch-and-hold) ---
  if (S.cursorSec !== null && S.cursorSec !== undefined && S.cursorSec >= x0 && S.cursorSec <= x1) {
    const cx = xOf(S.cursorSec);
    items.push({ kind: 'line', layer: 8, pts: [[cx, btTop], [cx, rorTop + rorH]], color: THEME.text, width: 1 });
    const near = (arr, get) => {
      let best = null;
      for (const p of arr || []) {
        const d = Math.abs(sec(p.tMs) - S.cursorSec);
        if (get(p) !== null && (!best || d < best.d)) best = { d, v: get(p) };
      }
      return best && best.d <= 2 ? best.v : null;
    };
    const bt = near(S.bt, (p) => p.tempC);
    const rr = near(S.ror, (p) => p.ror);
    const lines = [fmtMmSs(S.cursorSec), bt !== null ? `豆溫 ${bt.toFixed(1)}°` : '豆溫 缺測', rr !== null ? `升溫率 ${rr.toFixed(1)}` : '升溫率 —'];
    if (S.ref) {
      const r = S.ref.bt.find((p) => Math.abs(p.sec - S.cursorSec) < 1.01);
      if (r && bt !== null) lines.push(`比參考 ${bt - r.tempC >= 0 ? '+' : ''}${(bt - r.tempC).toFixed(1)}°`);
    }
    const size = fs * 0.95;
    const bw = Math.max(...lines.map((l) => textWidth(l, size))) + 14;
    const bh = lines.length * size * 1.35 + 8;
    const bx = cx + bw + 12 > W - pad.r ? cx - bw - 8 : cx + 8;
    items.push({ kind: 'rect', layer: 9, x: bx, y: btTop + 4, w: bw, h: bh, fill: 'rgba(7,18,14,0.94)', stroke: THEME.axis, radius: 6 });
    lines.forEach((l, k) => items.push({ kind: 'text', layer: 9, role: 'tooltip', x: bx + 7, y: btTop + 4 + size * 1.2 + k * size * 1.35, text: l, size, color: THEME.text, align: 'left' }));
  }

  items.sort((a, b) => a.layer - b.layer);
  return { w: W, h: H, items, head, panels: { bt: { top: btTop, h: btH, dataH: btDataH }, ror: { top: rorTop, h: rorH }, left: pad.l, right: W - pad.r }, xOf, secAtX: (x) => x0 + ((x - pad.l) / plotW) * (x1 - x0) };
}

export function paintCanvas(ctx, scene, dpr = 1) {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = THEME.surface;
  ctx.fillRect(0, 0, scene.w, scene.h);
  for (const it of scene.items) {
    if (it.kind === 'rect') {
      ctx.fillStyle = it.fill;
      if (it.radius) {
        const r = it.radius;
        ctx.beginPath();
        ctx.moveTo(it.x + r, it.y);
        ctx.arcTo(it.x + it.w, it.y, it.x + it.w, it.y + it.h, r);
        ctx.arcTo(it.x + it.w, it.y + it.h, it.x, it.y + it.h, r);
        ctx.arcTo(it.x, it.y + it.h, it.x, it.y, r);
        ctx.arcTo(it.x, it.y, it.x + it.w, it.y, r);
        ctx.closePath();
        ctx.fill();
        if (it.stroke) { ctx.strokeStyle = it.stroke; ctx.lineWidth = 1; ctx.stroke(); }
      } else {
        ctx.fillRect(it.x, it.y, it.w, it.h);
      }
    } else if (it.kind === 'line') {
      ctx.strokeStyle = it.color;
      ctx.lineWidth = it.width;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.setLineDash(it.dash || []);
      ctx.beginPath();
      it.pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (it.kind === 'dot') {
      ctx.beginPath();
      ctx.arc(it.x, it.y, it.r, 0, Math.PI * 2);
      ctx.fillStyle = it.fill;
      ctx.fill();
      if (it.stroke) { ctx.strokeStyle = it.stroke; ctx.lineWidth = it.strokeW || 2; ctx.stroke(); }
    } else if (it.kind === 'text') {
      ctx.font = `${it.role === 'event' ? '600 ' : ''}${it.size}px ${THEME.font}`;
      ctx.textAlign = it.align || 'left';
      let x = it.x;
      if (it.swatch) {
        ctx.fillStyle = it.swatch;
        ctx.fillRect(x, it.y - it.size * 0.42, it.size * 0.9, 3);
        x += it.size * 1.2;
      }
      ctx.fillStyle = it.color;
      ctx.fillText(it.text, x, it.y);
    }
  }
  ctx.restore();
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function sceneToSvg(scene, title = '') {
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${scene.w} ${scene.h}" width="${scene.w}" height="${scene.h}" role="img" aria-label="${esc(title)}" font-family='${THEME.font}'>`];
  if (title) out.push(`<title>${esc(title)}</title>`);
  out.push(`<rect width="${scene.w}" height="${scene.h}" fill="${THEME.surface}"/>`);
  const f = (n) => Math.round(n * 10) / 10;
  for (const it of scene.items) {
    if (it.kind === 'rect') {
      out.push(`<rect x="${f(it.x)}" y="${f(it.y)}" width="${f(it.w)}" height="${f(it.h)}" fill="${it.fill}"${it.radius ? ` rx="${it.radius}"` : ''}${it.stroke ? ` stroke="${it.stroke}"` : ''}/>`);
    } else if (it.kind === 'line') {
      out.push(`<polyline fill="none" stroke="${it.color}" stroke-width="${it.width}" stroke-linejoin="round" stroke-linecap="round"${it.dash ? ` stroke-dasharray="${it.dash.join(' ')}"` : ''} points="${it.pts.map(([x, y]) => `${f(x)},${f(y)}`).join(' ')}"/>`);
    } else if (it.kind === 'dot') {
      out.push(`<circle cx="${f(it.x)}" cy="${f(it.y)}" r="${it.r}" fill="${it.fill}"${it.stroke ? ` stroke="${it.stroke}" stroke-width="${it.strokeW || 2}"` : ''}/>`);
    } else if (it.kind === 'text') {
      const anchor = it.align === 'right' ? 'end' : it.align === 'center' ? 'middle' : 'start';
      let x = it.x;
      if (it.swatch) {
        out.push(`<rect x="${f(x)}" y="${f(it.y - it.size * 0.42)}" width="${f(it.size * 0.9)}" height="3" fill="${it.swatch}"/>`);
        x += it.size * 1.2;
      }
      out.push(`<text x="${f(x)}" y="${f(it.y)}" font-size="${f(it.size)}" fill="${it.color}" text-anchor="${anchor}"${it.role === 'event' ? ' font-weight="600"' : ''}>${esc(it.text)}</text>`);
    }
  }
  out.push('</svg>');
  return out.join('');
}
