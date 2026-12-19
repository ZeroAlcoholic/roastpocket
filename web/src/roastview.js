// Turns roast state into the chart model (pure; no DOM). Shared by the live screen,
// the post-batch summary and the simulation report, so all three draw the same thing.

import { fmtMmSs } from './chart.js';
import { gapBridges, bridgedTempAt } from './gapfill.js';

// [btMin, btMax] around the given temperatures: 8 °C of margin, snapped out to 25 °C, at
// least 50 °C apart. No temperatures: undefined (the chart keeps its default range).
export function btRange(temps) {
  const v = temps.filter((t) => typeof t === 'number' && Number.isFinite(t));
  if (!v.length) return {};
  const lo = Math.max(0, Math.floor((Math.min(...v) - 8) / 25) * 25);
  let hi = Math.ceil((Math.max(...v) + 8) / 25) * 25;
  if (hi - lo < 50) hi = lo + 50;
  return { btMin: lo, btMax: hi };
}

const EVENT_LABEL = { charge: '入豆', tp: '回溫', dryEnd: '轉黃', fc: '一爆', sc: '二爆', drop: '下豆' };

// opts:
//   samples, ror (olsRorSeries output), nowMs
//   chargeMs, dryEndMs, fcMs, scMs, dropMs (confirmed, session ms) - any may be null
//   tp: { tMs, tempC } | null; dryEndAuto: { tMs, tempC } | null (150 °C crossing)
//   fcAuto: { tMs, tempC } | null (untapped first crack at this probe's crack temperature)
//   pending: [{ type, tMs, tempC }] detector suggestions awaiting a tap
//   ref: { bt: [{sec,tempC}], ror: [{sec,ror}], label } | null
//   targetDropC, targetChargeC, targetChargeLabel (default 目標入豆), rorNow, cursorSec
//   knobs: [{ tMs, kind: 'heat'|'air', value }] recorded knob settings (optional)
export function buildChartModel(o) {
  const nowMs = o.nowMs;
  // bridge: an event inside a reading gap sits on the bridge, not on the next reading after
  // it. Not for charge or drop: there the gap joins the empty drum to the beans.
  const tempAt = (tMs, bridge = true) => {
    let best = null;
    for (const s of o.samples) {
      if (s.status !== 'ok' || typeof s.tempC !== 'number') continue;
      if (!best || Math.abs(s.tMs - tMs) < Math.abs(best.tMs - tMs)) best = s;
      if (s.tMs > tMs + 2000) break;
    }
    if (bridge && (!best || Math.abs(best.tMs - tMs) > 3000)) {
      const bridged = bridgedTempAt(o.samples, tMs);
      if (bridged !== null) return bridged;
    }
    return best ? best.tempC : null;
  };
  const events = [];
  const targets = [];
  let originMs;
  let startSec;
  let endSec;
  let phases = [];
  let projection = null;

  if (o.chargeMs !== null && o.chargeMs !== undefined) {
    originMs = o.chargeMs;
    const endMs = o.dropMs ?? nowMs;
    const nowSec = (endMs - originMs) / 1000;
    const refEnd = o.ref && o.ref.bt.length ? o.ref.bt[o.ref.bt.length - 1].sec : 0;
    // Window grows in whole minutes so the plot does not creep every second.
    const need = Math.max(nowSec + (o.dropMs ? 20 : 90), refEnd + 20, 360);
    endSec = Math.ceil(need / 60) * 60;
    startSec = -30;
    const rel = (tMs) => (tMs - originMs) / 1000;
    // Labels carry name + time only; the dot sits on the curve at the event temperature,
    // and the exact temperatures are in the crosshair readout and the batch summary.
    // approx: not tapped, taken from the temperature (shown with ≈).
    const lab = (key, tMs, tempC, pending = false, approx = false) => {
      const time = key === 'charge' ? '' : ` ${fmtMmSs(rel(tMs))}`;
      events.push({ key, tMs, tempC, pending, label: `${EVENT_LABEL[key]}${approx ? '≈' : ''}${time}${pending ? ' ?' : ''}` });
    };
    lab('charge', o.chargeMs, tempAt(o.chargeMs, false));
    if (o.tp) lab('tp', o.tp.tMs, o.tp.tempC);
    const deMs = o.dryEndMs ?? (o.dryEndAuto ? o.dryEndAuto.tMs : null);
    if (o.dryEndMs != null) lab('dryEnd', o.dryEndMs, tempAt(o.dryEndMs));
    else if (o.dryEndAuto) lab('dryEnd', o.dryEndAuto.tMs, o.dryEndAuto.tempC, false, true);
    if (o.fcMs != null) lab('fc', o.fcMs, tempAt(o.fcMs));
    else if (o.fcAuto) lab('fc', o.fcAuto.tMs, o.fcAuto.tempC, false, true);
    // Phases run on the tapped first crack, else on its estimate (hints.js autoCrack).
    const fcAt = o.fcMs ?? (o.fcAuto ? o.fcAuto.tMs : null);
    if (o.scMs != null) lab('sc', o.scMs, tempAt(o.scMs));
    if (o.dropMs != null) lab('drop', o.dropMs, tempAt(o.dropMs, false));

    // Phases: drying to DRY END (marked or 150 °C), Maillard to FC, development to now/DROP.
    const pct = (a, b) => (nowSec > 0 ? Math.round((100 * (b - a)) / nowSec) : 0);
    if (deMs !== null) {
      const de = rel(deMs);
      phases.push({ fromSec: 0, toSec: de, label: `${fmtMmSs(de)}·${pct(0, de)}%` });
      if (fcAt != null) {
        const fc = rel(fcAt);
        phases.push({ fromSec: de, toSec: fc, label: `${fmtMmSs(fc - de)}·${pct(de, fc)}%` });
        phases.push({ fromSec: fc, toSec: nowSec, label: `${fmtMmSs(nowSec - fc)}·${pct(fc, nowSec)}%` });
      } else {
        phases.push({ fromSec: de, toSec: nowSec, label: fmtMmSs(nowSec - de) });
      }
    } else {
      phases.push({ fromSec: 0, toSec: nowSec, label: fmtMmSs(nowSec) });
    }

    if (o.targetDropC) targets.push({ panel: 'bt', value: o.targetDropC, label: '目標下豆' });
    // Projection: current RoR held for 2 min (Artisan-style), only while roasting after TP.
    if (!o.dropMs && o.tp && typeof o.rorNow === 'number') {
      const last = [...o.samples].reverse().find((s) => s.status === 'ok');
      if (last) {
        const fromSec = rel(last.tMs);
        projection = { fromSec, fromC: last.tempC, toSec: fromSec + 120, toC: last.tempC + o.rorNow * 2 };
      }
    }
  } else {
    // Idle / preheat / between batches: last 3 minutes, time relative to now.
    originMs = nowMs;
    startSec = -180;
    endSec = 10;
    if (o.targetChargeC) targets.push({ panel: 'bt', value: o.targetChargeC, label: o.targetChargeLabel || '目標入豆' });
  }
  for (const p of o.pending || []) {
    if (p.tMs >= originMs + startSec * 1000) events.push({ key: p.type, tMs: p.tMs, tempC: p.tempC, pending: true, label: `${EVENT_LABEL[p.type] || p.type}?` });
  }

  const fromMs = originMs + startSec * 1000;
  const toMs = originMs + endSec * 1000;
  const inWin = (t) => t >= fromMs && t <= toMs;
  // Temperature range from what is drawn, in 25 °C steps, instead of a fixed 50-275 °C that
  // left a third of a small panel empty. During a roast 100 °C and 200 °C always count, so the
  // range holds still from charge to first crack and only moves if the roast leaves it.
  const temps = o.samples.filter((s) => inWin(s.tMs) && s.status === 'ok' && typeof s.tempC === 'number').map((s) => s.tempC);
  for (const tg of targets) temps.push(tg.value);
  if (o.chargeMs != null) {
    temps.push(100, 200);
    if (o.ref) for (const p of o.ref.bt) temps.push(p.tempC);
  }
  const range = btRange(temps);
  // RoR is meaningless while cold beans quench the probe: plot it once the 30 s window
  // lies fully past TP (or from 120 s when TP is not known yet).
  const rorFrom = o.tp ? o.tp.tMs + 30000 : (o.chargeMs != null ? o.chargeMs + 120000 : fromMs);
  return {
    originMs,
    startSec,
    endSec,
    btMin: range.btMin,
    btMax: range.btMax,
    bt: o.samples.filter((s) => inWin(s.tMs)).map((s) => ({ tMs: s.tMs, tempC: s.status === 'ok' ? s.tempC : null })),
    // Straight lines across reading gaps, drawn thin and dashed: estimated, not read.
    bridges: gapBridges(o.samples).filter((g) => g.to.tMs >= fromMs && g.from.tMs <= toMs),
    ror: (o.ror || []).filter((p) => inWin(p.tMs) && p.tMs >= rorFrom),
    ref: o.chargeMs != null ? o.ref || null : null,
    events,
    phases,
    targets,
    projection,
    // Changes before the window stay in: the chart shows the setting still in effect.
    knobs: o.knobs ? o.knobs.filter((k) => k.tMs <= toMs) : null,
    cursorSec: o.cursorSec ?? null
  };
}
