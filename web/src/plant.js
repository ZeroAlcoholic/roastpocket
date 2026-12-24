// Virtual roaster + virtual EL600 for drills and fault tests.
//
// RoasterPlant: a small lumped thermal model driven by the two mechanical knobs.
//   drum air  Te: relaxes toward 150 + 1.4*heat - 0.24*air °C with tau 70 s
//   beans     Tb: dTb/dt = (Te - Tb) * k,  k = (1 + 0.0024*air) / tauBean(batch)
//             plus a small exotherm while 196-212 °C (first crack)
//   probe     P:  dP/dt = (mix - P) / tauProbe, mix = beans when charged, else drum air
// Heat and air are 0..100, the scales recorded in the app (knobs.js); the numbers are
// chosen so knob changes move RoR by a few °C/min within ~30-60 s, like a small drum roaster.
//
// FaultyEl600: turns the probe temperature into Modbus RTU reply bytes (the real wire
// format, parsed by the real modbus.js) and injects faults on the way:
//   sensor  : noise bursts, EMI spikes (valid CRC, wrong value), frozen value, offset drift
//   wire    : CRC corruption, truncated frames, exception replies, latency, timeouts
//   link    : USB disconnect windows (no reply at all for N seconds)

import { crc16 } from './modbus.js';

// Bean temperature at which the virtual roaster's first crack starts.
export const PLANT_FC_C = 196;

export class RoasterPlant {
  // emptyProbeC: probe offset from drum air once the beans are out. Negative = the reading
  // falls after DROP (probe cools in the empty, vented drum); 0 = it rises to drum air.
  // Which one the EL600 does is not measured yet: tests cover both.
  constructor({ ambientC = 25, batchG = 400, seed = 7, emptyProbeC = -60 } = {}) {
    this.emptyProbeC = emptyProbeC;
    this.dropped = false;
    this.amb = ambientC;
    this.batchG = batchG;
    this.heat = 70;
    this.air = 20;
    this.te = 205;
    this.tb = ambientC;
    this.probe = 200;
    this.charged = false;
    this.exoDone = 0;
    this.seed = seed;
  }

  // Continue from a known probe reading (drill recovered after a reload).
  resume(probeC, charged) {
    this.probe = probeC;
    this.charged = charged;
    this.dropped = !charged;
    if (charged) {
      this.tb = probeC - 6;
      this.te = Math.max(this.te, probeC + 25);
    }
  }

  setKnobs({ heat, air }) {
    if (heat != null) this.heat = Math.max(0, Math.min(100, heat));
    if (air != null) this.air = Math.max(0, Math.min(100, air));
  }

  charge(batchG = this.batchG) {
    this.dropped = false;
    this.batchG = batchG;
    this.tb = this.amb;
    this.charged = true;
    this.exoDone = 0;
  }

  drop() {
    this.charged = false;
    this.dropped = true;
  }

  step(dt = 1) {
    const teTarget = 150 + 1.4 * this.heat - 0.24 * this.air;
    this.te += ((teTarget - this.te) / 70) * dt;
    if (this.charged) {
      const tauBean = 300 * Math.sqrt(this.batchG / 400);
      const k = (1 + 0.0024 * this.air) / tauBean;
      let d = (this.te - this.tb) * k;
      if (this.tb > PLANT_FC_C && this.tb < 212 && this.exoDone < 60) {
        d += 0.03;
        this.exoDone += dt;
      }
      this.tb += d * dt;
      // Cold beans pull the drum air down too.
      this.te -= Math.max(0, this.te - this.tb) * 0.0025 * dt * (this.batchG / 400);
    }
    const mix = this.charged ? this.tb + 6 : this.te - 4 + (this.dropped ? this.emptyProbeC : 0);
    const tauProbe = this.charged ? 30 : 20;
    this.probe += ((mix - this.probe) / tauProbe) * dt;
    return this.probe;
  }
}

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

export function replyBytes(raw) {
  const v = Math.max(0, Math.min(0xffff, Math.round(raw)));
  const b = new Uint8Array([0x01, 0x03, 0x02, (v >> 8) & 0xff, v & 0xff, 0, 0]);
  const c = crc16(b, 5);
  b[5] = c & 0xff;
  b[6] = (c >> 8) & 0xff;
  return b;
}

function exceptionBytes() {
  const b = new Uint8Array([0x01, 0x83, 0x02, 0, 0]);
  const c = crc16(b, 3);
  b[3] = c & 0xff;
  b[4] = (c >> 8) & 0xff;
  return b;
}

// Per-second probabilities / magnitudes. 'clean' is the R2 field result (120/120 ok).
export const FAULT_PROFILES = Object.freeze({
  clean: { label: '正常（實測 R2）' },
  noisy: { label: '感測器不穩', noiseC: 0.6, burstP: 0.01, burstLen: 12, burstC: 2.5 },
  emi: { label: '點火／馬達電磁干擾', spikeP: 0.02, spikeC: [-180, -60, 60, 400], crcP: 0.01 },
  congested: { label: '訊號壅塞', latencyP: 0.15, latencyMs: [350, 900], timeoutP: 0.04, truncP: 0.02 },
  loose: { label: '接頭鬆動', disconnectP: 0.004, disconnectSec: [3, 12], crcP: 0.02, truncP: 0.02 },
  frozen: { label: '讀值凍結', freezeAtSec: 240, freezeSec: 60 },
  drift: { label: '零點漂移', driftCPerMin: 0.8 },
  chaos: { label: '全部混合', noiseC: 0.5, burstP: 0.008, burstLen: 8, burstC: 2, spikeP: 0.01, spikeC: [-150, 380], crcP: 0.01, latencyP: 0.08, latencyMs: [350, 700], timeoutP: 0.02, truncP: 0.01, disconnectP: 0.002, disconnectSec: [3, 8] }
});

export class FaultyEl600 {
  constructor(profile = 'clean', seed = 99) {
    this.setProfile(profile);
    this.rand = mulberry32(seed);
    this.burstLeft = 0;
    this.disconnectLeft = 0;
    this.frozenRaw = null;
    this.sec = 0;
  }

  setProfile(name) {
    if (!FAULT_PROFILES[name]) throw new Error(`unknown fault profile "${name}" (use ${Object.keys(FAULT_PROFILES).join(', ')})`);
    this.name = name;
    this.f = FAULT_PROFILES[name];
  }

  // One poll. Returns { bytes: Uint8Array, rttMs, disconnected } like the USB layer sees it.
  poll(trueC, timeoutMs = 400) {
    const f = this.f;
    const r = this.rand;
    this.sec += 1;
    if (this.disconnectLeft > 0) {
      this.disconnectLeft -= 1;
      return { bytes: new Uint8Array(0), rttMs: null, disconnected: true };
    }
    if (f.disconnectP && r() < f.disconnectP) {
      const [a, b] = f.disconnectSec;
      this.disconnectLeft = Math.round(a + r() * (b - a)) - 1;
      return { bytes: new Uint8Array(0), rttMs: null, disconnected: true };
    }
    let t = trueC;
    if (f.noiseC) t += (r() - 0.5) * 2 * f.noiseC;
    if (f.burstP && this.burstLeft <= 0 && r() < f.burstP) this.burstLeft = f.burstLen;
    if (this.burstLeft > 0) {
      t += (r() - 0.5) * 2 * f.burstC;
      this.burstLeft -= 1;
    }
    if (f.driftCPerMin) t += (f.driftCPerMin * this.sec) / 60;
    let raw = Math.round(t * 10);
    if (f.freezeAtSec && this.sec >= f.freezeAtSec && this.sec < f.freezeAtSec + f.freezeSec) {
      if (this.frozenRaw === null) this.frozenRaw = raw;
      raw = this.frozenRaw;
    }
    if (f.spikeP && r() < f.spikeP) {
      const choices = f.spikeC;
      raw = Math.max(0, Math.round((t + choices[Math.floor(r() * choices.length)]) * 10));
    }
    let rtt = 22 + Math.round(r() * 8);
    if (f.latencyP && r() < f.latencyP) {
      const [a, b] = f.latencyMs;
      rtt = Math.round(a + r() * (b - a));
    }
    if (rtt > timeoutMs || (f.timeoutP && r() < f.timeoutP)) {
      return { bytes: new Uint8Array(0), rttMs: null, disconnected: false };
    }
    if (f.exceptionP && r() < f.exceptionP) return { bytes: exceptionBytes(), rttMs: rtt, disconnected: false };
    let bytes = replyBytes(raw);
    if (f.truncP && r() < f.truncP) bytes = bytes.slice(0, 3 + Math.floor(r() * 3));
    else if (f.crcP && r() < f.crcP) {
      bytes = new Uint8Array(bytes);
      bytes[3 + Math.floor(r() * 2)] ^= 1 << Math.floor(r() * 8);
    }
    return { bytes, rttMs: rtt, disconnected: false };
  }
}

import { parseReply } from './modbus.js';

// One virtual poll through the same path as the USB layer: bytes -> parseReply.
export function pollVirtual(plant, el600, dt = 1) {
  const trueC = plant.step(dt);
  const r = el600.poll(trueC);
  if (r.disconnected) return { status: 'no_device', raw257: null, tempC: null, rttMs: null, reason: '模擬斷線', trueC };
  const parsed = parseReply(r.bytes);
  return { ...parsed, rttMs: parsed.status === 'ok' ? r.rttMs : null, trueC };
}

// A full scripted roast on the virtual roaster. knobPlan: [{ atSec, heat?, air? }] relative
// to CHARGE (negative = during preheat). The roast drops when beans reach dropBeanC.
// Returns raw polled samples (before the plausibility guard) and the true event times.
export function virtualRoast({ profile = 'clean', seed = 5, preheatSec = 120, batchG = 400, dropBeanC = 210, knobPlan = null, postDropSec = 60, maxRoastSec = 1500, emptyProbeC = -60 } = {}) {
  const plant = new RoasterPlant({ batchG, seed, emptyProbeC });
  const el = new FaultyEl600(profile, seed);
  const plan = (knobPlan || [{ atSec: -999, heat: 70, air: 20 }, { atSec: 0, heat: 85 }, { atSec: 300, air: 40 }, { atSec: 450, heat: 75 }]).map((p) => ({ ...p }));
  const samples = [];
  const truth = { chargeSec: preheatSec, fcSec: null, dropSec: null, knobs: [] };
  let k = 0;
  let dropped = null;
  const applyKnobs = (rel) => {
    for (const p of plan) if (p.atSec <= rel && !p.done) { plant.setKnobs(p); p.done = true; truth.knobs.push({ sec: k, heat: plant.heat, air: plant.air }); }
  };
  plan.forEach((p) => { p.done = false; });
  for (; k < preheatSec + maxRoastSec; k++) {
    const rel = k - preheatSec;
    if (k === preheatSec) plant.charge(batchG);
    applyKnobs(rel);
    const s = pollVirtual(plant, el);
    samples.push({ slot: k, tMs: k * 1000, ...s });
    if (plant.charged && truth.fcSec === null && plant.tb >= PLANT_FC_C) truth.fcSec = k;
    if (plant.charged && plant.tb >= dropBeanC) { plant.drop(); dropped = k; truth.dropSec = k; break; }
  }
  if (dropped !== null) {
    for (let j = 1; j <= postDropSec; j++) {
      const s = pollVirtual(plant, el);
      samples.push({ slot: k + j, tMs: (k + j) * 1000, ...s });
    }
  }
  return { samples, truth };
}
