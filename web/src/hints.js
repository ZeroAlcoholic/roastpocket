// Live hint: at most one short line (≤10 characters) about the roast in progress.
// Only what the bean probe shows is used: BT, the 30 s RoR, TP, the tapped yellow and
// first crack, and a target drop temperature. The rules state what the curve does; they
// never grade it. "RoR must always fall" and "crash or flick is always bad" are contested
// in specialty practice, so a hint names the event and leaves the judgement to the roaster.
// Event temperatures come from this probe's own taps (calib.js), not from published values.
//
// Pure: hint() is a function of its inputs; holding a hint on screen is the caller's job.

import { SHAPE } from './profile.js';
import { crossingAfter } from './gapfill.js';

// The roaster acts on a hint one minute ahead: first crack comes within this.
export const FC_SOON_SEC = 60;
// Heat is cut in small steps 60-120 s before first crack (a late cut is what makes the RoR
// crash and flick back after the crack): this window asks for it when no cut is logged.
export const CUT_HEAT_SEC = 120;
// Near yellow: from this many °C under the probe's yellow temperature.
export const NEAR_DRY_C = 3;
// After first crack the flick check waits this long: RoR is still falling then.
export const FLICK_AFTER_FC_SEC = 45;
// Crash check window after first crack.
export const CRASH_UNTIL_FC_SEC = 120;

// First crack not tapped: the first reading after the turning point at this probe's
// first-crack temperature (the same rule as the archive's estimate, profile.js). Live
// timing and hints run on it, marked ≈; a tap at any time replaces it. Nothing is recorded.
export function autoCrack(samples, { tpMs, fcC }) {
  if (tpMs === null || tpMs === undefined || !(fcC > 0)) return null;
  return crossingAfter(samples, tpMs, fcC);
}

// ror: [{ tMs, ror|null }] (olsRorSeries), oldest first.
function rorAt(ror, tMs, tolMs = 3000) {
  let best = null;
  for (let k = ror.length - 1; k >= 0; k--) {
    const p = ror[k];
    if (p.ror === null) continue;
    if (p.tMs < tMs - tolMs) break;
    if (Math.abs(p.tMs - tMs) <= tolMs && (!best || Math.abs(p.tMs - tMs) < Math.abs(best.tMs - tMs))) best = p;
  }
  return best ? best.ror : null;
}

function rorSince(ror, fromMs, toMs) {
  return ror.filter((p) => p.ror !== null && p.tMs >= fromMs && p.tMs <= toMs).map((p) => p.ror);
}

// o: { nowMs, btC, ror, tp: {tMs}|null, chargeMs, yellowMs, crackMs,
//      fcC, dryC, targetDropC|null, dropFromLast?, heatCutSince(ms)|undefined }
//   heatCutSince(ms): true when a lower heat setting was logged after ms (knob log).
// Returns { key, text } or null. One hint at a time, most urgent first: curve shape after
// first crack, then the drop temperature, then first crack coming, then the heat cut ahead
// of it, then yellow coming.
export function hint(o) {
  const { nowMs, btC, ror, tp, crackMs } = o;
  if (o.chargeMs === null || o.chargeMs === undefined || !tp || typeof btC !== 'number') return null;
  const rNow = rorAt(ror, nowMs);
  const afterFc = crackMs !== null && crackMs !== undefined && nowMs >= crackMs;

  if (afterFc && rNow !== null) {
    const sinceFc = (nowMs - crackMs) / 1000;
    // Stall: RoR at or near zero for 30 s, still under the drop temperature.
    const last30 = rorSince(ror, nowMs - SHAPE.stallMinSec * 1000, nowMs);
    if (last30.length >= SHAPE.stallMinSec - 5 && last30.every((v) => v <= SHAPE.stallMaxRorC) &&
        !(o.targetDropC && btC >= o.targetDropC - 1)) {
      return { key: 'stall', text: '升溫停滯' };
    }
    // Crash: within 2 min of first crack, RoR fell ≥ 3 °C/min and ≥ 40 % inside 60 s.
    if (sinceFc <= CRASH_UNTIL_FC_SEC) {
      const win = rorSince(ror, nowMs - SHAPE.crashWindowSec * 1000, nowMs);
      const top = win.length ? Math.max(...win) : null;
      if (top !== null && top - rNow >= SHAPE.crashMinDropC && top > 0 && (top - rNow) / top >= SHAPE.crashMinFrac) {
        return { key: 'crash', text: '升溫率驟降' };
      }
    }
    // Flick: RoR turns up again after its low since first crack.
    if (sinceFc >= FLICK_AFTER_FC_SEC) {
      const low = Math.min(...rorSince(ror, crackMs, nowMs));
      const before = rorAt(ror, nowMs - 20000);
      if (rNow - low >= SHAPE.flickMinRiseC && before !== null && rNow > before) {
        return { key: 'flick', text: '升溫率上翹' };
      }
    }
  }

  if (afterFc && o.targetDropC) {
    // dropFromLast: the reference is this bean's last drop on this phone, not a planned
    // target. One earlier batch is a point to compare with, so the text names it as that.
    const t = Math.round(o.targetDropC);
    if (btC >= o.targetDropC - 1) return { key: 'drop', text: o.dropFromLast ? `上鍋下豆 ${t}°` : `到下豆溫 ${t}°` };
    return { key: 'toDrop', text: `${o.dropFromLast ? '距上鍋' : '距下豆'} ${Math.ceil(o.targetDropC - btC)}°` };
  }

  if (!afterFc && rNow !== null) {
    const dried = o.yellowMs !== null && o.yellowMs !== undefined ? true : btC >= o.dryC;
    // RoR rising again between drying and first crack (on this curve it should ease off).
    if (dried && nowMs >= tp.tMs + 90000) {
      const win = rorSince(ror, nowMs - 60000, nowMs);
      const before = rorAt(ror, nowMs - 20000);
      if (win.length && rNow - Math.min(...win) >= SHAPE.bumpMinRiseC && before !== null && rNow - before >= 1) {
        return { key: 'bump', text: '升溫率回升' };
      }
    }
    // First crack ahead: time to this probe's first-crack temperature at the current RoR.
    if (dried && rNow > 2 && btC < o.fcC) {
      const eta = ((o.fcC - btC) / rNow) * 60;
      if (eta <= FC_SOON_SEC) return { key: 'fcSoon', text: `一爆約 ${Math.max(10, Math.round(eta / 10) * 10)} 秒` };
      // Any cut since the turning point counts: some roasters step down before yellow.
      if (eta <= CUT_HEAT_SEC && !(o.heatCutSince && o.heatCutSince(tp.tMs))) return { key: 'cutHeat', text: '準備降火' };
    }
  }

  if (!afterFc && (o.yellowMs === null || o.yellowMs === undefined) && btC >= o.dryC - NEAR_DRY_C && btC < o.dryC + NEAR_DRY_C) {
    return { key: 'dry', text: '接近轉黃' };
  }
  return null;
}

// Between batches: where the drum stands against a charge temperature, in the last degrees
// where the roaster decides to charge. targetC is the plan's; with fromLast it is this
// bean's last charge on this phone instead. That one is a point to compare with (was this
// batch started like the last?), not a recommendation, and the text says which it is.
export const CHARGE_NEAR_C = 10;
export function chargeHint({ btC, targetC, fromLast = false }) {
  if (typeof btC !== 'number' || !(targetC > 0)) return null;
  const d = btC - targetC;
  const t = Math.round(targetC);
  if (Math.abs(d) <= 1) return { key: 'charge', text: fromLast ? `上鍋入豆 ${t}°` : `到入豆溫 ${t}°` };
  if (Math.abs(d) <= CHARGE_NEAR_C) {
    const n = Math.ceil(Math.abs(d));
    return { key: 'toCharge', text: fromLast ? `比上鍋${d > 0 ? '高' : '低'} ${n}°` : `入豆溫 ${d > 0 ? '高' : '低'} ${n}°` };
  }
  return null;
}

// Beans tipped in before the charge is tapped or detected: the reading falls through the
// target at several °C a second (an idle drum drifts a few °C a minute), so a fall this
// fast between two readings is not a drum settling on its charge temperature.
export const CHARGE_FALL_C_PER_S = 1;
export function fallingFast(prev, last) {
  if (!prev || !last) return false;
  const dt = (last.tMs - prev.tMs) / 1000;
  return dt > 0 && dt <= 2.5 && (prev.tempC - last.tempC) / dt > CHARGE_FALL_C_PER_S;
}

// One buzz when the drum reaches a charge target. buzzedC is the target already buzzed for
// (null: armed). It is armed again by a reading away from the target (next === null with a
// fresh reading), never by silence: a reading gap, the summary card or a pending detection
// leave it as it is. A new target (another bean, a changed plan) buzzes for itself.
// fresh: a good reading was judged this second. Returns { buzz, buzzedC }.
export function chargeBuzz(buzzedC, { fresh, next, targetC }) {
  if (!fresh) return { buzz: false, buzzedC };
  if (!next) return { buzz: false, buzzedC: null };
  if (next.key === 'charge' && buzzedC !== targetC) return { buzz: true, buzzedC: targetC };
  return { buzz: false, buzzedC };
}

// Keeps a hint on screen for holdMs after its condition last held, so a value hovering on
// a threshold does not blink the line every second. While held, only an equally or more
// urgent hint replaces it: RoR noise around a threshold (一爆約 60 秒 / 準備降火, 到下豆溫 /
// 距下豆) must not flip the line back and forth. A tap that moves the roast on (yellow,
// first crack) ends the hold at once: "一爆約 50 秒" must not outlive the crack it announced.
// state: { key, text, untilMs, stage } | null; stage: any value that changes with those taps.
export const HOLD_MS = 8000;
// 到下豆溫 ranks first: it is the one that must not wait for a held hint to time out.
// The two between-batch hints never meet the others (a charge starts a new stage).
const RANK = { drop: 7, stall: 6, crash: 6, flick: 6, toDrop: 4, bump: 3, fcSoon: 2, cutHeat: 1, dry: 0, charge: 1, toCharge: 0 };
export function holdHint(state, next, nowMs, stage = '', holdMs = HOLD_MS) {
  const held = state && nowMs < state.untilMs && state.stage === stage ? state : null;
  if (next && (!held || next.key === held.key || (RANK[next.key] ?? 0) >= (RANK[held.key] ?? 0))) {
    return { key: next.key, text: next.text, untilMs: nowMs + holdMs, stage };
  }
  return held;
}
