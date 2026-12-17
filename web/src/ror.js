// Rate of rise (°C/min) as a 30 s ordinary-least-squares slope over trailing samples.
// A gap (non-ok sample or > 1.8 s between readings) resets the window: the slope is
// never computed across missing data. Same rule as computeOlsRor() in roast.js, but
// for a whole series in one pass (O(n) with running sums).

export function olsRorSeries(samples, windowMs = 30000, minSpanMs = 28500) {
  const out = [];
  let start = 0; // index of the first sample in the current continuous run
  let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
  let lo = 0;    // first index inside the window
  let t0 = null;
  const add = (s, sign) => {
    const x = (s.tMs - t0) / 1000;
    n += sign; sx += sign * x; sy += sign * s.tempC; sxx += sign * x * x; sxy += sign * x * s.tempC;
  };
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const okS = s.status === 'ok' && typeof s.tempC === 'number';
    const prev = i > 0 ? samples[i - 1] : null;
    const brk = !okS || !prev || prev.status !== 'ok' || typeof prev.tempC !== 'number' || s.tMs - prev.tMs > 1800;
    if (!okS) {
      out.push({ tMs: s.tMs, ror: null });
      n = 0; sx = sy = sxx = sxy = 0; t0 = null;
      continue;
    }
    if (brk) {
      start = i; lo = i; n = 0; sx = sy = sxx = sxy = 0; t0 = s.tMs;
    }
    add(s, 1);
    while (s.tMs - samples[lo].tMs > windowMs) {
      add(samples[lo], -1);
      lo++;
    }
    const span = s.tMs - samples[Math.max(lo, start)].tMs;
    const den = n * sxx - sx * sx;
    out.push({ tMs: s.tMs, tempC: s.tempC, ror: n >= 2 && span >= minSpanMs && den > 0 ? ((n * sxy - sx * sy) / den) * 60 : null });
  }
  return out;
}
