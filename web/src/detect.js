// SPDX-License-Identifier: GPL-3.0-or-later
// Event detection from a single machine temperature (EL600 register 257).
//
// The CHARGE/DROP "BT break" test is a JavaScript port of Artisan's
// ApplicationWindow.checkTop() / BTbreak() and its 'Standard' btbreak_params for
// sampling intervals >= 1000 ms (artisan-roaster-scope/artisan, src/artisanlib/main.py,
// canvas.py; GPL-3.0). Artisan's gating rules are kept: CHARGE only above 77 °C,
// DROP only after CHARGE and above 160 °C. Changes for this machine:
//   1. DROP minimum roast age is 300 s instead of Artisan's 420 s, because this
//      project must support 6-minute roasts.
//   2. Any non-ok sample inside the test window voids the test. Artisan tests raw
//      list values; here a gap must never look like a temperature break.
//   3. A BT break alone is not enough: noise of +/-0.6 °C made it fire early in
//      simulation. A trend-break test (below) must confirm; Artisan's index is
//      then used as the event time when it lies within 4 s of the trend onset.
// A second DROP path catches probes that read HOTTER once the drum is empty
// (sudden sustained rise far above any first-crack exotherm). Detections are
// suggestions only: the roast state machine changes on a human confirmation.

export const ARTISAN_BTBREAK = Object.freeze({
  d_charge: -0.67,
  d_drop: -0.34,
  offset_charge: 0.5,
  offset_drop: 0.2,
  dpre_dpost_diff: 0.78,
  tight: 3,
  loose: 5,
  f: 2.5,
  maxdpre: 6.4,
  f_dtwice: 1.5
});

export const GATES = Object.freeze({
  chargeMinC: 77,
  dropMinC: 160,
  dropMinRoastSec: 300,
  riseDropC: 6,          // rise over 6 s that counts as an empty-drum jump
  riseDropMinFcSec: 30,  // a rise jump is only trusted this long after first crack
  tpWindowSec: 240,
  tpReboundC: 0.8,
  dryEndC: 150
});

// Port of Artisan checkTop(): p0..p5 are six consecutive readings (or every 2nd).
export function checkTop(d, offset, dpreDpostDiff, p0, p1, p2, p3, p4, p5, twice = false, P = ARTISAN_BTBREAK) {
  const d1 = p0 - p1;
  const d2 = p1 - p2;
  const d3 = p4 - p3;
  const d4 = p5 - p4;
  const dpre = (d1 + d2) / 2.0;
  const dpost = (d3 + d4) / 2.0;
  const dd = twice ? d * P.f_dtwice : d;
  return d3 < dd && d4 < dd &&
    ((Math.abs(dpost) > Math.min(P.maxdpre, offset + (P.f * Math.abs(dpre)))) ||
     (dpost < 0 && dpre < 0 && (-dpre - dpost) > dpreDpostDiff));
}

// Port of Artisan BTbreak() for 1 Hz sampling. Returns the backward offset b (3 or 5)
// so that the event index is i + 1 - b, or 0 when no break is found.
export function btBreak(temps, i, event, P = ARTISAN_BTBREAK) {
  const isDrop = event === 'drop';
  const d = isDrop ? P.d_drop : P.d_charge;
  const offset = isDrop ? P.offset_drop : P.offset_charge;
  const diff = P.dpre_dpost_diff;
  const ok = (k) => k >= 0 && typeof temps[k] === 'number';
  if (temps.length > 5 && i > 4 && i < temps.length) {
    if ([5, 4, 3, 2, 1, 0].every((k) => ok(i - k)) &&
      checkTop(d, offset, diff, temps[i - 5], temps[i - 4], temps[i - 3], temps[i - 2], temps[i - 1], temps[i], false, P)) {
      return P.tight;
    }
    if (temps.length > 10 && i > 10 && [10, 8, 6, 4, 2, 0].every((k) => ok(i - k)) &&
      checkTop(d, offset, diff, temps[i - 10], temps[i - 8], temps[i - 6], temps[i - 4], temps[i - 2], temps[i], true, P)) {
      return P.loose;
    }
  }
  return 0;
}

// Trend-break test: fit the 30 s before a candidate point, extrapolate, and require the
// newest readings to fall clearly and increasingly below that line. Curvature from a
// crash, a stall or burner cycling stays well under the threshold. Gaps in the fit window
// are skipped (>= 80 % must be valid); the newest confirmN readings must all be valid. Returns the index of the last on-trend reading, or -1.
export function trendBreak(times, temps, i, { thrC, minFallC, preSec = 30, postSec = 12, confirmN = 3 }) {
  const j = i - postSec;
  if (j - preSec < 0) return -1;
  for (let k = i - confirmN + 1; k <= i; k++) if (temps[k] === null) return -1;
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let k = j - preSec; k <= j; k++) {
    if (temps[k] === null) continue;
    const x = (times[k] - times[j]) / 1000;
    n++; sx += x; sy += temps[k]; sxx += x * x; sxy += x * temps[k];
  }
  const den = n * sxx - sx * sx;
  if (n < preSec * 0.8 || den <= 0) return -1;
  const slope = (n * sxy - sx * sy) / den;
  const icpt = (sy - slope * sx) / n;
  let sse = 0;
  for (let k = j - preSec; k <= j; k++) {
    if (temps[k] === null) continue;
    const r = temps[k] - (icpt + slope * (times[k] - times[j]) / 1000);
    sse += r * r;
  }
  const rmse = Math.sqrt(sse / n);
  const resid = (k) => temps[k] - (icpt + slope * (times[k] - times[j]) / 1000);
  let prev = Infinity;
  for (let k = i - confirmN + 1; k <= i; k++) {
    const r = resid(k);
    if (r > -thrC || r >= prev) return -1;
    prev = r;
  }
  let peak = -Infinity;
  for (let k = j; k <= i; k++) if (temps[k] !== null && temps[k] > peak) peak = temps[k];
  if (temps[i] > peak - minFallC) return -1;
  // Onset: first reading after j that leaves the trend band for good.
  const band = Math.max(0.8, 3 * rmse);
  let onset = -1;
  for (let k = j + 1; k <= i; k++) {
    if (temps[k] === null) continue;
    if (resid(k) < -band) { if (onset < 0) onset = k; } else onset = -1;
  }
  if (onset <= 0) return -1;
  // Never let the falling side count as the event: real temperature must be below the
  // onset reading (a crash keeps rising slowly, a drop actually falls).
  if (temps[i] > temps[onset] - minFallC) return -1;
  // The event is the last valid on-trend reading; walk back over a gap if there is one.
  let ev = onset - 1;
  while (ev > 0 && temps[ev] === null) ev--;
  return ev;
}

// Plunge test for CHARGE: cold beans pull the reading down several degrees a second, far
// faster than an idle drum, a burner cycle or an emptied drum ever moves it. The test walks
// back from the newest reading over consecutive fast-falling steps to the knee (the last
// reading still on the level) and needs no history before it, so it works seconds after a
// session opens or a lost link comes back, where the trend test has nothing to fit.
// Steps are judged by time, not by count: a lost reading only makes one step longer.
// Several fast steps in a row are required: a low reading or two (a dip the guard let
// through) comes back up, beans do not.
// A step over lost readings shows only their average, so the slow start of the fall hidden
// in it is still walked through; so is a hole the reading came out of clearly lower.
// A hole in the readings that hides the knee: the reading before the hole is the level, and
// the charge time is placed inside the hole from the fall measured after it (approx).
// A knee that sits on a slope already falling is the middle of a fall, not its start.
export const PLUNGE = Object.freeze({
  fallC: 5,          // total fall below the knee
  rateCPerS: 1,      // every step since the knee falls at least this fast
  fastSteps: 3,      // newest steps in a row that must be fast
  sampleMs: 1500,    // a longer step spans lost readings
  stepMaxMs: 3500,   // a longer step is a hole in the readings
  preWinMs: 6000     // how far before the knee the level is checked
});

// Returns { idx, tMs, tempC, approx } or null. idx: the knee; tMs: the charge time.
export function plungeCharge(times, temps, i, P = PLUNGE) {
  if (typeof temps[i] !== 'number') return null;
  const prevValid = (k) => { let q = k - 1; while (q >= 0 && typeof temps[q] !== 'number') q--; return q; };
  let knee = i;
  let fast = 0;
  let afterHole = -1;
  for (;;) {
    const q = prevValid(knee);
    if (q < 0) break;
    const dtMs = times[knee] - times[q];
    if (dtMs <= 0) break;
    if (dtMs > P.stepMaxMs) {
      // Clearly lower after the hole (what the level check below would call a slope): the
      // beans went in inside it.
      if (fast >= P.fastSteps && temps[q] - temps[knee] >= P.fallC / 2) { afterHole = knee; knee = q; }
      break;
    }
    const rate = (temps[q] - temps[knee]) / (dtMs / 1000);
    if (rate < (dtMs > P.sampleMs ? P.rateCPerS / 2 : P.rateCPerS)) break;
    knee = q;
    fast++;
  }
  if (fast < P.fastSteps || temps[knee] - temps[i] < P.fallC) return null;
  for (let r = prevValid(knee); r >= 0 && times[knee] - times[r] <= P.preWinMs; r = prevValid(r)) {
    if (temps[r] - temps[knee] >= P.fallC / 2) return null;
  }
  if (afterHole < 0) return { idx: knee, tMs: times[knee], tempC: temps[knee], approx: false };
  const rate = (temps[afterHole] - temps[i]) / ((times[i] - times[afterHole]) / 1000);
  // The fall only slows down, so the rate measured after the hole gives the earliest moment
  // the beans can have gone in; the end of the hole is the latest. The middle of the two
  // halves the worst error.
  const earliest = Math.max(times[knee], times[afterHole] - ((temps[knee] - temps[afterHole]) / rate) * 1000);
  return { idx: knee, tMs: (earliest + times[afterHole]) / 2, tempC: temps[knee], approx: true };
}

// Sag test for DROP: on a drum whose probe sits in hot metal and air, emptying the drum does
// not make the reading plunge. It climbs on for a few seconds, turns, and sinks a degree or
// two over the next half minute: too slowly for the trend test, whose window is shorter
// than the fall. With beans in and heat on, a roast past its early minutes does not sink
// like that (a crash or a stall flattens the curve; it does not take a degree off it).
// So: the mean of the newest readings lies clearly below the highest such mean of the last
// while, and is still sinking. "Clearly" scales with the scatter of the readings before the
// peak, so a noisy probe does not look like a sag. Means over a time window, not over a
// count of readings: lost readings thin a mean out, they do not stop the test, and no
// length of unbroken history is needed.
// The drop is placed at the last moment the reading was still at its top: on a level
// curve the first such moment is anywhere.
export const SAG = Object.freeze({
  fallC: 1,            // below the peak by at least this
  noiseK: 4,           // ... and by this many times the scatter of one reading
  meanMs: 5000,        // window of one mean
  meanMinN: 3,         // valid readings a mean needs
  lookbackMs: 45000,   // the peak is looked for this far back
  sinkingC: 0.2,       // newest mean below the one a window earlier by at least this
  topC: 0.2            // "still at its top": within this of the peak (or within the scatter)
});

// Returns the index of the drop moment, or -1.
export function sagDrop(times, temps, i, P = SAG) {
  if (typeof temps[i] !== 'number') return -1;
  // Mean of the valid readings in the window that ends at index k.
  const meanAt = (k) => {
    let n = 0;
    let sum = 0;
    for (let j = k; j >= 0 && times[k] - times[j] < P.meanMs; j--) {
      if (typeof temps[j] === 'number') { n++; sum += temps[j]; }
    }
    return n >= P.meanMinN ? sum / n : null;
  };
  const now = meanAt(i);
  if (now === null) return -1;
  const means = [];
  let first = i;
  let before = null;
  let peak = -Infinity;
  let peakIdx = -1;
  for (let k = i - 1; k >= 0 && times[i] - times[k] <= P.lookbackMs; k--) {
    const m = meanAt(k);
    means[k] = m;
    first = k;
    if (m === null) continue;
    if (before === null && times[i] - times[k] >= P.meanMs) before = m;
    if (m > peak) { peak = m; peakIdx = k; }
  }
  if (before === null || before - now < P.sinkingC || peak - now < P.fallC) return -1;
  // The turn itself must be in view: a mean older than the peak and below it. On a fall
  // longer than the window the highest mean is just the oldest one, and calling that the
  // drop would move the drop along with the window.
  let turned = false;
  for (let k = first; k < peakIdx && !turned; k++) turned = means[k] !== null && means[k] < peak;
  if (!turned) return -1;
  // Scatter of one reading: spread of the steps between neighbours, their mean (the slope)
  // taken out. Over the whole window: the few steps before a peak that sits at its far
  // end would say nothing, and a real sag adds little to it.
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let k = first + 1; k <= i; k++) {
    if (typeof temps[k] !== 'number' || typeof temps[k - 1] !== 'number') continue;
    const d = temps[k] - temps[k - 1];
    n++; sum += d; sq += d * d;
  }
  const scatter = n > 2 ? Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2) / 2) : 0;
  if (peak - now < P.noiseK * scatter) return -1;
  const top = peak - Math.max(P.topC, scatter);
  let last = peakIdx;
  for (let k = peakIdx + 1; k < i; k++) if (means[k] !== null && means[k] !== undefined && means[k] >= top) last = k;
  // A mean covers the window that ends at its index: its middle is the moment.
  let mid = last;
  while (mid > 0 && times[last] - times[mid - 1] <= P.meanMs / 2) mid--;
  while (mid < last && typeof temps[mid] !== 'number') mid++;
  return typeof temps[mid] === 'number' ? mid : -1;
}

// Is the newest step a fast fall (a plunge that may be starting)?
export function fallingFast(times, temps, i, P = PLUNGE) {
  let q = i - 1;
  while (q >= 0 && typeof temps[q] !== 'number') q--;
  if (q < 0 || typeof temps[i] !== 'number') return false;
  const dtMs = times[i] - times[q];
  return dtMs > 0 && dtMs <= P.stepMaxMs && (temps[q] - temps[i]) / (dtMs / 1000) >= P.rateCPerS;
}

export const TREND = Object.freeze({
  charge: { thrC: 3, minFallC: 5 },
  drop: { thrC: 1.5, minFallC: 1.5 }
});

// Streaming detector. Feed every sample (including non-ok) in order.
// It keeps its own phase so it can run before the human presses anything.
export class EventDetector {
  constructor(gates = GATES) {
    this.g = gates;
    this.reset();
  }

  reset() {
    this.temps = [];
    this.times = [];
    this.syncedChargeMs = null;
    this.syncedChargeIdx = -1;
    this.chargeIdx = -1;
    this.dropIdx = -1;
    this.fcMs = null;
    this.tp = null;
    this.rearmTp = null;
    this.tpMin = null;
    this.lastBreak = { charge: -1, drop: -1 };
    this.suggestions = [];
  }

  // External anchors: when the human confirms CHARGE/FC/DROP, align the detector to it.
  setCharge(tMs) {
    this.chargeIdx = this._indexAt(tMs);
    this.dropIdx = -1;
    this.fcMs = null;
    this.tp = null;
    this.tpMin = null;
  }

  setFirstCrack(tMs) { this.fcMs = tMs; }

  // Align with the human-confirmed roast state after every event (undo included).
  // r: { live, chargeMs, crackMs, lastDropMs }
  syncFromRoast(r) {
    if (r.live && r.chargeMs !== null) {
      // Compared with the charge time last aligned to, not with a reading's time: readings
      // carry fractional ms and never equal the mark, and aligning again on every mark
      // (each knob note) would restart the turning-point search.
      // The index is compared too: the detector may have dropped the charge and found
      // another one by itself since.
      if (this.chargeIdx < 0 || this.syncedChargeMs !== r.chargeMs || this.chargeIdx !== this.syncedChargeIdx) {
        const keepTp = this.tp || this.rearmTp;
        this.setCharge(r.chargeMs);
        this.syncedChargeMs = r.chargeMs;
        this.syncedChargeIdx = this.chargeIdx;
        if (keepTp && keepTp.tMs > r.chargeMs) this.tp = keepTp;
      }
      this.fcMs = r.crackMs;
      this.dropIdx = -1;
    } else if (!r.live && r.lastDropMs !== null && this.chargeIdx >= 0 && this.dropIdx < 0) {
      this.setDrop(r.lastDropMs);
    } else if (!r.live && r.lastDropMs === null && this.chargeIdx >= 0 && this.dropIdx < 0) {
      // CHARGE was undone: forget it and look for a new one.
      this.chargeIdx = -1;
      this.fcMs = null;
      this.tp = null;
      this.tpMin = null;
    }
  }

  setDrop(tMs) { this.dropIdx = this._indexAt(tMs); }

  // A suggestion was dismissed or expired: undo the detector's own unconfirmed step so the
  // real event can still be found. type: 'charge' | 'drop'.
  forget(type) {
    if (type === 'drop') {
      this.dropIdx = -1;
      return;
    }
    this.chargeIdx = -1;
    this.dropIdx = -1;
    this.fcMs = null;
    this.tp = null;
    this.tpMin = null;
  }

  _indexAt(tMs) {
    if (!this.times.length) return -1;
    let best = 0;
    for (let k = 1; k < this.times.length; k++) {
      if (Math.abs(this.times[k] - tMs) < Math.abs(this.times[best] - tMs)) best = k;
    }
    return best;
  }

  // Event index: Artisan's BT-break index when it fired near the trend onset (sharper),
  // otherwise the trend onset itself.
  _resolve(kind, onset) {
    const a = this.lastBreak[kind];
    let gapNear = false;
    for (let k = Math.min(a, onset) - 5; k <= Math.max(a, onset) + 1; k++) {
      if (k >= 0 && k < this.temps.length && this.temps[k] === null) gapNear = true;
    }
    if (a >= 0 && !gapNear && Math.abs(a - onset) <= 4) return { idx: a, method: 'artisan-btbreak+trend' };
    if (kind === 'drop') {
      // A slowing roast bends away from the trend line before the beans leave; the drop
      // itself is where the temperature peaks. Take the peak of a 3-point mean after onset-10.
      let best = onset;
      let bestV = -Infinity;
      for (let k = Math.max(1, onset - 10); k < this.temps.length - 1; k++) {
        const w = [this.temps[k - 1], this.temps[k], this.temps[k + 1]];
        if (w.some((v) => v === null)) continue;
        const m = (w[0] + w[1] + w[2]) / 3;
        if (m >= bestV) { bestV = m; best = k; }
      }
      return { idx: best, method: 'trend-break' };
    }
    return { idx: onset, method: 'trend-break' };
  }

  _suggest(out, type, idx, method, atMs) {
    const before = this.temps[idx];
    out.push({ type, tMs: this.times[idx], tempC: before, atMs, method });
  }

  // Returns an array of new suggestions created by this sample.
  push(sample) {
    const t = sample.status === 'ok' && typeof sample.tempC === 'number' ? sample.tempC : null;
    this.temps.push(t);
    this.times.push(sample.tMs);
    const i = this.temps.length - 1;
    const out = [];
    if (t === null) return out;

    // Re-arm for the next batch 60 s after a drop (the empty drum reheats meanwhile).
    if (this.dropIdx >= 0 && sample.tMs - this.times[this.dropIdx] > 60000) {
      // Kept for syncFromRoast: the suggestion may still be waiting for its answer, and
      // 不是 puts the detector back on the same batch, whose turning point is long past.
      this.rearmTp = this.tp;
      this.chargeIdx = -1;
      this.dropIdx = -1;
      this.fcMs = null;
      this.tp = null;
      this.tpMin = null;
    }

    if (this.chargeIdx < 0) {
      if (t > this.g.chargeMinC - 40) {
        const b = btBreak(this.temps, i, 'charge');
        if (b > 0) this.lastBreak.charge = i + 1 - b;
      }
      const plunge = plungeCharge(this.times, this.temps, i);
      // While the reading is falling fast the plunge test is about to decide, and it places
      // the charge better than the trend test does next to a hole: the trend test waits.
      const onset = plunge || fallingFast(this.times, this.temps, i) ? -1 : trendBreak(this.times, this.temps, i, TREND.charge);
      if (plunge && plunge.tempC > this.g.chargeMinC) {
        this.chargeIdx = plunge.idx;
        out.push({ type: 'charge', tMs: plunge.tMs, tempC: plunge.tempC, atMs: sample.tMs, method: plunge.approx ? 'plunge-gap' : 'plunge' });
      } else if (onset >= 0 && this.temps[onset] > this.g.chargeMinC) {
        const r = this._resolve('charge', onset);
        this.chargeIdx = r.idx;
        this._suggest(out, 'charge', r.idx, r.method, sample.tMs);
      }
    } else if (this.dropIdx < 0) {
      const chargeMs = this.times[this.chargeIdx];
      const ageSec = (sample.tMs - chargeMs) / 1000;
      // Turning point: minimum of a 5-reading mean (the bottom is flat, raw noise would pick
      // a random second), confirmed once the mean has rebounded and kept rising for 5 s.
      if (!this.tp && ageSec <= this.g.tpWindowSec) {
        const w = this.temps.slice(i - 4, i + 1);
        if (w.length === 5 && w.every((v) => v !== null)) {
          const m = (w[0] + w[1] + w[2] + w[3] + w[4]) / 5;
          const centerMs = this.times[i - 2];
          if (!this.tpMin || m < this.tpMin.tempC) this.tpMin = { tMs: centerMs, tempC: m };
          if (m - this.tpMin.tempC >= this.g.tpReboundC && centerMs - this.tpMin.tMs >= 5000) {
            this.tp = { tMs: this.tpMin.tMs, tempC: Math.round(this.tpMin.tempC * 10) / 10 };
            out.push({ type: 'tp', tMs: this.tp.tMs, tempC: this.tp.tempC, atMs: sample.tMs, method: 'min-5pt-rebound' });
          }
        }
      }
      if (ageSec > this.g.dropMinRoastSec && t > this.g.dropMinC - 20) {
        const b = btBreak(this.temps, i, 'drop');
        if (b > 0) this.lastBreak.drop = i + 1 - b;
        const onset = trendBreak(this.times, this.temps, i, TREND.drop);
        const onsetAge = onset >= 0 ? (this.times[onset] - chargeMs) / 1000 : 0;
        if (onset >= 0 && onsetAge > this.g.dropMinRoastSec && this.temps[onset] > this.g.dropMinC) {
          const r = this._resolve('drop', onset);
          this.dropIdx = r.idx;
          this._suggest(out, 'drop', r.idx, r.method, sample.tMs);
        } else if (this._riseJump(i)) {
          this.dropIdx = i - 6;
          this._suggest(out, 'drop', i - 6, 'empty-drum-rise', sample.tMs);
        } else {
          const peak = sagDrop(this.times, this.temps, i);
          if (peak >= 0 && this.temps[peak] > this.g.dropMinC && (this.times[peak] - chargeMs) / 1000 > this.g.dropMinRoastSec) {
            this.dropIdx = peak;
            this._suggest(out, 'drop', peak, 'sag', sample.tMs);
          }
        }
      }
    }
    this.suggestions.push(...out);
    return out;
  }

  // Empty-drum rise: +riseDropC within 6 s, every step rising, only well after first crack.
  _riseJump(i) {
    if (this.fcMs === null) return false;
    if (this.times[i] - this.fcMs < this.g.riseDropMinFcSec * 1000) return false;
    if (i < 6) return false;
    for (let k = i - 6; k < i; k++) {
      if (this.temps[k] === null || this.temps[k + 1] === null) return false;
      if (this.temps[k + 1] < this.temps[k] - 0.05) return false;
    }
    return this.temps[i] - this.temps[i - 6] >= this.g.riseDropC;
  }
}

// Offline pass over a full recording (e.g. a finished session) with the same rules.
export function detectEvents(samples, { fcMs = null } = {}) {
  const det = new EventDetector();
  for (const s of samples) {
    if (fcMs !== null && det.chargeIdx >= 0 && det.fcMs === null && s.tMs >= fcMs) det.setFirstCrack(fcMs);
    det.push(s);
  }
  const pick = (type) => det.suggestions.find((x) => x.type === type) || null;
  return { charge: pick('charge'), tp: pick('tp'), drop: pick('drop') };
}
