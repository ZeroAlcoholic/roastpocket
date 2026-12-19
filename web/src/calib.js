// Personal calibration from the batches this phone has already recorded. Published
// temperatures (first crack "at 196 °C") belong to other probes; the same beans read
// several degrees apart on different probes and mountings, so this probe's own taps are
// the reference wherever there are enough of them.
// Pure: rows are sheet rows (sync.js summary_rows) from the outbox, newest session first.

import { FC_EST_C, DRY_END_C } from './profile.js';

// Fewer tapped first cracks than this and the published default is used.
export const MIN_MARKED = 3;

const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// sessions: [{ sessionId, rows }] newest first. Drills (SIM_) never count: their probe is a
// model. A first crack counts only when it was tapped (no fc_est flag).
export function personalCalib(sessions) {
  const real = (sessions || []).filter((s) => s && !String(s.sessionId || '').startsWith('SIM_'));
  const fcTaps = [];
  const lastDrop = new Map();
  const lastCharge = new Map();
  for (const s of real) {
    const rows = [...(s.rows || [])].sort((a, b) => (Number(b.batch) || 0) - (Number(a.batch) || 0));
    for (const r of rows) {
      const flags = String(r.shape_flags || '');
      const fc = num(r.fc_c);
      if (fc !== null && Number.isFinite(fc) && !/\bfc_est\b/.test(flags)) fcTaps.push(fc);
      const drop = num(r.drop_c);
      const bean = String(r.bean_name || '');
      const named = bean && bean !== '臨時豆';
      if (named && drop !== null && Number.isFinite(drop) && !lastDrop.has(bean)) lastDrop.set(bean, drop);
      const charge = num(r.charge_c);
      if (named && charge !== null && Number.isFinite(charge) && !lastCharge.has(bean)) lastCharge.set(bean, charge);
    }
  }
  const fcMed = fcTaps.length >= MIN_MARKED ? median(fcTaps) : null;
  return {
    fcC: fcMed !== null ? Math.round(fcMed * 10) / 10 : FC_EST_C,
    fcSource: fcMed !== null ? `taps:${fcTaps.length}` : 'default',
    dryC: DRY_END_C,
    lastDropByBean: Object.fromEntries(lastDrop),
    lastChargeByBean: Object.fromEntries(lastCharge)
  };
}

// This session's rows, rebuilt from its batches (extractBatches): one per batch that has a
// drop now, so a drop taken back stops counting and a resumed session keeps its finished
// batches. cache: Map batch -> { dropMs, row }; profileOf(b) is called only for a new drop.
export function liveCalibRows(batches, cache, profileOf) {
  const next = new Map();
  for (const b of batches || []) {
    if (!b.charge || !b.drop) continue;
    const had = cache && cache.get(b.batch);
    if (had && had.dropMs === b.drop.press_ms && had.row.bean_name === (b.beanName || '')) { next.set(b.batch, had); continue; }
    next.set(b.batch, { dropMs: b.drop.press_ms, row: rowFromProfile(b.batch, b.beanName, profileOf(b)) });
  }
  return next;
}

// A finished batch, added to the calibration rows so the next batch of the same session
// already learns from it.
export function rowFromProfile(batch, beanName, p) {
  return {
    batch,
    bean_name: beanName || '',
    charge_c: p && p.charge ? p.charge.tempC : '',
    fc_c: p && p.fc ? p.fc.tempC : '',
    drop_c: p && p.drop ? p.drop.tempC : '',
    shape_flags: p && p.fc && p.fc.source !== 'marked' ? 'fc_est' : ''
  };
}
