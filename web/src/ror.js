// Rate of rise (°C/min) as a 30 s ordinary-least-squares slope over trailing readings.
// Same rule as computeOlsRor() in roast.js (one or two missing readings are skipped, a
// longer hole restarts the window), but for a whole series in one pass with running sums.

import { ROR_MAX_GAP_MS } from './roast.js';

export function olsRorSeries(samples, windowMs = 30000, minSpanMs = 28500) {
  const out = [];
  let win = [];  // valid readings of the current run that lie inside the window
  let head = 0;  // first live entry of win
  let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
  let t0 = null;
  const add = (s, sign) => {
    const x = (s.tMs - t0) / 1000;
    n += sign; sx += sign * x; sy += sign * s.tempC; sxx += sign * x * x; sxy += sign * x * s.tempC;
  };
  for (const s of samples) {
    if (s.status !== 'ok' || typeof s.tempC !== 'number') {
      out.push({ tMs: s.tMs, ror: null });
      continue;
    }
    const prev = win.length > head ? win[win.length - 1] : null;
    if (!prev || s.tMs - prev.tMs > ROR_MAX_GAP_MS) {
      win = []; head = 0; n = 0; sx = sy = sxx = sxy = 0; t0 = s.tMs;
    }
    win.push(s);
    add(s, 1);
    while (s.tMs - win[head].tMs > windowMs) add(win[head++], -1);
    // Keep the queue short on a long run.
    if (head > 256) { win = win.slice(head); head = 0; }
    const span = s.tMs - win[head].tMs;
    const den = n * sxx - sx * sx;
    out.push({ tMs: s.tMs, tempC: s.tempC, ror: n >= 2 && span >= minSpanMs && den > 0 ? ((n * sxy - sx * sy) / den) * 60 : null });
  }
  return out;
}
