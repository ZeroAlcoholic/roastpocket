// Roast profile metrics for one batch: the numbers specialty roasters, competition
// roasters and roast-curve researchers read after (and during) a roast.
//
// Definitions follow Artisan's computedProfileInformation() so values match what
// Artisan shows for the same .alog:
//   - TP: minimum BT between CHARGE and first crack (or DROP), on a 5-reading mean.
//   - Phases: drying CHARGE->DRY END, Maillard DRY END->FCs, development FCs->DROP.
//   - DRY END: the human "yellow" mark if present, else first BT >= 150 °C after TP
//     (Artisan's default phases[1]); the source is reported so the two are never mixed up.
//   - Phase RoR: drying (DE_BT - TP_BT)/(DE_t - TP_t), Maillard and development ΔT/phase time.
//   - AUC: area above 100 °C from TP to DROP in °C·min (Artisan defaults AUCbegin=TP, base=100 °C).
// Curve-shape flags (crash, flick, stall, RoR rise before FC) use the 30 s OLS RoR series.
// WCRC Roast Plan scoring follows the 2023 WCRC Rules §8.1–8.3.

import { olsRorSeries } from './ror.js';
import { bridgedTempAt, bridgedRorAt, crossingAfter, BRIDGE_MAX_MS, READ_STEP_MS } from './gapfill.js';

export const DRY_END_C = 150;
// First crack untapped: the finished batch still gets its development numbers, from the
// first reading at this temperature, marked estimated. The default is this machine's own
// (the owner's statement of where first crack starts on the EL600 probe), not the value
// printed in books: the same crack reads several degrees apart on different probes. With
// enough tapped cracks on the phone the caller passes their median instead (extra.fcEstC,
// from calib.js).
export const FC_EST_C = 188;
export const AUC_BASE_C = 100;

export const SHAPE = Object.freeze({
  crashWindowSec: 60,     // RoR drop measured over this window, starting 30 s before FC
  crashMinDropC: 3,       // ... must fall by at least this many °C/min
  crashMinFrac: 0.4,      // ... and by at least this fraction of the starting RoR
  flickMinRiseC: 1.5,     // RoR rise after the post-FC minimum
  stallMaxRorC: 1.0,      // RoR at or below this for stallMinSec counts as a stall
  stallMinSec: 30,
  bumpMinRiseC: 1.5,      // RoR rise between TP+90 s and FC (should be declining)
  bumpMinSec: 20
});

function validAt(samples, tMs) {
  let best = null;
  for (const s of samples) {
    if (s.status !== 'ok' || typeof s.tempC !== 'number') continue;
    if (s.tMs > tMs + 1500) break;
    if (!best || Math.abs(s.tMs - tMs) <= Math.abs(best.tMs - tMs)) best = s;
  }
  return best && Math.abs(best.tMs - tMs) <= 3000 ? best : null;
}

const r1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

// Temperature of an event at tMs: the reading at that moment, or the bridge across a
// reading gap it fell into; null when there is neither.
export function eventTempC(samples, tMs) {
  const s = validAt(samples, tMs);
  return s ? s.tempC : bridgedTempAt(samples, tMs);
}

// WCRC 2023 §8: deviations are read to 0.1 and scored 3/2/1/0.
export function wcrcScore(kind, planned, actual) {
  if (planned === null || planned === undefined || actual === null || actual === undefined) return null;
  const dev = Math.round(Math.abs(actual - planned) * 10) / 10;
  const bands = {
    weightLossPct: [2, 4, 6],   // 3 = ±0–2 %, 2 = ±2.1–4 %, 1 = ±4.1–6 %, 0 = > ±6.1 %
    tempC: [0, 4, 8],           // 3 = accurate, 2 = ±0.1–4 °C, 1 = ±4.1–8 °C, 0 = > ±8.1 °C
    color: [3, 6, 9]            // 3 = ±0–3, 2 = ±3.1–6, 1 = ±6.1–9, 0 = > ±9.1
  }[kind];
  if (!bands) throw new Error(`wcrcScore: unknown kind "${kind}" (use weightLossPct, tempC or color)`);
  const score = dev <= bands[0] ? 3 : dev <= bands[1] ? 2 : dev <= bands[2] ? 1 : 0;
  return { deviation: dev, score };
}

export function weightLossPct(inG, outG) {
  if (!(inG > 0) || !(outG > 0) || outG > inG) return null;
  return ((inG - outG) / inG) * 100;
}

// Curve-shape analysis on the RoR series between TP and DROP.
export function analyzeShape(ror, tpMs, fcMs, dropMs, S = SHAPE) {
  const pts = ror.filter((p) => p.ror !== null && p.tMs >= tpMs && p.tMs <= dropMs);
  const res = { crash: null, flick: null, stall: null, preFcBump: null, peakRor: null, peakRorMs: null };
  if (pts.length < 10) return res;
  let peak = pts[0];
  for (const p of pts) if (p.ror > peak.ror) peak = p;
  res.peakRor = peak.ror;
  res.peakRorMs = peak.tMs;

  if (fcMs !== null) {
    const at = (tMs) => {
      let best = null;
      for (const p of pts) if (!best || Math.abs(p.tMs - tMs) < Math.abs(best.tMs - tMs)) best = p;
      return best && Math.abs(best.tMs - tMs) <= 3000 ? best : null;
    };
    // Crash: the steepest RoR fall over any 60 s window that starts from FC-30 s onward.
    let worst = null;
    for (const p of pts) {
      if (p.tMs < fcMs - 30000) continue;
      const q = at(p.tMs + S.crashWindowSec * 1000);
      if (!q || q.tMs > dropMs) continue;
      const fall = p.ror - q.ror;
      if (!worst || fall > worst.fall) worst = { fall, fromRor: p.ror, toRor: q.ror, tMs: p.tMs };
    }
    if (worst) {
      const isCrash = worst.fall >= S.crashMinDropC && worst.fall >= S.crashMinFrac * Math.max(worst.fromRor, 0.1);
      res.crash = { detected: isCrash, fallC: worst.fall, fromRor: worst.fromRor, toRor: worst.toRor, atMs: worst.tMs };
    }
    // Flick: after the lowest post-FC RoR, RoR climbs again before DROP.
    const post = pts.filter((p) => p.tMs >= fcMs);
    if (post.length > 5) {
      let low = post[0];
      for (const p of post) if (p.ror < low.ror) low = p;
      let hi = low;
      for (const p of post) if (p.tMs > low.tMs && p.ror > hi.ror) hi = p;
      const rise = hi.ror - low.ror;
      res.flick = { detected: rise >= S.flickMinRiseC, riseC: rise, fromMs: low.tMs, toMs: hi.tMs };
    }
    // RoR rising between TP+90 s and FC (the curve should be declining there).
    let bump = { rise: 0 };
    let runLow = null;
    for (const p of pts) {
      if (p.tMs < tpMs + 90000 || p.tMs > fcMs) continue;
      if (!runLow || p.ror < runLow.ror) runLow = p;
      const rise = p.ror - runLow.ror;
      if (rise > bump.rise && p.tMs - runLow.tMs >= S.bumpMinSec * 1000) bump = { rise, fromMs: runLow.tMs, toMs: p.tMs };
    }
    res.preFcBump = { detected: bump.rise >= S.bumpMinRiseC, riseC: bump.rise, fromMs: bump.fromMs ?? null, toMs: bump.toMs ?? null };
  }
  // Stall: a long stretch of near-zero RoR after TP+60 s (baking risk).
  let run = null;
  let longest = null;
  for (const p of pts) {
    if (p.tMs < tpMs + 60000) continue;
    if (p.ror <= S.stallMaxRorC) {
      if (!run) run = { fromMs: p.tMs, toMs: p.tMs };
      run.toMs = p.tMs;
      if (!longest || run.toMs - run.fromMs > longest.toMs - longest.fromMs) longest = { ...run };
    } else run = null;
  }
  res.stall = longest
    ? { detected: (longest.toMs - longest.fromMs) / 1000 >= S.stallMinSec, sec: (longest.toMs - longest.fromMs) / 1000, fromMs: longest.fromMs, toMs: longest.toMs }
    : { detected: false, sec: 0, fromMs: null, toMs: null };
  return res;
}

// events: { chargeMs, yellowMs?, crackMs?, crack2Ms?, dropMs?, endMs? } in session time (ms).
// extra:  { inG?, outG?, color?, fcEstC?, plan?: { chargeC?, dropC?, weightLossPct?, color? } }
export function computeProfile(samples, events, extra = {}) {
  const { chargeMs } = events;
  if (chargeMs === null || chargeMs === undefined) return null;
  const endMs = events.dropMs ?? events.endMs ?? (samples.length ? samples[samples.length - 1].tMs : chargeMs);
  const inRoast = samples.filter((s) => s.tMs >= chargeMs && s.tMs <= endMs);
  const ok = inRoast.filter((s) => s.status === 'ok' && typeof s.tempC === 'number');
  const rel = (tMs) => (tMs === null || tMs === undefined ? null : (tMs - chargeMs) / 1000);
  // An event inside a reading gap takes its temperature from the bridge (see gapfill.js);
  // out.bridged then says so, and the sheet row carries the gap_fill flag. Charge and drop
  // never do: a gap across either joins the empty drum to the beans, which is no roast curve.
  let bridged = false;
  const tempAt = (tMs, bridge = true) => {
    const s = validAt(samples, tMs);
    if (s) return s.tempC;
    if (!bridge) return null;
    const b = bridgedTempAt(samples, tMs);
    if (b !== null) bridged = true;
    return b;
  };
  const out = {
    complete: events.dropMs !== null && events.dropMs !== undefined,
    charge: { sec: 0, tempC: r1(tempAt(chargeMs, false)) },
    tp: null, dryEnd: null, fc: null, sc: null, drop: null,
    totalSec: rel(endMs),
    phases: null, dtrPct: null, devSec: null, devDeltaC: null,
    rorAtFc: null, rorAtDrop: null, totalRor: null, peakRor: null,
    auc: null, aucPhases: null,
    shape: null, ror: [],
    validPct: inRoast.length ? (100 * ok.length) / inRoast.length : null,
    maxGapSec: 0, bridged: false,
    weightLossPct: null, wcrc: null
  };
  if (!ok.length) return out;

  // Longest gap inside the roast.
  let gap = 0;
  for (const s of inRoast) {
    if (s.status === 'ok') gap = 0; else gap++;
    if (gap > out.maxGapSec) out.maxGapSec = gap;
  }

  // TP (Artisan: minimum from CHARGE to FCs, or to DROP). The bottom is flat, so the
  // minimum is taken on a centered 5-reading mean; the reported temperature is that mean.
  const tpEnd = events.crackMs ?? endMs;
  let tp = null;
  for (let k = 2; k < ok.length - 2; k++) {
    const s = ok[k];
    if (s.tMs > tpEnd) break;
    if (ok[k + 2].tMs - ok[k - 2].tMs > 4500) continue;
    const m = (ok[k - 2].tempC + ok[k - 1].tempC + s.tempC + ok[k + 1].tempC + ok[k + 2].tempC) / 5;
    if (!tp || m < tp.tempC) tp = { tMs: s.tMs, tempC: m };
  }
  if (tp && tp.tMs > chargeMs) out.tp = { sec: rel(tp.tMs), tempC: r1(tp.tempC) };

  // DRY END.
  if (events.yellowMs !== null && events.yellowMs !== undefined) {
    out.dryEnd = { sec: rel(events.yellowMs), tempC: r1(tempAt(events.yellowMs)), source: 'marked' };
  } else if (tp) {
    const s = crossingAfter(ok, tp.tMs, DRY_END_C, { untilMs: tpEnd });
    if (s) out.dryEnd = { sec: rel(s.tMs), tempC: r1(s.tempC), source: `bt>=${DRY_END_C}` };
  }
  if (events.crackMs !== null && events.crackMs !== undefined) {
    out.fc = { sec: rel(events.crackMs), tempC: r1(tempAt(events.crackMs)), source: 'marked' };
  } else if (out.complete && tp) {
    const fcEstC = Number(extra.fcEstC) || FC_EST_C;
    const s = crossingAfter(ok, tp.tMs, fcEstC);
    if (s) out.fc = { sec: rel(s.tMs), tempC: r1(s.tempC), source: `bt>=${fcEstC}`, estC: fcEstC };
  }
  if (events.crack2Ms !== null && events.crack2Ms !== undefined) {
    out.sc = { sec: rel(events.crack2Ms), tempC: r1(tempAt(events.crack2Ms)) };
  }
  if (out.complete) out.drop = { sec: rel(events.dropMs), tempC: r1(tempAt(events.dropMs, false)) };

  // Phases (seconds and % of total), ΔT and RoR per phase.
  const total = out.totalSec;
  if (total > 0) {
    const de = out.dryEnd ? out.dryEnd.sec : null;
    const fc = out.fc ? out.fc.sec : null;
    const ph = { drying: null, maillard: null, development: null };
    if (de !== null) {
      const dt = out.dryEnd.tempC !== null && out.tp ? out.dryEnd.tempC - out.tp.tempC : null;
      const span = out.tp ? de - out.tp.sec : null;
      ph.drying = { sec: de, pct: (100 * de) / total, deltaC: r1(dt), ror: span > 0 && dt !== null ? r1((dt / span) * 60) : null };
    }
    if (de !== null && fc !== null && fc > de) {
      const dt = out.fc.tempC !== null && out.dryEnd.tempC !== null ? out.fc.tempC - out.dryEnd.tempC : null;
      ph.maillard = { sec: fc - de, pct: (100 * (fc - de)) / total, deltaC: r1(dt), ror: dt !== null ? r1((dt / (fc - de)) * 60) : null };
    }
    if (fc !== null && total > fc) {
      const endT = out.drop ? out.drop.tempC : r1(ok[ok.length - 1].tempC);
      const dt = endT !== null && out.fc.tempC !== null ? endT - out.fc.tempC : null;
      ph.development = { sec: total - fc, pct: (100 * (total - fc)) / total, deltaC: r1(dt), ror: dt !== null ? r1((dt / (total - fc)) * 60) : null };
      out.dtrPct = (100 * (total - fc)) / total;
      out.devSec = total - fc;
      out.devDeltaC = r1(dt);
    }
    out.phases = ph;
  }

  // RoR series over the batch window (30 s OLS, gap-reset), plus anchor readings.
  const ror = olsRorSeries(samples.filter((s) => s.tMs >= chargeMs - 30000 && s.tMs <= endMs));
  out.ror = ror.filter((p) => p.tMs >= chargeMs);
  const rorNear = (tMs, bridge = false) => {
    let best = null;
    for (const p of out.ror) if (p.ror !== null && p.tMs <= tMs + 1500 && (!best || Math.abs(p.tMs - tMs) < Math.abs(best.tMs - tMs))) best = p;
    if (best && Math.abs(best.tMs - tMs) <= 3000) return r1(best.ror);
    if (!bridge) return null;
    const b = bridgedRorAt(samples, tMs);
    if (b !== null) bridged = true;
    return r1(b);
  };
  if (out.fc) out.rorAtFc = rorNear(chargeMs + out.fc.sec * 1000, true);
  if (out.drop) out.rorAtDrop = rorNear(events.dropMs);
  if (out.tp && out.drop && out.drop.sec > out.tp.sec) {
    out.totalRor = r1(((out.drop.tempC - out.tp.tempC) / (out.drop.sec - out.tp.sec)) * 60);
  }

  // AUC above 100 °C from TP to end, per phase as well (°C·min).
  if (tp) {
    // Trapezoids between good readings, cut at fromMs/toMs. A reading gap up to
    // BRIDGE_MAX_MS counts along its bridge (and marks the batch bridged); a longer one is
    // left out, as before.
    const area = (fromMs, toMs) => {
      let a = 0;
      for (let k = 1; k < ok.length; k++) {
        const p = ok[k - 1];
        const q = ok[k];
        const dt = q.tMs - p.tMs;
        if (q.tMs <= fromMs || p.tMs >= toMs || dt <= 0) continue;
        if (dt > READ_STEP_MS) {
          if (dt > BRIDGE_MAX_MS) continue;
          bridged = true;
        }
        const t0 = Math.max(p.tMs, fromMs);
        const t1 = Math.min(q.tMs, toMs);
        const at = (t) => p.tempC + ((t - p.tMs) / dt) * (q.tempC - p.tempC);
        const mid = (at(t0) + at(t1)) / 2;
        a += Math.max(0, mid - AUC_BASE_C) * (t1 - t0) / 60000;
      }
      return Math.round(a);
    };
    out.auc = area(tp.tMs, endMs);
    const deMs = out.dryEnd ? chargeMs + out.dryEnd.sec * 1000 : null;
    out.aucPhases = {
      drying: deMs !== null ? area(tp.tMs, deMs) : null,
      maillard: deMs !== null && events.crackMs != null ? area(deMs, events.crackMs) : null,
      development: events.crackMs != null ? area(events.crackMs, endMs) : null
    };
  }

  // First crack not tapped: the shape checks use the same estimate as the development numbers.
  // Without a first-crack time they would be skipped and the summary would report a clean
  // curve it never examined.
  const shapeFcMs = events.crackMs ?? (out.fc ? chargeMs + out.fc.sec * 1000 : null);
  out.shape = analyzeShape(out.ror, tp ? tp.tMs : chargeMs, shapeFcMs, endMs);
  out.peakRor = r1(out.shape.peakRor);

  // Weight loss and WCRC Roast Plan accuracy.
  out.weightLossPct = r1(weightLossPct(Number(extra.inG), Number(extra.outG)));
  const plan = extra.plan || null;
  if (plan) {
    out.wcrc = {
      startTemp: wcrcScore('tempC', plan.chargeC ?? null, out.charge.tempC),
      endTemp: out.drop ? wcrcScore('tempC', plan.dropC ?? null, out.drop.tempC) : null,
      weightLoss: wcrcScore('weightLossPct', plan.weightLossPct ?? null, out.weightLossPct),
      color: wcrcScore('color', plan.color ?? null, extra.color ?? null)
    };
    const parts = Object.values(out.wcrc).filter(Boolean);
    out.wcrc.total = parts.length ? parts.reduce((a, b) => a + b.score, 0) : null;
    out.wcrc.max = parts.length * 3;
  }
  out.bridged = bridged;
  return out;
}

// Batch-to-batch consistency against a reference roast (time aligned at CHARGE).
export function compareToReference(curve, refCurve, { fromSec = 60 } = {}) {
  // curve/refCurve: [{ sec, tempC }] sorted by sec.
  if (!curve.length || !refCurve.length) return null;
  const refAt = (sec) => {
    if (sec < refCurve[0].sec || sec > refCurve[refCurve.length - 1].sec) return null;
    let lo = 0;
    let hi = refCurve.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (refCurve[m].sec <= sec) lo = m; else hi = m;
    }
    const a = refCurve[lo];
    const b = refCurve[hi];
    if (b.sec === a.sec) return a.tempC;
    return a.tempC + ((b.tempC - a.tempC) * (sec - a.sec)) / (b.sec - a.sec);
  };
  let n = 0;
  let sse = 0;
  let maxAbs = 0;
  let maxAt = null;
  let last = null;
  for (const p of curve) {
    if (p.sec < fromSec) continue;
    const r = refAt(p.sec);
    if (r === null) continue;
    const d = p.tempC - r;
    n++;
    sse += d * d;
    if (Math.abs(d) > maxAbs) { maxAbs = Math.abs(d); maxAt = p.sec; }
    last = d;
  }
  if (!n) return null;
  return { rmseC: Math.sqrt(sse / n), maxAbsC: maxAbs, maxAtSec: maxAt, nowDeltaC: last, points: n };
}
