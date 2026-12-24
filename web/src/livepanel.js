// Live-screen panels around the chart (DOM only, no roast logic):
//   - flow stepper: where the batch is and which tap comes next
//   - phase bar: drying / Maillard / development split with the DTR target tick
//   - suggestion bar: a detected CHARGE/DROP waiting for one confirming tap
//   - batch summary card: the post-roast numbers, with curve-shape findings
// Status findings always carry an icon and a word; color is never the only cue.

import { fmtMmSs, textWidth } from './chart.js';
import { FC_EST_C } from './profile.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Panels re-render only when their content changes: replacing innerHTML every second
// would restart every CSS transition and animation, so updates touch text and widths only.
function setOnce(el, key, html) {
  if (el.dataset.key === key) return false;
  el.dataset.key = key;
  el.innerHTML = html;
  return true;
}

// state: { live, charged, tpSec, dryEndSec, dryEndAuto, fcSec, dropped, nowSec, sessionOpen }
export function renderStepper(el, st) {
  const steps = [
    { key: 'charge', name: '入豆', done: st.charged, time: st.charged ? '0:00' : '' },
    { key: 'tp', name: '回溫點', done: st.tpSec != null, time: st.tpSec != null ? fmtMmSs(st.tpSec) : '自動' },
    { key: 'yellow', name: '轉黃', done: st.dryEndSec != null, time: st.dryEndSec != null ? fmtMmSs(st.dryEndSec) : (st.dryEndAuto != null ? `150° ${fmtMmSs(st.dryEndAuto)}` : '') },
    { key: 'crack', name: '一爆', done: st.fcSec != null, time: st.fcSec != null ? fmtMmSs(st.fcSec) : (st.fcAuto != null ? `≈${fmtMmSs(st.fcAuto)}` : '') },
    { key: 'drop', name: '下豆', done: st.dropped, time: st.dropped && st.nowSec != null ? fmtMmSs(st.nowSec) : '' }
  ];
  let next = null;
  if (st.sessionOpen) {
    if (!st.live) next = 'charge';
    // An estimated mark (150 °C yellow, first crack at this probe's temperature) moves the
    // highlight on: a forgotten tap must not keep pointing back at itself.
    else if (st.fcSec == null && st.dryEndSec == null && st.dryEndAuto == null) next = st.tpSec == null ? 'tp' : 'yellow';
    else if (st.fcSec == null && st.fcAuto == null) next = 'crack';
    else next = 'drop';
  }
  const html = steps.map((s) => {
    const cls = s.done ? 'done' : s.key === next ? 'next' : '';
    return `<li class="${cls}" data-step="${s.key}"><span class="st-name">${s.name}</span><span class="st-time">${esc(s.time)}</span></li>`;
  }).join('');
  setOnce(el, html, html);
  return next;
}

// Bean glyph tinted by temperature: an illustration of roast progress, not a color measurement.
const BEAN_STOPS = [[25, [118, 140, 92]], [150, [196, 186, 120]], [175, [205, 150, 70]], [196, [160, 100, 52]], [215, [110, 66, 38]], [235, [62, 38, 26]]];
export function beanColor(tempC) {
  const t = Math.max(BEAN_STOPS[0][0], Math.min(BEAN_STOPS[BEAN_STOPS.length - 1][0], tempC));
  for (let k = 1; k < BEAN_STOPS.length; k++) {
    const [t1, c1] = BEAN_STOPS[k];
    const [t0, c0] = BEAN_STOPS[k - 1];
    if (t <= t1) {
      const f = (t - t0) / (t1 - t0);
      return `rgb(${c0.map((v, i) => Math.round(v + (c1[i] - v) * f)).join(',')})`;
    }
  }
  return 'rgb(62,38,26)';
}

// Pure numbers behind the phase bar (testable without a DOM).
export function phaseBarModel(p) {
  const T = p.totalSec;
  const de = p.deSec != null ? Math.min(p.deSec, T) : null;
  const fc = p.fcSec != null ? Math.min(p.fcSec, T) : null;
  const pct = (a) => (100 * a) / T;
  // Each segment carries its label from longest to shortest; the painter shows the
  // longest one that fits the segment's width (a clipped label reads as a wrong number).
  const segs = { dry: [0, []], mai: [0, []], dev: [0, []], todo: [0, []] };
  const lab = (name, sec, p) => (p === null ? [`${name} ${fmtMmSs(sec)}`, fmtMmSs(sec)] : [`${name} ${fmtMmSs(sec)} · ${p}%`, `${name} ${p}%`, `${p}%`]);
  if (de == null) segs.dry = [T, lab('乾燥', T, null)];
  else {
    segs.dry = [de, lab('乾燥', de, Math.round(pct(de)))];
    if (fc == null) segs.mai = [T - de, lab('梅納', T - de, null)];
    else {
      segs.mai = [fc - de, lab('梅納', fc - de, Math.round(pct(fc - de)))];
      segs.dev = [T - fc, lab('發展', T - fc, pct(T - fc).toFixed(1))];
    }
  }
  let eta = '';
  let etaShort = '';
  let scale = T;
  let targetAt = null;
  if (fc != null && p.targetDtr > 0 && p.targetDtr < 60) {
    const etaSec = fc / (1 - p.targetDtr / 100);
    const left = etaSec - T;
    eta = p.dropped
      ? `發展比 ${pct(T - fc).toFixed(1)}% · 目標 ${p.targetDtr}%`
      : left > 0
        ? `${p.targetDtr}% @ ${fmtMmSs(etaSec)} · 剩 ${fmtMmSs(left)}`
        : `已達 ${p.targetDtr}% · ${fmtMmSs(etaSec)}`;
    etaShort = p.dropped ? '' : left > 0 ? `剩 ${fmtMmSs(left)}` : `已達 ${p.targetDtr}%`;
    scale = Math.max(T, etaSec);
    targetAt = etaSec;
    if (etaSec > T) segs.todo = [etaSec - T, []];
  }
  return { segs, eta, etaShort, scale, targetAt };
}

// Longest label that fits widthPx (12 px text, 6 px padding each side), or ''.
export function fitLabel(variants, widthPx, size = 12) {
  // +4 px slack: the width is an estimate, and a clipped label reads as a wrong number.
  return variants.find((v) => textWidth(v, size) + 16 <= widthPx) || '';
}

// p: { totalSec, deSec, fcSec, targetDtr, dropped, tempC }
export function renderPhaseBar(el, p) {
  if (!p || !(p.totalSec > 0)) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  setOnce(el, 'skeleton', `<div class="pb-row"><svg class="bean" viewBox="0 0 24 32" aria-hidden="true"><ellipse cx="12" cy="16" rx="10" ry="14"/><path d="M12 3 C7 11 17 21 12 29" fill="none" stroke="rgba(0,0,0,0.45)" stroke-width="1.8" stroke-linecap="round"/></svg>
    <div class="pb-track"><span class="pb-seg dry"><em></em></span><span class="pb-seg mai"><em></em></span><span class="pb-seg dev"><em></em></span><span class="pb-seg todo"></span><i class="pb-target"></i></div><span class="pb-eta-s"></span></div><div class="pb-eta"></div>`);
  const { segs, eta, etaShort, scale, targetAt } = phaseBarModel(p);
  const etaS = el.querySelector('.pb-eta-s');
  if (etaS.textContent !== etaShort) etaS.textContent = etaShort;
  // Width is read after the short ETA is set: in landscape it shares the row with the track.
  // Segments are separated by 2 px gaps that the percentages do not include.
  const shown = Object.values(segs).filter((x) => x[0] > 0).length;
  const trackPx = el.querySelector('.pb-track').clientWidth - 2 * Math.max(0, shown - 1);
  for (const k of Object.keys(segs)) {
    const node = el.querySelector(`.pb-seg.${k}`);
    node.style.width = `${((100 * segs[k][0]) / scale).toFixed(2)}%`;
    node.style.display = segs[k][0] > 0 ? '' : 'none';
    const em = node.querySelector('em');
    const text = fitLabel(segs[k][1], (trackPx * segs[k][0]) / scale);
    if (em && em.textContent !== text) em.textContent = text;
  }
  const tick = el.querySelector('.pb-target');
  tick.style.display = targetAt == null ? 'none' : '';
  if (targetAt != null) tick.style.left = `${((100 * targetAt) / scale).toFixed(1)}%`;
  const etaEl = el.querySelector('.pb-eta');
  if (etaEl.textContent !== eta) etaEl.textContent = eta;
  if (typeof p.tempC === 'number') el.querySelector('.bean ellipse').setAttribute('fill', beanColor(p.tempC));
}

// s: { type, tMs, tempC, agoSec, method } | null
export function renderSuggestion(el, s, { onConfirm, onDismiss }) {
  if (!s) {
    el.classList.add('hidden');
    el.dataset.key = '';
    el.innerHTML = '';
    return;
  }
  const name = s.type === 'charge' ? '入豆' : '下豆';
  el.classList.remove('hidden');
  if (setOnce(el, `${s.type}@${s.tMs}`, `<div class="sg-text"><b>偵測到${name}</b><span class="sg-ago"></span></div>
    <button class="sg-ok" type="button">確認${name}</button><button class="sg-no" type="button" aria-label="不是">不是</button>`)) {
    el.querySelector('.sg-ok').onclick = () => onConfirm(s);
    el.querySelector('.sg-no').onclick = () => onDismiss(s);
  }
  el.querySelector('.sg-ago').textContent = `${Math.round(s.agoSec)} 秒前 · ${s.tempC != null ? s.tempC.toFixed(1) + ' °C' : ''}`;
}

const flag = (level, icon, text) => `<li class="fl ${level}"><span class="fl-i" aria-hidden="true">${icon}</span>${esc(text)}</li>`;

// Curve-shape findings in plain words; thresholds live in profile.js SHAPE.
export function shapeFindings(p) {
  const out = [];
  const s = p.shape || {};
  if (s.crash && s.crash.detected) out.push(flag('serious', '▲', `一爆後升溫率崩落：60 秒內 ${s.crash.fromRor.toFixed(1)} → ${s.crash.toRor.toFixed(1)} °C/分`));
  if (s.flick && s.flick.detected) out.push(flag('warning', '!', `下豆前升溫率回升 ${s.flick.riseC.toFixed(1)} °C/分（上揚）`));
  if (s.stall && s.stall.detected) out.push(flag('serious', '▲', `升溫率 ≤ 1 °C/分 持續 ${Math.round(s.stall.sec)} 秒（停滯，有烘烤味風險）`));
  if (p.fc && !out.length) out.push(flag('good', '✓', '一爆後無崩落、上揚或停滯'));
  // Whether a RoR that climbs into first crack is a fault is contested, and it depends on
  // where the probe sits: it is reported as a number and the roaster judges it by the cup.
  if (s.preFcBump && s.preFcBump.detected) out.push(flag('note', '↗', `一爆前升溫率上升 ${s.preFcBump.riseC.toFixed(1)} °C/分`));
  if (p.maxGapSec > 2) out.push(flag('warning', '!', `資料缺口最長 ${p.maxGapSec} 秒（該段不計升溫率）`));
  return out.join('');
}

const row = (k, v) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;
const tv = (o) => (o ? `${fmtMmSs(o.sec)}<small>${o.tempC != null ? ` ${o.tempC.toFixed(1)}°` : ''}</small>` : '—');
const num = (v, unit = '', d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(d)}${unit}`);

// detectedNote: button vs detection offsets ("下豆 +2s"); ambient: outdoor reading or null.
const kpi = (label, value, sub = '') => `<div class="kpi"><span>${label}</span><b>${esc(value)}</b>${sub ? `<em>${esc(sub)}</em>` : ''}</div>`;
const deg = (x) => (x !== null && x !== undefined ? `${x.toFixed(1)}°` : '');

// Top row of the batch summary: what a roaster reads first. First crack to drop is the
// development: its time, its temperature rise and its share of the roast.
export function summaryKpis(p) {
  const signed = (x) => (x !== null && x !== undefined ? `${x >= 0 ? '+' : ''}${x.toFixed(1)}°` : '');
  return [
    ['總時間', p.totalSec != null ? fmtMmSs(p.totalSec) : '—', p.charge && p.charge.tempC !== null ? `入豆 ${deg(p.charge.tempC)}` : ''],
    [p.fc && p.fc.source !== 'marked' ? '一爆（估）' : '一爆', p.fc ? fmtMmSs(p.fc.sec) : '—', p.fc ? deg(p.fc.tempC) : ''],
    ['一爆→下豆', p.devSec != null ? fmtMmSs(p.devSec) : '—', p.devSec != null ? [signed(p.devDeltaC), p.dtrPct != null ? `${p.dtrPct.toFixed(1)}%` : ''].filter(Boolean).join(' · ') : ''],
    ['下豆', p.drop && p.drop.tempC !== null ? deg(p.drop.tempC) : '—', p.sc ? `二爆 ${fmtMmSs(p.sc.sec)} ${deg(p.sc.tempC)}`.trim() : '']
  ];
}

// Phase split as one ribbon: the shape of the roast at a glance, numbers in the table below.
function phaseRibbon(ph) {
  const parts = [['dry', ph.drying], ['mai', ph.maillard], ['dev', ph.development]].filter(([, x]) => x && x.pct > 0);
  if (!parts.length) return '';
  return `<div class="ribbon" aria-hidden="true">${parts.map(([k, x]) => `<span class="pb-seg ${k}" style="width:${x.pct.toFixed(1)}%"><em>${x.pct >= 12 ? `${x.pct.toFixed(0)}%` : ''}</em></span>`).join('')}</div>`;
}

// onNameBean: a button (nameBeanLabel: 補記豆款 / 改豆款) that sets the batch's bean.
export function renderSummary(el, p, { title, refDelta = null, detectedNote = '', ambient = null, onNameBean = null, nameBeanLabel = '補記豆款' } = {}) {
  if (!p) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  const ph = p.phases || {};
  const phaseRow = (name, x) => (x
    ? `<tr><th>${name}</th><td>${fmtMmSs(x.sec)}</td><td>${x.pct.toFixed(0)}%</td><td>${num(x.deltaC, '°')}</td><td>${num(x.ror)}</td></tr>`
    : `<tr><th>${name}</th><td colspan="4">—</td></tr>`);
  el.innerHTML = `
    <div class="sum-head"><h3>${esc(title || '本鍋摘要')}</h3>${onNameBean ? `<button class="btn-sm ${nameBeanLabel === '補記豆款' ? 'primary ' : ''}sum-bean" type="button">${esc(nameBeanLabel)}</button>` : ''}<button class="btn-sm sum-close" type="button">收合</button></div>
    <div class="kpis">
      ${summaryKpis(p).map(([l, v, s]) => kpi(l, v, s)).join('')}
    </div>
    ${phaseRibbon(ph)}
    <ul class="flags">${shapeFindings(p)}</ul>
    <table class="kv">
      ${row('入豆溫', num(p.charge.tempC, ' °C'))}
      ${row('回溫點', tv(p.tp))}
      ${row(p.dryEnd && p.dryEnd.source === 'marked' ? '轉黃' : '乾燥結束 150°', tv(p.dryEnd))}
      ${row(p.fc && p.fc.source !== 'marked' ? `一爆（估 ${p.fc.estC ?? FC_EST_C}°）` : '一爆', tv(p.fc))}
      ${p.sc ? row('二爆', tv(p.sc)) : ''}
      ${row('下豆', tv(p.drop))}
      ${row('發展', p.devSec != null ? `${fmtMmSs(p.devSec)} · ${p.dtrPct.toFixed(1)}% · ΔT ${num(p.devDeltaC, '°')}` : '—')}
      ${row('升溫率 一爆/下豆/峰', `${num(p.rorAtFc)} / ${num(p.rorAtDrop)} / ${num(p.peakRor)}`)}
      ${row('AUC', p.auc != null ? `${p.auc} °C·分` : '—')}
      ${refDelta ? row('比參考鍋', `RMS ${refDelta.rmseC.toFixed(1)}° · 最大 ${refDelta.maxAbsC.toFixed(1)}° @ ${fmtMmSs(refDelta.maxAtSec)}`) : ''}
      ${p.weightLossPct != null ? row('失重', `${p.weightLossPct.toFixed(1)}%`) : ''}
      ${ambient ? row('室外', `${ambient.tempC.toFixed(1)}° · ${Math.round(ambient.rhPct)}% · ${Math.round(ambient.hPa)} hPa`) : ''}
      ${detectedNote ? row('按鍵 vs 偵測', esc(detectedNote)) : ''}
    </table>
    <table class="phases"><thead><tr><th>階段</th><th>時間</th><th>占比</th><th>ΔT</th><th>升溫率</th></tr></thead>
      <tbody>${phaseRow('乾燥', ph.drying)}${phaseRow('梅納', ph.maillard)}${phaseRow('發展', ph.development)}</tbody></table>`;
  el.querySelector('.sum-close').onclick = () => el.classList.add('hidden');
  if (onNameBean) el.querySelector('.sum-bean').onclick = onNameBean;
}
