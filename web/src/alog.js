// Artisan 5.x native .alog exporter (Python dict literal format).
// Produces one .alog file per completed (or started) batch with BT curve and human events.

import { computeProfile, AUC_BASE_C } from './profile.js';
import { KNOBS } from './knobs.js';

// Artisan 'computed' dict (key names from Artisan computedProfileInformation). Only values
// this machine can know are written: BT-only, so every *_ET key is left out.
function pyVal(v) {
  return v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? null : v;
}

function alogComputed(p, slice, chargeIdx) {
  if (!p) return null;
  const c = {};
  const put = (k, v) => { if (pyVal(v) !== null) c[k] = Number(Number(v).toFixed(2)); };
  put('CHARGE_BT', p.charge.tempC);
  if (p.tp) {
    put('TP_time', p.tp.sec);
    put('TP_BT', p.tp.tempC);
    const tMs = slice[chargeIdx].tMs + p.tp.sec * 1000;
    put('TP_idx', slice.findIndex((s) => s.tMs >= tMs));
  }
  if (p.dryEnd) { put('DRY_time', p.dryEnd.sec); put('DRY_BT', p.dryEnd.tempC); }
  if (p.fc && p.fc.source === 'marked') { put('FCs_time', p.fc.sec); put('FCs_BT', p.fc.tempC); }
  if (p.sc) { put('SCs_time', p.sc.sec); put('SCs_BT', p.sc.tempC); }
  if (p.drop) { put('DROP_time', p.drop.sec); put('DROP_BT', p.drop.tempC); put('totaltime', p.drop.sec); }
  const ph = p.phases || {};
  const phase = (name, key) => {
    const x = ph[key];
    if (!x) return;
    put(`${name}phasetime`, x.sec);
    put(`${name}_phase_delta_temp`, x.deltaC);
    put(`${name}_phase_ror`, x.ror);
  };
  // Phases split at first crack only when first crack was tapped (an estimate is not an
  // Artisan event; the app's own summary shows it, marked as estimated).
  const fcMarked = !!(p.fc && p.fc.source === 'marked');
  phase('dry', 'drying');
  if (fcMarked) {
    phase('mid', 'maillard');
    phase('finish', 'development');
  }
  if (p.aucPhases) {
    put('dry_phase_AUC', p.aucPhases.drying);
    if (fcMarked) {
      put('mid_phase_AUC', p.aucPhases.maillard);
      put('finish_phase_AUC', p.aucPhases.development);
    }
  }
  put('total_ror', p.totalRor);
  if (fcMarked) put('fcs_ror', p.rorAtFc);
  put('AUC', p.auc);
  if (p.auc !== null) { c.AUCbase = AUC_BASE_C; c.AUCbegin = 'TP'; }
  put('weight_loss', p.weightLossPct);
  return c;
}

// The phone's local date as YYYY-MM-DD, like roastdate and roasttime. The UTC date is the
// day before until 08:00 in Taiwan.
export function localIsoDate(ms) {
  const d = new Date(ms);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// Artisan stores an event value v (0..100) internally as v/10 + 1 (0 stays 0); see Artisan
// util.events_external_to_internal_value. Writing v itself would show 3 as "20" in Artisan.
export function artisanEventValue(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`event value is not a number: ${v}`);
  if (n === 0) return 0;
  return n > 0 ? n / 10 + 1 : n / 10 - 1;
}

function pyDict(obj) {
  return `{${Object.entries(obj).map(([k, v]) => `${pyStr(k)}: ${typeof v === 'string' ? pyStr(v) : v}`).join(', ')}}`;
}

function pyStr(s) {
  const text = String(s == null ? '' : s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
  return `'${text}'`;
}

function nearestIndex(samples, targetMs) {
  if (!samples.length || targetMs == null) return -1;
  let bestIdx = 0;
  let bestDiff = Math.abs(samples[0].tMs - targetMs);
  for (let i = 1; i < samples.length; i++) {
    const diff = Math.abs(samples[i].tMs - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function buildAlog(batchInfo, allSamples, sessionMeta = {}) {
  if (!batchInfo || !batchInfo.charge) return null;
  const chargeMs = batchInfo.charge.press_ms;
  const dropMs = batchInfo.drop ? batchInfo.drop.press_ms : (
    allSamples.length ? allSamples[allSamples.length - 1].tMs : chargeMs
  );
  // Keep 15s pre-charge and 15s post-drop context when available.
  const winStart = Math.max(0, chargeMs - 15000);
  const winEnd = dropMs + 15000;
  const slice = allSamples.filter((s) => s.tMs >= winStart && s.tMs <= winEnd);
  if (!slice.length) return null;

  const baseMs = slice[0].tMs;
  const timex = slice.map((s) => Number(((s.tMs - baseMs) / 1000).toFixed(2)));
  const temp1 = slice.map(() => -1.0); // EL600 has no ET probe
  const temp2 = slice.map((s) => (s.status === 'ok' && typeof s.tempC === 'number' ? Number(s.tempC.toFixed(1)) : -1.0));

  const chargeIdx = nearestIndex(slice, chargeMs);
  const yellowIdx = batchInfo.yellow ? nearestIndex(slice, batchInfo.yellow.press_ms) : 0;
  const crackIdx = batchInfo.crack ? nearestIndex(slice, batchInfo.crack.press_ms) : 0;
  const crack2Idx = batchInfo.crack2 ? nearestIndex(slice, batchInfo.crack2.press_ms) : 0;
  const dropIdx = batchInfo.drop ? nearestIndex(slice, dropMs) : 0;
  // Artisan timeindex: [CHARGE, DRY_END, FCs, FCe, SCs, SCe, DROP, COOL]
  const timeindex = [chargeIdx, yellowIdx, crackIdx, 0, crack2Idx, 0, dropIdx, 0];

  const specialevents = [];
  const specialeventstype = [];
  const specialeventsvalue = [];
  const specialeventsStrings = [];
  const start = batchInfo.startKnobs || {};
  const atCharge = ['air', 'heat']
    .filter((k) => start[k] !== null && start[k] !== undefined)
    .map((k) => ({ event: k, value: start[k], press_ms: chargeMs, note: `${KNOBS[k].label} ${start[k]}（入豆時）` }));
  // Grouped knob changes are recorded when input stops, so record order can differ from
  // touch order; Artisan needs specialevents in time order.
  const adjustments = [...(batchInfo.adjustments || [])].sort((a, b) => a.press_ms - b.press_ms);
  for (const adj of [...atCharge, ...adjustments]) {
    // Outside the exported window the event has no place on this curve: skip, never clamp.
    if (adj.press_ms < slice[0].tMs || adj.press_ms > slice[slice.length - 1].tMs) continue;
    const idx = nearestIndex(slice, adj.press_ms);
    if (idx < 0) continue;
    // Artisan types: 0 = Air, 3 = Burner/Gas
    const etype = adj.event === 'air' ? 0 : 3;
    specialevents.push(idx);
    specialeventstype.push(etype);
    specialeventsvalue.push(artisanEventValue(adj.value));
    specialeventsStrings.push(adj.note || `${KNOBS[adj.event].label} ${adj.value}`);
  }

  const utc = new Date(batchInfo.charge.utc_ms || Date.now());
  const isoDate = localIsoDate(utc.getTime());
  const hhmmss = utc.toTimeString().slice(0, 8);
  const epoch = Math.floor(utc.getTime() / 1000);
  const tzOffset = -utc.getTimezoneOffset() * 60;
  const beanLabel = batchInfo.beanName || batchInfo.beanId || '未指定豆款';
  const title = `${beanLabel} #${batchInfo.batch}`;
  const inG = Number.isFinite(Number(batchInfo.inG)) ? Number(batchInfo.inG) : 0;

  const entries = [
    `'recording_version': 'EL600-PWA-1.0'`,
    `'roastertype': 'Rolltech EL'`,
    `'mode': 'C'`,
    `'roastdate': ${pyStr(utc.toDateString())}`,
    `'roastisodate': ${pyStr(isoDate)}`,
    `'roasttime': ${pyStr(hhmmss)}`,
    `'roastepoch': ${epoch}`,
    `'roasttzoffset': ${tzOffset}`,
    `'roastUUID': ${pyStr(`${sessionMeta.sessionId || 'session'}-b${batchInfo.batch}`)}`,
    `'title': ${pyStr(title)}`,
    `'beans': ${pyStr(beanLabel)}`,
    `'weight': [${inG}, 0, 'g']`,
    `'roastingnotes': ${pyStr(batchInfo.charge.note || '')}`,
    `'timex': [${timex.join(', ')}]`,
    `'temp1': [${temp1.join(', ')}]`,
    `'temp2': [${temp2.join(', ')}]`,
    `'timeindex': [${timeindex.join(', ')}]`,
    `'specialevents': [${specialevents.join(', ')}]`,
    `'specialeventstype': [${specialeventstype.join(', ')}]`,
    `'specialeventsvalue': [${specialeventsvalue.join(', ')}]`,
    `'specialeventsStrings': [${specialeventsStrings.map(pyStr).join(', ')}]`
  ];
  const p = computeProfile(allSamples, {
    chargeMs,
    yellowMs: batchInfo.yellow ? batchInfo.yellow.press_ms : null,
    crackMs: batchInfo.crack ? batchInfo.crack.press_ms : null,
    crack2Ms: batchInfo.crack2 ? batchInfo.crack2.press_ms : null,
    dropMs: batchInfo.drop ? dropMs : null
  }, { inG: batchInfo.inG, outG: batchInfo.outG, fcEstC: sessionMeta.fcEstC });
  const computed = alogComputed(p, slice, chargeIdx);
  const amb = sessionMeta.ambient ? sessionMeta.ambient[batchInfo.batch] : null;
  if (amb) {
    entries.push(`'ambientTemp': ${amb.tempC}`, `'ambient_humidity': ${amb.rhPct}`, `'ambient_pressure': ${amb.hPa}`);
  }
  if (computed && Object.keys(computed).length) entries.push(`'computed': ${pyDict(computed)}`);
  return `{\n  ${entries.join(',\n  ')}\n}\n`;
}
