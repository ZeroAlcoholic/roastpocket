// Pure coffee-roasting domain logic:
// - 30s Ordinary Least Squares (OLS) RoR, restarted by a hole longer than ROR_MAX_GAP_MS
// - Auto Turning Point annotation (display only, never mutates roast state)
// - Post-first-crack live Development Time, DTR%, and target drop ETA
// - Strict human-only roast state machine (long-press records press_ms)

export const HOLD_MS = 900;
export const UNDO_WINDOW_MS = 10000;
export const DEBOUNCE_MS = 450;
// Second crack comes minutes after first crack; a crack-button tap sooner than this after
// first crack is a double tap, not a second crack.
export const CRACK2_MIN_GAP_MS = 20000;

// One or two missing readings (a retried poll that still failed, a rejected spike) do not
// stop the slope: a least-squares fit over time needs no evenly spaced points, and nothing is
// filled in. A longer hole restarts the window, because the slope would then describe time
// nobody measured.
export const ROR_MAX_GAP_MS = 3500;

// Ordinary Least Squares slope (°C/min) over the trailing window of valid readings.
// Null until the window spans minSpanMs, and whenever the newest reading is not valid.
export function computeOlsRor(samples, windowMs = 30000, minSpanMs = 28500) {
  if (!samples || samples.length < 2) return null;
  const last = samples[samples.length - 1];
  if (!last || last.status !== 'ok' || typeof last.tempC !== 'number') return null;

  const cutoff = last.tMs - windowMs;
  const pts = [];
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i];
    if (s.tMs < cutoff) break;
    if (s.status !== 'ok' || typeof s.tempC !== 'number') continue;
    if (pts.length > 0 && (pts[pts.length - 1].tMs - s.tMs) > ROR_MAX_GAP_MS) break;
    pts.push(s);
  }
  if (pts.length < 2) return null;
  const first = pts[pts.length - 1];
  const spanMs = last.tMs - first.tMs;
  if (spanMs < minSpanMs) return null;

  // OLS slope in °C per millisecond -> multiply by 60,000 for °C/min.
  const n = pts.length;
  let sumX = 0;
  let sumY = 0;
  const t0 = first.tMs;
  for (let i = 0; i < n; i++) {
    sumX += (pts[i].tMs - t0);
    sumY += pts[i].tempC;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = (pts[i].tMs - t0) - meanX;
    const dy = pts[i].tempC - meanY;
    num += dx * dy;
    den += dx * dx;
  }
  if (den <= 0) return null;
  return (num / den) * 60000;
}

// Find Turning Point (minimum BT within first 240s after charge) once confirmed by >= 0.3°C rebound.
export function findTurningPoint(samples, chargeMs) {
  if (chargeMs === null || chargeMs === undefined || !samples.length) return null;
  let minSample = null;
  let latestValid = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.status !== 'ok' || typeof s.tempC !== 'number') continue;
    if (s.tMs < chargeMs) continue;
    if (s.tMs > chargeMs + 240000) break;
    latestValid = s;
    if (!minSample || s.tempC < minSample.tempC) {
      minSample = s;
    }
  }
  if (!minSample || !latestValid) return null;
  const rebounded = (latestValid.tempC - minSample.tempC) >= 0.3 || (latestValid.tMs - minSample.tMs) >= 30000;
  if (!rebounded) return null;
  return {
    tMs: minSample.tMs,
    elapsedSec: Math.max(0, Math.round((minSample.tMs - chargeMs) / 1000)),
    tempC: minSample.tempC
  };
}

export function computeDevelopment(chargeMs, crackMs, nowMs) {
  if (chargeMs === null || crackMs === null || nowMs < crackMs || crackMs < chargeMs) {
    return null;
  }
  const totalSec = Math.max(1, (nowMs - chargeMs) / 1000);
  const devSec = Math.max(0, (nowMs - crackMs) / 1000);
  const crackSec = (crackMs - chargeMs) / 1000;
  const dtrPct = (devSec / totalSec) * 100;
  const etaFor = (targetPct) => Math.round(crackSec / (1 - targetPct / 100));
  return {
    devSec: Math.round(devSec),
    totalSec: Math.round(totalSec),
    dtrPct,
    eta18Sec: etaFor(18),
    eta20Sec: etaFor(20),
    eta22Sec: etaFor(22)
  };
}

export class RoastStateMachine {
  constructor() {
    this.reset();
  }

  reset() {
    this.ended = false;
    this.live = false;
    this.batch = 0;
    this.chargeMs = null;
    this.lastDropMs = null;
    this.yellowMs = null;
    this.crackMs = null;
    this.crack2Ms = null;
    this.lastEvent = null;
    this.lastConfirmMs = -1;
    this.events = [];
    this.nextEventId = 1;
  }

  replay(events) {
    this.reset();
    for (const ev of events) {
      this._apply(ev);
      if (ev.id >= this.nextEventId) this.nextEventId = ev.id + 1;
    }
  }

  canDo(type, confirmMs, heldMs = 0) {
    if (this.ended) return false;
    if (this.lastConfirmMs >= 0 && confirmMs < this.lastConfirmMs) return false;
    if (type === 'charge' || type === 'drop' || type === 'end') {
      if (heldMs < HOLD_MS) return false;
    }
    if (type === 'undo') {
      return !!this.lastEvent &&
        this.lastEvent.event !== 'end' &&
        ((confirmMs - this.lastEvent.confirm_ms) <= UNDO_WINDOW_MS || isAutoMark(this.lastEvent));
    }
    // Double-tap guard: only between two marks of the same kind, or two non-knob marks.
    // Knob notes are grouped by the knob bar and often sit right next to another mark
    // (heat down just after first crack, crack just after a heat change), in both orders.
    const prev = this.lastEvent ? this.lastEvent.event : null;
    const guarded = prev === type || (!isKnobType(type) && !isKnobType(prev));
    if (guarded && this.lastConfirmMs >= 0 && (confirmMs - this.lastConfirmMs) < DEBOUNCE_MS) {
      return false;
    }
    if (type === 'charge' || type === 'end') return !this.live;
    if (type === 'drop') return this.live;
    // Yellowing comes before first crack; marked after it, the drying phase would run past
    // first crack and the phase shares would add up to more than the roast.
    if (type === 'yellow') return this.live && this.yellowMs === null && this.crackMs === null;
    if (type === 'crack') return this.live && this.crackMs === null;
    // Second crack only after first crack (the same button records both, in that order).
    if (type === 'crack2') return this.live && this.crackMs !== null && this.crack2Ms === null && confirmMs - this.crackMs >= CRACK2_MIN_GAP_MS;
    if (type === 'heat' || type === 'air') return true;
    // Bean named after the charge (forgotten before it): for the live or last batch.
    if (type === 'bean') return this.batch > 0;
    return false;
  }

  record(type, { pressMs: pressRaw, confirmMs: confirmRaw, utcMs, beanId = '', beanName = '', inG = null, value = null, note = '' }) {
    // Round once, here: events store whole ms, and the order check compares against the
    // stored value. Comparing a raw 60000.6 with a stored 60001 would refuse a mark made
    // at the same instant as the previous one (a flushed knob change and its trigger).
    const pressMs = Math.round(pressRaw);
    const confirmMs = Math.round(confirmRaw);
    const heldMs = Math.max(0, confirmMs - pressMs);
    if (!this.canDo(type, confirmMs, heldMs)) return null;
    const batch = type === 'charge' ? this.batch + 1 : this.batch;
    const ev = {
      id: this.nextEventId++,
      batch,
      event: type,
      press_ms: Math.round(pressMs),
      confirm_ms: Math.round(confirmMs),
      held_ms: Math.round(heldMs),
      utc_ms: utcMs,
      bean_id: beanId,
      bean_name: beanName,
      in_g: inG,
      value,
      note
    };
    this._apply(ev);
    return ev;
  }

  _apply(ev) {
    this.events.push(ev);
    this.lastConfirmMs = ev.confirm_ms;
    const t = ev.event;
    if (t === 'undo') {
      const target = this.lastEvent;
      if (target) {
        if (target.event === 'charge') {
          this.live = false;
          this.batch = Math.max(0, this.batch - 1);
          this.chargeMs = null;
          this.yellowMs = null;
          this.crackMs = null;
          this.crack2Ms = null;
        } else if (target.event === 'drop') {
          this.live = true;
          this.lastDropMs = null;
        } else if (target.event === 'yellow') {
          this.yellowMs = null;
        } else if (target.event === 'crack') {
          this.crackMs = null;
        } else if (target.event === 'crack2') {
          this.crack2Ms = null;
        }
      }
      // The mark before it is the latest again, as in effectiveEvents: an automatic charge
      // must stay undoable after a bean or knob note made on top of it was taken back. A
      // tapped mark that old is past its 10 s anyway. Not past a charge taken back: the
      // batch before it has lost its times here, so its drop cannot be reopened.
      const left = effectiveEvents(this.events);
      const prev = left.length ? left[left.length - 1] : null;
      this.lastEvent = target && target.event !== 'charge' && prev && prev.event !== 'end' ? prev : null;
      return;
    }
    if (t === 'charge') {
      this.live = true;
      this.batch = ev.batch;
      this.chargeMs = ev.press_ms;
      this.yellowMs = null;
      this.crackMs = null;
      this.crack2Ms = null;
    } else if (t === 'yellow') {
      this.yellowMs = ev.press_ms;
    } else if (t === 'crack') {
      this.crackMs = ev.press_ms;
    } else if (t === 'crack2') {
      this.crack2Ms = ev.press_ms;
    } else if (t === 'drop') {
      this.live = false;
      this.lastDropMs = ev.press_ms;
    } else if (t === 'end') {
      this.ended = true;
    }
    this.lastEvent = ev;
  }
}

// A charge/drop recorded because nobody answered the suggestion. Nobody was watching when it
// happened, so it stays undoable (as the latest mark) without the 10 s limit.
export const isAutoMark = (ev) => !!ev && typeof ev.note === 'string' && ev.note.startsWith('auto-unconfirmed');

// Which crack the crack button records next: 'crack', then 'crack2', then nothing.
export function nextCrackType(r) {
  if (!r.live) return null;
  if (r.crackMs === null) return 'crack';
  return r.crack2Ms === null ? 'crack2' : null;
}

// Reconstruct effective (undo-resolved) roast batches for summary & Artisan .alog export.
// Events with every undo applied (an undo removes the latest remaining non-end event).
export const KNOB_TYPES = Object.freeze(['heat', 'air']);
export const isKnobType = (type) => KNOB_TYPES.includes(type);

// Where the knobs stand when the beans go in: damper shut, burner on at its starting
// setting. Every charge puts the logged settings there, so the roaster only notes what
// differs. Part of the charge, not marks of their own: taking the charge back takes them
// back, and 撤回 still has one mark to step over.
export const CHARGE_KNOBS = Object.freeze({ heat: 70, air: 0 });

// Knob settings each charge starts with: Map of charge event -> { heat, air }.
//   damper: shut, whatever it was (it is opened to cool and clear the drum between batches).
//   burner: a setting noted while no batch was live is the roaster's choice for this batch;
//           without one, or with the burner noted off, the starting setting.
// A setting noted at or after the charge moment stays even when it comes earlier in the
// list (an automatic charge is recorded a few seconds after the moment it is placed at).
export function chargeKnobs(effective) {
  const out = new Map();
  const noted = {};
  // "While no batch was live" goes by the moments, not by the place in the list: an
  // automatic drop is recorded well after the moment it is placed at, and a setting noted
  // in between already belongs to the next batch.
  let idleFromMs = -Infinity;
  const num = (ev) => Number(ev.value);
  for (const ev of effective) {
    if (isKnobType(ev.event) && Number.isFinite(num(ev))) {
      noted[ev.event] = ev;
    } else if (ev.event === 'charge') {
      const after = (kind) => (noted[kind] && noted[kind].press_ms >= ev.press_ms ? num(noted[kind]) : null);
      const idleHeat = noted.heat && noted.heat.press_ms >= idleFromMs && num(noted.heat) > 0 ? num(noted.heat) : null;
      out.set(ev, { heat: after('heat') ?? idleHeat ?? CHARGE_KNOBS.heat, air: after('air') ?? CHARGE_KNOBS.air });
      idleFromMs = Infinity;
    } else if (ev.event === 'drop') {
      idleFromMs = ev.press_ms;
    }
  }
  return out;
}

export function effectiveEvents(events) {
  const effective = [];
  for (const ev of events) {
    if (ev.event === 'undo') {
      if (effective.length > 0 && effective[effective.length - 1].event !== 'end') {
        effective.pop();
      }
    } else {
      effective.push(ev);
    }
  }
  return effective;
}

// Knob notes made while no batch is live (preheat, between batches) are settings for the
// next batch: they go into that batch's startKnobs, not into the batch that already dropped.
export function extractBatches(events) {
  const effective = effectiveEvents(events);
  const byBatch = new Map();
  const knobs = { heat: null, air: null };
  const atCharge = chargeKnobs(effective);
  let live = false;
  for (const ev of effective) {
    const isKnob = isKnobType(ev.event);
    if (isKnob && Number.isFinite(Number(ev.value))) knobs[ev.event] = Number(ev.value);
    if (ev.event === 'charge') Object.assign(knobs, atCharge.get(ev));
    if (ev.event === 'charge') live = true;
    if (ev.event === 'drop' || ev.event === 'end') live = false;
    if (isKnob && !live) continue;
    if (!ev.batch || ev.batch <= 0) continue;
    if (!byBatch.has(ev.batch)) {
      byBatch.set(ev.batch, {
        batch: ev.batch,
        beanId: '',
        beanName: '',
        inG: null,
        charge: null,
        yellow: null,
        crack: null,
        crack2: null,
        drop: null,
        adjustments: [],
        startKnobs: null
      });
    }
    const b = byBatch.get(ev.batch);
    if (ev.event === 'charge') {
      b.startKnobs = { ...knobs };
      b.charge = ev;
      b.beanId = ev.bean_id || '';
      b.beanName = ev.bean_name || '';
      b.inG = ev.in_g;
    } else if (ev.event === 'yellow') b.yellow = ev;
    else if (ev.event === 'crack') b.crack = ev;
    else if (ev.event === 'crack2') b.crack2 = ev;
    else if (ev.event === 'drop') b.drop = ev;
    else if (ev.event === 'heat' || ev.event === 'air') b.adjustments.push(ev);
    else if (ev.event === 'bean') {
      // Named after the charge: the batch takes this bean (and weight, when given).
      b.beanId = ev.bean_id || '';
      b.beanName = ev.bean_name || '';
      if (ev.in_g) b.inG = ev.in_g;
    }
  }
  return Array.from(byBatch.values()).sort((a, b) => a.batch - b.batch);
}
