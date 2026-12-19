// Reading gaps (the USB plug pulled and pushed back, a page that was away) are bridged
// by a straight line between the good readings on either side. The stored samples never
// change: a bridge is computed when the curve is drawn or a batch is measured, and it is
// always marked, so it is never taken for a reading.
// Without a bridge an event tapped inside the gap had no temperature (first crack with
// an empty fc_c) and the curve showed a hole where the beans were still heating.

// A longer gap is not bridged: over minutes the heat input may have changed, and a
// straight line would show a curve that did not happen.
export const BRIDGE_MAX_MS = 300000;
// Good readings further apart than this have a gap between them (sampling is 1 Hz).
export const READ_STEP_MS = 2500;

const good = (s) => s.status === 'ok' && typeof s.tempC === 'number';

// The good readings just before and just after tMs, when both exist and are close enough.
function around(samples, tMs, maxMs) {
  let before = null;
  let after = null;
  for (const s of samples) {
    if (!good(s)) continue;
    if (s.tMs <= tMs) before = s;
    else { after = s; break; }
  }
  // Two readings a normal step apart are no gap: their slope is only rounding noise.
  if (!before || !after || after.tMs - before.tMs <= READ_STEP_MS || after.tMs - before.tMs > maxMs) return null;
  return { before, after };
}

// Bridged temperature at tMs, or null when tMs is not inside a bridgeable gap.
export function bridgedTempAt(samples, tMs, maxMs = BRIDGE_MAX_MS) {
  const a = around(samples, tMs, maxMs);
  if (!a) return null;
  const k = (tMs - a.before.tMs) / (a.after.tMs - a.before.tMs);
  return a.before.tempC + k * (a.after.tempC - a.before.tempC);
}

// Rate of rise of the bridge at tMs (°C/min), or null. The 30 s RoR fit restarts after a
// gap, so inside one this straight-line slope is the only rate there is.
export function bridgedRorAt(samples, tMs, maxMs = BRIDGE_MAX_MS) {
  const a = around(samples, tMs, maxMs);
  if (!a) return null;
  return ((a.after.tempC - a.before.tempC) / (a.after.tMs - a.before.tMs)) * 60000;
}

// Every gap in samples that is bridged: [{ from: {tMs, tempC}, to: {tMs, tempC} }].
export function gapBridges(samples, maxMs = BRIDGE_MAX_MS) {
  const out = [];
  let prev = null;
  for (const s of samples) {
    if (!good(s)) continue;
    if (prev && s.tMs - prev.tMs > READ_STEP_MS && s.tMs - prev.tMs <= maxMs) {
      out.push({ from: { tMs: prev.tMs, tempC: prev.tempC }, to: { tMs: s.tMs, tempC: s.tempC } });
    }
    prev = s;
  }
  return out;
}
