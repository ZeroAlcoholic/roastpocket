// Heat / air knob bar. The roaster's knobs are mechanical: the app cannot read them, so
// the bar records what the roaster sets. Current values come from the recorded
// (undo-resolved) events, so the bar and the chart always agree.
//
// Two ways to set a knob, both grouped into one recorded event:
//   − / ＋        one step (heat 5, air 10) for fine trims
//   tap the value  picker with one-tap presets (incl. 0 and 100 = fully closed / open) and a
//                  slider; a full swing is two taps, never a run of single steps.
// Changes are grouped: the value shows at once, and one event is recorded when the input
// stops, stamped with the first touch. Recording each tap instead would hit the event
// double-tap guard and silently lose steps.

import { effectiveEvents, isKnobType, chargeKnobs } from './roast.js';

export const KNOBS = Object.freeze({
  heat: Object.freeze({ label: '火力', short: '火', min: 0, max: 100, step: 5, band: [70, 90], presets: [0, 60, 70, 75, 80, 85, 90, 100] }),
  air: Object.freeze({ label: '風門', short: '風', min: 0, max: 100, step: 10, band: null, presets: [0, 20, 40, 60, 80, 100] })
});

const KNOB_SETTLE_MS = 600;
export const PICKER_IDLE_MS = 5000;

const isKnobEvent = (ev) => isKnobType(ev.event) && Number.isFinite(Number(ev.value));

// Every setting in time order: the ones the roaster noted, and at each charge the ones the
// charge puts in place (see CHARGE_KNOBS) where they change something.
export function knobMarks(events) {
  const marks = [];
  const cur = { heat: null, air: null };
  const effective = effectiveEvents(events);
  const atCharge = chargeKnobs(effective);
  for (const ev of effective) {
    if (isKnobEvent(ev)) {
      cur[ev.event] = Number(ev.value);
      marks.push({ tMs: ev.press_ms, kind: ev.event, value: cur[ev.event] });
    } else if (ev.event === 'charge') {
      for (const [kind, value] of Object.entries(atCharge.get(ev))) {
        if (cur[kind] === value) continue;
        cur[kind] = value;
        marks.push({ tMs: ev.press_ms, kind, value, auto: true });
      }
    }
  }
  // A setting noted just after an automatic charge's moment sits before it in the list.
  return marks.map((m, k) => [m, k]).sort((a, b) => a[0].tMs - b[0].tMs || a[1] - b[1]).map((x) => x[0]);
}

export function currentKnobs(events) {
  const cur = { heat: null, air: null };
  for (const m of knobMarks(events)) cur[m.kind] = m.value;
  return cur;
}

// Was the heat turned down after fromMs? (a logged heat setting lower than the one in
// effect before it). Unknown earlier setting: a logged setting under 100 counts as a cut.
export function heatCutAfter(events, fromMs) {
  let cur = null;
  for (const m of knobMarks(events)) {
    if (m.kind !== 'heat') continue;
    if (m.tMs > fromMs && (cur === null ? m.value < 100 : m.value < cur)) return true;
    cur = m.value;
  }
  return false;
}

// Snap any value onto the knob's scale.
export function snapKnob(kind, v) {
  const k = KNOBS[kind];
  if (!k) throw new Error(`unknown knob "${kind}"`);
  const n = Math.round(Number(v) / k.step) * k.step;
  return Math.max(k.min, Math.min(k.max, n));
}

// Next value for a −/＋ tap (dir = ±1). Unknown position: null (the picker asks for it).
export function stepKnob(kind, current, dir) {
  if (current === null || current === undefined) return null;
  return snapKnob(kind, current + dir * KNOBS[kind].step);
}

export class KnobBar {
  // onSet(kind, value, pressMono, confirmMono?): records the event (confirmMono given by flush)
  // onPending(): a grouped change started or ended (the undo button follows it)
  constructor(el, onSet, now = () => performance.now(), onPending = () => {}) {
    this.el = el;
    this.onSet = onSet;
    this.now = now;
    this.onPending = onPending;
    this.cur = { heat: null, air: null };
    this.pending = {}; // kind -> { value, pressMono, timer }
    this.enabled = false;
    this.live = true;
    this.open = null;
    this.idleTimer = null;
    el.innerHTML = Object.entries(KNOBS).map(([kind, k]) => `
      <div class="knob" data-kind="${kind}">
        <span class="k-lbl" title="${k.label}">${k.short}</span>
        <button class="k-step" data-d="-1" type="button" aria-label="${k.label}減 ${k.step}">−</button>
        <button class="k-val" type="button" aria-label="${k.label}，點一下選擇">
          <span class="k-num">–</span>
          <span class="k-gauge" aria-hidden="true">${k.band ? `<i class="k-band" style="left:${k.band[0]}%;width:${k.band[1] - k.band[0]}%"></i>` : ''}<i class="k-fill"></i></span>
        </button>
        <button class="k-step" data-d="1" type="button" aria-label="${k.label}加 ${k.step}">＋</button>
      </div>`).join('') + '<div class="k-pick hidden" role="dialog" aria-modal="false"></div>';
    this.pick = el.querySelector('.k-pick');
    el.querySelectorAll('.knob').forEach((box) => {
      const kind = box.dataset.kind;
      box.querySelectorAll('.k-step').forEach((b) => {
        b.onclick = () => {
          const v = stepKnob(kind, this.shown(kind), Number(b.dataset.d));
          if (v === null) this.openPicker(kind);
          else this.stage(kind, v);
          // −/＋ next to an open picker is still using it.
          if (this.open) this.armIdle();
        };
      });
      box.querySelector('.k-val').onclick = () => (this.open === kind ? this.closePicker() : this.openPicker(kind));
    });
    // The picker covers the live numbers, so it never stays up by itself: a tap anywhere
    // outside the knob bar closes it (capture phase: that tap still reaches its button),
    // and so does a pause. A touch inside the picker restarts the pause.
    const doc = el.ownerDocument;
    if (doc) {
      doc.addEventListener('pointerdown', (e) => { if (this.open && !this.el.contains(e.target)) this.closePicker(); }, true);
    }
    this.pick.addEventListener('pointerdown', () => this.armIdle());
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      // A slider still held is not idle.
      if (Object.values(this.pending).some((p) => p.timer === null)) this.armIdle();
      else this.closePicker();
    }, PICKER_IDLE_MS);
  }

  shown(kind) {
    return this.pending[kind] ? this.pending[kind].value : this.cur[kind];
  }

  openPicker(kind) {
    const k = KNOBS[kind];
    const v = this.shown(kind);
    this.open = kind;
    this.pick.innerHTML = `
      <div class="kp-head"><span class="kp-lbl">${k.label}</span><b class="kp-val">${v === null ? '–' : v}</b><button type="button" class="kp-x" aria-label="關閉">✕</button></div>
      <input class="kp-range" type="range" min="${k.min}" max="${k.max}" step="${k.step}" value="${v === null ? (k.band ? k.band[0] : 50) : v}" aria-label="${k.label}">
      <div class="kp-chips" style="--cols:${Math.ceil(k.presets.length / 2)}">${k.presets.map((p) => `<button type="button" data-v="${p}" class="${p === v ? 'on' : ''}${p === k.min ? ' end' : ''}${p === k.max ? ' end' : ''}">${p === k.min ? '關' : p === k.max ? '全開' : p}</button>`).join('')}</div>`;
    this.pick.classList.remove('hidden');
    const range = this.pick.querySelector('.kp-range');
    // While the thumb is held nothing is recorded (a pause mid-drag is not a setting);
    // release ('change') starts the normal settle.
    range.oninput = () => this.stage(kind, Number(range.value), null);
    range.onchange = () => this.stage(kind, Number(range.value));
    this.pick.querySelectorAll('.kp-chips button').forEach((b) => {
      b.onclick = () => {
        this.stage(kind, Number(b.dataset.v));
        this.closePicker();
      };
    });
    this.pick.querySelector('.kp-x').onclick = () => this.closePicker();
    this.armIdle();
  }

  // A value shown by a held slider is settled, never dropped, when the picker goes away.
  closePicker() {
    clearTimeout(this.idleTimer);
    this.open = null;
    this.pick.classList.add('hidden');
    for (const [kind, p] of Object.entries(this.pending)) if (p.timer === null) this.stage(kind, p.value);
  }

  // Undo while a knob change is still grouping: drop it (it was never recorded).
  // Returns true when something was cancelled, so the caller does not undo an older mark.
  cancelPending() {
    const kinds = Object.keys(this.pending);
    for (const k of kinds) clearTimeout(this.pending[k].timer);
    this.pending = {};
    this.render();
    if (kinds.length) this.onPending();
    return kinds.length > 0;
  }

  hasPending() {
    return Object.keys(this.pending).length > 0;
  }

  // Record every grouped change now. Called before any other mark is recorded, so a knob
  // change made just before 一爆 / 下豆 / END keeps its place in the event order (and the
  // single undo still targets the mark that was tapped last).
  // atMono: the confirm time of the mark that triggers the flush. The knob change is
  // confirmed at that same moment: a later stamp would put it after the mark, and the
  // state machine refuses a mark whose confirm time is earlier than the last event's.
  flush(atMono) {
    const kinds = Object.keys(this.pending);
    for (const kind of kinds) {
      const p = this.pending[kind];
      clearTimeout(p.timer);
      delete this.pending[kind];
      if (this.worthNoting(kind, p.value)) this.onSet(kind, p.value, Math.min(p.pressMono, atMono), atMono);
    }
    if (!kinds.length) return;
    this.render();
    this.onPending();
  }

  // settleMs null = hold (slider thumb down): show the value, record nothing yet.
  stage(kind, value, settleMs = KNOB_SETTLE_MS) {
    const v = snapKnob(kind, value);
    const fresh = !this.pending[kind];
    const p = this.pending[kind] || { pressMono: this.now() };
    clearTimeout(p.timer);
    p.value = v;
    p.timer = settleMs === null ? null : setTimeout(() => {
      delete this.pending[kind];
      if (this.worthNoting(kind, p.value)) this.onSet(kind, p.value, p.pressMono);
      this.render();
      this.onPending();
    }, settleMs);
    this.pending[kind] = p;
    this.render();
    if (fresh) this.onPending();
  }

  // The same value again says nothing during a roast. Between batches it does: it is the
  // roaster choosing that setting for the next charge, which otherwise starts from its own.
  worthNoting(kind, value) {
    return value !== this.cur[kind] || !this.live;
  }

  update(events, enabled, live = true) {
    this.cur = currentKnobs(events);
    this.enabled = enabled;
    this.live = live;
    if (!enabled) {
      // No session: a change still grouping has nowhere to go (flush() runs before END).
      for (const p of Object.values(this.pending)) clearTimeout(p.timer);
      this.pending = {};
      this.closePicker();
    }
    this.render();
  }

  render() {
    this.el.querySelectorAll('.knob').forEach((box) => {
      const kind = box.dataset.kind;
      const v = this.shown(kind);
      box.classList.toggle('staged', !!this.pending[kind]);
      box.classList.toggle('unset', v === null);
      const num = box.querySelector('.k-num');
      const txt = v === null ? '–' : String(v);
      if (num.textContent !== txt) {
        num.textContent = txt;
        const val = box.querySelector('.k-val');
        val.classList.remove('changed');
        void val.offsetWidth; // restart the confirm flash
        val.classList.add('changed');
      }
      box.querySelector('.k-fill').style.width = `${v === null ? 0 : v}%`;
      if (this.open === kind) {
        // Keep an open picker in step with −/＋ taps.
        this.pick.querySelector('.kp-val').textContent = txt;
        const range = this.pick.querySelector('.kp-range');
        if (v !== null && Number(range.value) !== v) range.value = String(v);
        this.pick.querySelectorAll('.kp-chips button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === v));
      }
      box.querySelectorAll('button').forEach((b) => { b.disabled = !this.enabled; });
    });
  }
}
