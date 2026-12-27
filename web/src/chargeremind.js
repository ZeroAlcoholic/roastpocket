// SPDX-License-Identifier: GPL-3.0-or-later
// What to do at the knobs when the beans go in, shown large over the chart for a few
// seconds. It asks for nothing: it goes away by itself, and touches pass through it.

export const REMIND_MS = 8000;

// knobs: the settings the charge starts with ({ heat, air }).
export function chargeRemindText(knobs) {
  const parts = [];
  if (knobs && knobs.air !== null && knobs.air !== undefined) parts.push(knobs.air === 0 ? '風門歸 0' : `風門 ${knobs.air}`);
  if (knobs && knobs.heat !== null && knobs.heat !== undefined) parts.push(`開火 ${knobs.heat}`);
  return parts.join(' · ');
}

export class ChargeRemind {
  // Wrapped: the browser's setTimeout refuses to be called as another object's method.
  constructor(el, { setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) } = {}) {
    this.el = el;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.timer = null;
  }

  show(text, ms = REMIND_MS) {
    this.hide();
    if (!text) return;
    this.el.textContent = text;
    this.el.classList.remove('hidden');
    this.timer = this.setTimer(() => this.hide(), ms);
  }

  hide() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.el.classList.add('hidden');
  }
}
