// Roast curve simulator for testing detection and profile metrics without a real roast.
// Model (single machine probe, like EL600 register 257):
//   bean temperature  Tb(t) = Tenv - (Tenv - Tgreen) * exp(-t / tauBean)   (Newtonian heating)
//   probe reading     P(t)  = Tb(t) + offset + (Pcharge - Tgreen - offset) * exp(-t / tauProbe)
// The probe starts at the preheat temperature, gets quenched by cold beans (turning point),
// then follows the beans with a small offset. tauBean is solved so that the probe reaches
// fcTempC exactly at the requested first-crack time, so every scenario hits its targets.
// Style modifiers reshape the heat input (longdry, midbump before first crack; crash, flick,
// stall after it). They scale the bean temperature rate, so the probe curve stays continuous,
// and tauBean is solved with the modifier applied, so first crack still lands on time.

const DEFAULTS = {
  totalSec: 600,
  dtrPct: 20,
  chargeC: 200,
  greenC: 25,
  fcTempC: 198,
  envC: 245,
  tauProbeSec: 34,
  probeOffsetC: 8,
  preheatSec: 90,
  postDropSec: 90,
  postDrop: 'fall',        // 'fall' | 'rise' | 'flat'
  postDropFallC: 45,
  postDropTauSec: 25,
  style: 'classic',        // 'classic' | 'crash' | 'flick' | 'crashflick' | 'stall' | 'longdry' | 'midbump'
  noiseC: 0.15,
  quantC: 0.1,
  gaps: [],                // [{ startSec, lenSec }] relative to charge; samples become 'timeout'
  preheatWobbleC: 1.2,
  sampleMs: 1000,
  seed: 1
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Bean temperature rate multiplier after first crack for each style.
function styleFactor(style, secAfterFc, devSec) {
  const x = secAfterFc;
  if (x < 0) return 1;
  switch (style) {
    case 'crash':
      return x < 45 ? 1 - 0.8 * (x / 45) : 0.2;
    case 'flick':
      return x < devSec * 0.55 ? 0.8 : 1.6;
    case 'crashflick':
      if (x < 40) return 1 - 0.85 * (x / 40);
      if (x < devSec * 0.6) return 0.15;
      return 1.3;
    case 'stall':
      return x < 30 ? 1 - 0.95 * (x / 30) : 0.05;
    default:
      return 1;
  }
}

// Heat-input multiplier before first crack for each style.
function preFcFactor(style, t, fcSec) {
  if (style === 'longdry') return 0.75 + 0.5 * (t / fcSec);              // slow start, late push
  if (style === 'midbump' && t > fcSec * 0.55 && t < fcSec * 0.72) return 1.6; // burner bump mid-Maillard
  return 1;
}

// One Euler-integrated roast from CHARGE (t = 0) to DROP. Returns the noiseless probe curve.
function integrate(o, tauBean, fcSec, step) {
  const devSec = o.totalSec - fcSec;
  const probe = [];
  let tb = o.greenC;
  const n = Math.round(o.totalSec / step);
  for (let k = 0; k <= n; k++) {
    const t = k * step;
    if (k > 0) {
      const base = (o.envC - tb) / tauBean;
      const mult = t < fcSec ? preFcFactor(o.style, t, fcSec) : styleFactor(o.style, t - fcSec, devSec);
      // Mild exotherm around first crack (beans release some heat for ~50 s).
      const exo = t > fcSec && t < fcSec + 50 ? 0.02 * Math.sin((Math.PI * (t - fcSec)) / 50) : 0;
      tb += (base * mult + exo) * step;
    }
    probe.push(tb + o.probeOffsetC + (o.chargeC - o.greenC - o.probeOffsetC) * Math.exp(-t / o.tauProbeSec));
  }
  return probe;
}

export function simulateRoast(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const rand = mulberry32(o.seed);
  const step = o.sampleMs / 1000;
  const fcSec = o.totalSec * (1 - o.dtrPct / 100);
  const fcK = Math.round(fcSec / step);

  // Solve tauBean (bisection) so the probe reaches fcTempC exactly at fcSec under the style.
  let lo = 10;
  let hi = 20000;
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    const curve = integrate({ ...o, totalSec: fcSec }, mid, fcSec, step);
    if (curve[Math.min(fcK, curve.length - 1)] > o.fcTempC) lo = mid; else hi = mid;
  }
  const tauBean = (lo + hi) / 2;
  const roastCurve = o.totalSec > 0 ? integrate(o, tauBean, fcSec, step) : [];

  const pre = Math.round(o.preheatSec);
  const post = Math.round(o.postDropSec);
  const samples = [];
  const nSteps = Math.round((pre + o.totalSec + post) / step);
  const dropProbe = roastCurve.length ? roastCurve[roastCurve.length - 1] : o.chargeC;
  for (let k = 0; k <= nSteps; k++) {
    const tAbs = k * step;
    const t = tAbs - pre; // seconds since charge
    let probe;
    if (t < 0 || !roastCurve.length) {
      // Preheat hover: slow wobble around charge temperature (burner cycling).
      probe = o.chargeC + o.preheatWobbleC * Math.sin(tAbs / 23) + 0.3 * Math.sin(tAbs / 7);
    } else if (t <= o.totalSec) {
      probe = roastCurve[Math.min(roastCurve.length - 1, Math.round(t / step))];
    } else {
      // After drop the probe sees an empty drum.
      const x = t - o.totalSec;
      if (o.postDrop === 'fall') probe = dropProbe - o.postDropFallC * (1 - Math.exp(-x / o.postDropTauSec));
      else if (o.postDrop === 'rise') probe = dropProbe + 25 * (1 - Math.exp(-x / 15));
      else probe = dropProbe + 0.02 * x;
    }
    const inGap = t >= 0 && o.gaps.some((g) => t >= g.startSec && t < g.startSec + g.lenSec);
    const noisy = probe + (rand() - 0.5) * 2 * o.noiseC;
    const q = Math.round(noisy / o.quantC) * o.quantC;
    samples.push({
      slot: k,
      tMs: Math.round(tAbs * 1000),
      status: inGap ? 'timeout' : 'ok',
      tempC: inGap ? null : Number(q.toFixed(1))
    });
  }

  // Ground truth from the noiseless curve.
  let tpK = 0;
  for (let k = 0; k <= Math.min(fcK, roastCurve.length - 1); k++) if (roastCurve[k] < roastCurve[tpK]) tpK = k;
  const truth = {
    chargeSec: pre,
    fcSec: pre + fcSec,
    dropSec: pre + o.totalSec,
    totalSec: o.totalSec,
    dtrPct: o.dtrPct,
    style: o.style,
    postDrop: o.postDrop,
    tauBean,
    tpSec: pre + tpK * step,
    tpC: roastCurve.length ? roastCurve[tpK] : null,
    curve: roastCurve
  };
  return { samples, truth, options: o };
}

// Scenario matrix used by tests and the simulation report.
// Total times cover 6-18 min with emphasis on the common 8-14 min window.
export function scenarioMatrix() {
  const out = [];
  const totals = [6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 18];
  const styles = ['classic', 'crash', 'flick', 'crashflick', 'stall', 'longdry', 'midbump'];
  let seed = 11;
  for (const min of totals) {
    for (const style of styles) {
      // Shorter roasts run hotter and with lower DTR; longer roasts cooler with higher DTR.
      const dtrPct = min <= 7 ? 16 : min >= 16 ? 24 : 18 + (min - 8) * 0.6;
      const chargeC = min <= 7 ? 215 : min >= 16 ? 180 : 205 - (min - 8) * 3;
      const envC = min <= 7 ? 275 : min >= 16 ? 228 : 255 - (min - 8) * 3.5;
      out.push({
        id: `${min}m-${style}`,
        totalSec: min * 60,
        dtrPct,
        chargeC,
        envC,
        style,
        postDrop: seed % 5 === 0 ? 'rise' : 'fall',
        seed: seed++
      });
    }
  }
  return out;
}

// A drill session: preheat, then several batches with the drum recovering in between.
// Returns one reading per second: [{ tempC }] (null = simulated read failure).
export function simulateSession(batches = [
  { totalSec: 600, style: 'classic', chargeC: 200, seed: 21 },
  { totalSec: 630, style: 'crash', chargeC: 203, seed: 22 },
  { totalSec: 570, style: 'flick', chargeC: 205, seed: 23 }
], { firstPreheatSec = 75, betweenSec = 150 } = {}) {
  const out = [];
  let level = null;
  batches.forEach((b, n) => {
    const preheatSec = n === 0 ? firstPreheatSec : betweenSec;
    const { samples } = simulateRoast({ ...b, preheatSec, postDropSec: 60 });
    // Between batches the drum climbs from the post-drop level back to the next charge temp.
    samples.forEach((s, k) => {
      let t = s.tempC;
      if (level !== null && k < preheatSec && t !== null) {
        const w = Math.min(1, k / (preheatSec * 0.7));
        t = Math.round((level + (t - level) * (1 - Math.pow(1 - w, 2))) * 10) / 10;
      }
      out.push({ tempC: t });
    });
    const last = samples[samples.length - 1];
    level = last.tempC;
  });
  return out;
}
