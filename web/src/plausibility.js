// Physical plausibility guard for the single machine temperature.
// A Modbus reply can pass CRC and still carry a wrong number (EMI from the igniter or
// drum motor, a loose thermocouple). One such spike looks exactly like a CHARGE or DROP
// break to the detector, so readings that are physically impossible are re-labelled
// (status 'spike' / 'range') - never edited, never interpolated. A level change that the
// next reading confirms is accepted, so a real step is delayed by one sample at most.
// A frozen value while heat is applied is reported (status stays 'ok') as a sensor fault.

export const LIMITS = Object.freeze({
  minC: 0,
  maxC: 300,
  maxRiseCPerS: 5,     // a drum probe cannot gain 5 °C in one second
  maxFallCPerS: 25,    // charge quench is the fastest real fall (~10 °C/s)
  confirmC: 3,         // the next reading within this of a jump confirms it
  frozenSec: 45,       // identical raw value this long above 100 °C = frozen sensor
  frozenMinC: 100
});

export class PlausibilityGuard {
  constructor(limits = LIMITS) {
    this.L = limits;
    this.reset();
  }

  reset() {
    this.last = null;       // last accepted { tMs, tempC }
    this.held = null;       // a rejected jump waiting for confirmation
    this.sameSince = null;  // { raw, tMs } for frozen-sensor tracking
    this.frozen = false;
  }

  // Returns the sample to store: the same object, or a copy with status changed.
  check(sample) {
    if (sample.status !== 'ok' || typeof sample.tempC !== 'number') return sample;
    const t = sample.tempC;
    if (t < this.L.minC || t > this.L.maxC) {
      return { ...sample, status: 'range', note: `out of range ${t}` };
    }
    this._trackFrozen(sample);
    if (!this.last) {
      this.last = { tMs: sample.tMs, tempC: t };
      return sample;
    }
    const dt = Math.max(0.5, (sample.tMs - this.last.tMs) / 1000);
    const d = t - this.last.tempC;
    const jump = d > this.L.maxRiseCPerS * dt || -d > this.L.maxFallCPerS * dt;
    if (!jump) {
      this.held = null;
      this.last = { tMs: sample.tMs, tempC: t };
      return sample;
    }
    if (this.held && Math.abs(t - this.held.tempC) <= this.L.confirmC) {
      // Two consecutive readings agree on the new level: it is real.
      this.held = null;
      this.last = { tMs: sample.tMs, tempC: t };
      return sample;
    }
    this.held = { tMs: sample.tMs, tempC: t };
    return { ...sample, status: 'spike', note: `jump ${d.toFixed(1)} °C in ${dt.toFixed(1)} s` };
  }

  _trackFrozen(sample) {
    const raw = Math.round(sample.tempC * 10);
    if (!this.sameSince || this.sameSince.raw !== raw) {
      this.sameSince = { raw, tMs: sample.tMs };
      this.frozen = false;
      return;
    }
    this.frozen = sample.tempC >= this.L.frozenMinC && (sample.tMs - this.sameSince.tMs) / 1000 >= this.L.frozenSec;
  }
}
