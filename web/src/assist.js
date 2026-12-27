// Live assist: wires detection, the chart, the flow panels and the batch summary to the
// app's state. app.js owns sampling, storage and the roast state machine; this module
// only reads that state through the getters it is given and calls back for one action:
// recording a human-confirmed event.

import { EventDetector } from './detect.js';
import { olsRorSeries } from './ror.js';
import { computeProfile, compareToReference, eventTempC, DRY_END_C } from './profile.js';
import { buildChartModel } from './roastview.js';
import { buildScene, paintCanvas } from './chart.js';
import { renderStepper, renderPhaseBar, renderSuggestion, renderSummary } from './livepanel.js';
import { knobMarks, heatCutAfter } from './knobs.js';
import { hint, holdHint, autoCrack, chargeHint, chargeBuzz, fallingFast } from './hints.js';
import { batchHasBean } from './beantag.js';
import { crossingAfter } from './gapfill.js';
import { extractBatches, isAutoMark } from './roast.js';

const PLAN_KEY = 'el600.plan';
const SUGGEST_TTL_MS = 90000;
// A charge taken back is found again from the same fall at the same moment (the plunge test
// returns the same knee, the trend test an onset a few seconds from it). Only that is
// held back: beans that really go in shortly after must still be recorded.
const REDETECT_MS = 10000;
// A suggestion answered 不是 stays answered for the fall it came from: the detector sees
// that fall for as long as its peak is in view, and may place it some seconds apart.
const REDISMISS_MS = 30000;
// Above the suggested drop's own reading by more than the reading's last digit wobbles.
const RECOVER_C = 0.3;
// The batch summary covers the chart. After this long the chart comes back by itself, so
// the next charge is watched on the curve without a tap (the coach line reopens it).
export const SUMMARY_SHOW_MS = 30000;

// Should the summary card go now? It covers the chart, and the chart is what a roast that
// is live again (charge, or a drop taken back), a detected charge, or simply the next
// batch coming needs. shownMs: when it was shown (null: not shown).
export function summaryShouldHide({ charged, chargeSeen, shownMs, nowMs }) {
  if (charged || chargeSeen) return true;
  return shownMs !== null && nowMs - shownMs >= SUMMARY_SHOW_MS;
}
// A chart shorter than this drops its repeated labels (see buildScene: compact).
const COMPACT_BELOW_PX = 230;

export function loadPlan() {
  try {
    const p = JSON.parse(localStorage.getItem(PLAN_KEY) || '{}');
    return { targetDropC: Number(p.targetDropC) || null, targetChargeC: Number(p.targetChargeC) || null, targetDtr: Number(p.targetDtr) || 20 };
  } catch (_e) {
    return { targetDropC: null, targetChargeC: null, targetDtr: 20 };
  }
}

export function savePlan(p) {
  localStorage.setItem(PLAN_KEY, JSON.stringify(p));
  return loadPlan();
}

export class LiveAssist {
  // deps: { $, getSamples, getRoast, getSession, nowMs, record(type, pressMs, note) }
  constructor(deps) {
    this.d = deps;
    this.detector = new EventDetector();
    this.pending = null;      // current suggestion awaiting a tap
    this.dismissed = [];
    this.detectedLog = [];    // every detection, for the summary note
    this.ref = null;          // reference batch { bt, ror, label, totalSec }
    this.cursorSec = null;
    this.cursorTimer = null;
    this.plan = loadPlan();
    this.lastSummaryBatch = 0;
    this.summaryShownMs = null;
    this.hintState = null;
    this.fcAuto = null;
    this.buzzed = new Set();
    this.undoneCharges = [];
    this._bindCursor();
  }

  resetSession() {
    this.detector.reset();
    this.pending = null;
    this.dismissed = [];
    this.undoneCharges = [];
    this.detectedLog = [];
    this.ref = null;
    this.lastSummaryBatch = 0;
    this.summaryShownMs = null;
    this.hintState = null;
    this.fcAuto = null;
    this.fcTemp = null;
    this.chargeBuzzedC = null;
    this.d.$('summaryCard').classList.add('hidden');
  }

  // Rebuild detector state from stored samples after a page reload.
  replaySamples(samples) {
    this.detector.reset();
    for (const s of samples) this.detector.push(s);
    this.syncRoast();
    this.pending = null;
  }

  onSample(row) {
    const found = this.detector.push(row);
    const roast = this.d.getRoast();
    // A sag that climbs back above the level it left: the beans are still in, and the
    // suggestion is answered like 不是. Only for the sag test: a drop found by the
    // empty-drum-rise test is a reading that climbs.
    if (this.pending && this.pending.type === 'drop' && this.pending.method === 'sag' && row.status === 'ok' && typeof row.tempC === 'number' && row.tempC > this.pending.tempC + RECOVER_C) {
      this.dropSuggestion(this.pending);
    }
    for (const f of found) {
      if (f.type === 'tp') continue;
      // The next beans are going in while the drop still waits for its answer: that is
      // the answer. The charge is found again on the next reading and recorded then.
      if (f.type === 'charge' && roast.live && this.pending && this.pending.type === 'drop') {
        const p = this.pending;
        this.pending = null;
        Promise.resolve(this.d.record('drop', p.tMs, `auto-unconfirmed:${p.method}`)).then((ok) => { if (!ok) this.dropSuggestion(p); });
        this.detector.forget('charge');
        continue;
      }
      this.detectedLog.push({ ...f, batch: roast.batch + (f.type === 'charge' ? 1 : 0) });
      const wanted = (f.type === 'charge' && !roast.live) || (f.type === 'drop' && roast.live);
      if (wanted && f.type === 'charge') {
        // A charge is recorded at once, marked automatic (撤回 takes it back at any time):
        // while it waited for a tap the batch clock stood still and the roast marks were
        // not on screen. One that was taken back is not recorded again from the same fall.
        if (this.undoneCharges.some((ms) => Math.abs(ms - f.tMs) <= REDETECT_MS)) this.detector.forget('charge');
        else Promise.resolve(this.d.record('charge', f.tMs, `auto-unconfirmed:${f.method}`)).then((ok) => { if (!ok) this.dropSuggestion(f); });
      } else if (wanted && this.wasDismissed(f)) {
        // Still the fall that 不是 answered. The detector lets go of it and keeps looking:
        // holding on to it, it would stop watching for the real drop.
        this.detector.forget(f.type);
      } else if (wanted) {
        this.pending = f;
        if (navigator.vibrate) { try { navigator.vibrate([80, 60, 80]); } catch (_e) {} }
      }
    }
    // Nobody answered: a forgotten charge/drop is still recorded, at the detected moment and
    // marked as automatic. Only 不是 throws a suggestion away; 撤回 takes an auto mark back.
    if (this.pending && this.d.nowMs() - this.pending.atMs > SUGGEST_TTL_MS) {
      const p = this.pending;
      this.pending = null;
      // Refused (session ended, out of order): forget it like a dismissed one.
      Promise.resolve(this.d.record(p.type, p.tMs, `auto-unconfirmed:${p.method}`)).then((ok) => { if (!ok) this.dropSuggestion(p); });
    }
  }

  // 撤回 took a mark back. An automatic charge is remembered, so the fall that produced it
  // (still on the curve, and still falling) does not record it again a second later.
  onUndo(ev) {
    if (ev && ev.event === 'charge' && isAutoMark(ev)) this.undoneCharges.push(ev.press_ms);
  }

  // Dismissed or expired: the detector forgets its unconfirmed step, then follows the
  // confirmed roast state again (otherwise it would never suggest the real event).
  // The same fall is found again second after second, and not always at the same second.
  wasDismissed(f) {
    return this.dismissed.some((d) => d.type === f.type && Math.abs(d.tMs - f.tMs) <= REDISMISS_MS);
  }

  dropSuggestion(s) {
    this.dismissed.push({ type: s.type, tMs: s.tMs });
    this.pending = null;
    this.detector.forget(s.type);
    this.syncRoast();
  }

  // Call after every human event (and undo) so detection follows the confirmed state.
  syncRoast() {
    const r = this.d.getRoast();
    this.detector.syncFromRoast({ live: r.live, chargeMs: r.chargeMs, crackMs: r.crackMs, lastDropMs: r.lastDropMs });
    if (this.pending && ((this.pending.type === 'charge' && r.live) || (this.pending.type === 'drop' && !r.live))) this.pending = null;
    // A roast mark tapped after the detected drop moment proves the beans were still in:
    // that drop suggestion was wrong and must not be recorded later, behind the mark.
    // (Knob changes do not count: turning heat down right after a drop is normal.)
    const last = r.lastEvent;
    if (this.pending && this.pending.type === 'drop' && last && ['yellow', 'crack', 'crack2'].includes(last.event) && last.press_ms > this.pending.tMs) {
      this.dropSuggestion(this.pending);
    }
  }

  // Snapshot the batch that just dropped as the reference for the next one.
  snapshotReference(batchNo) {
    const r = this.d.getRoast();
    const samples = this.d.getSamples();
    const start = r.events.filter((e) => e.event === 'charge').map((e) => e.press_ms).pop();
    const end = r.lastDropMs;
    if (start == null || end == null) return;
    const seg = samples.filter((s) => s.tMs >= start - 30000 && s.tMs <= end);
    const ror = olsRorSeries(seg);
    const tp = this.detector.tp;
    const rorFrom = tp && tp.tMs > start ? tp.tMs + 30000 : start + 120000;
    this.ref = {
      label: `參考 #${batchNo}`,
      totalSec: (end - start) / 1000,
      bt: seg.filter((s) => s.tMs >= start && s.status === 'ok').map((s) => ({ sec: (s.tMs - start) / 1000, tempC: s.tempC })),
      ror: ror.filter((p) => p.tMs >= rorFrom && p.ror !== null).map((p) => ({ sec: (p.tMs - start) / 1000, ror: p.ror }))
    };
  }

  batchProfile(chargeMs, crackMs, yellowMs, dropMs, crack2Ms = null) {
    const samples = this.d.getSamples();
    // Same untapped-crack estimate as the archive (sync.js, alog.js), so the summary card,
    // the sheet row and the .alog agree.
    const session = this.d.getSession();
    return computeProfile(samples, { chargeMs, crackMs, crack2Ms, yellowMs, dropMs, endMs: dropMs ?? this.d.nowMs() }, { fcEstC: session ? session.fcEstC : undefined });
  }

  paint() {
    const $ = this.d.$;
    const r = this.d.getRoast();
    const session = this.d.getSession();
    const samples = this.d.getSamples();
    const nowMs = this.d.nowMs();
    const charged = r.live && r.chargeMs !== null;
    document.body.classList.toggle('roasting', charged);
    const chargeSeen = !!(this.pending && this.pending.type === 'charge');
    if (summaryShouldHide({ charged, chargeSeen, shownMs: this.summaryShownMs, nowMs })) {
      this.d.$('summaryCard').classList.add('hidden');
      this.summaryShownMs = null;
    }

    // Slice to the visible span before computing RoR: O(window), not O(session).
    const winFrom = charged ? r.chargeMs - 60000 : nowMs - 240000;
    const vis = samples.filter((s) => s.tMs >= winFrom);
    const ror = olsRorSeries(vis);
    const rorNow = ror.length ? ror[ror.length - 1].ror : null;
    const tp = charged && this.detector.tp && this.detector.tp.tMs > r.chargeMs ? this.detector.tp : null;
    let dryEndAuto = null;
    if (charged && tp && r.yellowMs === null) {
      dryEndAuto = crossingAfter(vis, tp.tMs, DRY_END_C);
    }
    // Untapped marks are estimated, so a forgotten tap never switches anything off.
    const calib = this.d.getCalib ? this.d.getCalib() : null;
    this.fcAuto = charged && tp && r.crackMs === null && calib ? autoCrack(vis, { tpMs: tp.tMs, fcC: calib.fcC }) : null;
    const fcMs = charged ? (r.crackMs ?? (this.fcAuto ? this.fcAuto.tMs : null)) : null;
    // Temperature at first crack, for the rise since it under the big temperature. Kept per
    // crack time; a tap inside a reading gap has none until the gap closes, so null is retried.
    if (fcMs === null) this.fcTemp = null;
    else if (!this.fcTemp || this.fcTemp.tMs !== fcMs || this.fcTemp.tempC === null) {
      this.fcTemp = { tMs: fcMs, tempC: r.crackMs !== null ? eventTempC(vis, fcMs) : this.fcAuto.tempC };
    }

    // Chart (device-pixel sharp, sized to its box).
    const canvas = $('curveCanvas');
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth || 360;
    const ch = canvas.clientHeight || 280;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    const model = buildChartModel({
      samples: vis,
      ror,
      nowMs,
      chargeMs: charged ? r.chargeMs : null,
      dryEndMs: charged ? r.yellowMs : null,
      fcMs: charged ? r.crackMs : null,
      fcAuto: this.fcAuto,
      scMs: charged ? r.crack2Ms : null,
      dropMs: null,
      tp,
      dryEndAuto,
      pending: this.pending ? [this.pending] : [],
      ref: charged ? this.ref : null,
      targetDropC: this.plan.targetDropC,
      ...this._chargeTarget(charged),
      rorNow,
      knobs: knobMarks(r.events),
      cursorSec: this.cursorSec
    });
    this.scene = buildScene(model, { w: cw, h: ch, fontPx: cw < 420 ? 11 : 12, compact: ch < COMPACT_BELOW_PX });
    paintCanvas(canvas.getContext('2d'), this.scene, dpr);
    // Live head: a CSS ring over the newest point breathes while readings arrive and goes
    // still when the latest reading is older than 2.5 s (stale data must look different).
    const pulse = $('headPulse');
    const head = this.scene.head;
    const fresh = head && nowMs - head.tMs <= 2500 && samples.length && samples[samples.length - 1].status === 'ok';
    if (head) {
      pulse.style.transform = `translate(${head.x.toFixed(1)}px, ${head.y.toFixed(1)}px)`;
      pulse.classList.remove('hidden');
      pulse.classList.toggle('stale', !fresh);
    } else {
      pulse.classList.add('hidden');
    }
    this._paintHint({ charged, r, samples, ror, tp, nowMs, fcMs, calib });

    // Flow stepper + phase bar.
    const nowSec = charged ? (nowMs - r.chargeMs) / 1000 : null;
    const next = renderStepper($('flowSteps'), {
      sessionOpen: !!session,
      live: r.live,
      charged,
      tpSec: tp ? (tp.tMs - r.chargeMs) / 1000 : null,
      dryEndSec: charged && r.yellowMs !== null ? (r.yellowMs - r.chargeMs) / 1000 : null,
      dryEndAuto: dryEndAuto ? (dryEndAuto.tMs - r.chargeMs) / 1000 : null,
      fcSec: charged && r.crackMs !== null ? (r.crackMs - r.chargeMs) / 1000 : null,
      fcAuto: this.fcAuto ? (this.fcAuto.tMs - r.chargeMs) / 1000 : null,
      dropped: false,
      nowSec
    });
    for (const [id, key] of [['btnCharge', 'charge'], ['btnYellow', 'yellow'], ['btnCrack', 'crack'], ['btnDrop', 'drop']]) {
      $(id).classList.toggle('next', next === key || (next === 'tp' && key === 'yellow'));
    }
    const deMs = r.yellowMs ?? (dryEndAuto ? dryEndAuto.tMs : null);
    renderPhaseBar($('phaseBar'), charged ? {
      totalSec: nowSec,
      deSec: deMs !== null && charged ? (deMs - r.chargeMs) / 1000 : null,
      fcSec: fcMs !== null ? (fcMs - r.chargeMs) / 1000 : null,
      targetDtr: this.plan.targetDtr,
      dropped: false,
      tempC: samples.length && samples[samples.length - 1].status === 'ok' ? samples[samples.length - 1].tempC : undefined
    } : null);

    // Suggestion bar.
    const p = this.pending;
    renderSuggestion($('suggestBar'), p ? { ...p, agoSec: (nowMs - p.tMs) / 1000 } : null, {
      onConfirm: (s) => {
        this.pending = null;
        this.d.record(s.type, s.tMs, `auto-detect:${s.method}`);
      },
      onDismiss: (s) => {
        this.dropSuggestion(s);
        this.paint();
      }
    });
    return { rorNow, tp };
  }

  // Before a charge: the planned charge temperature, else the selected bean's last charge on
  // this phone (same bean, same charge temperature is the first rule of batch consistency).
  _chargeTarget(charged) {
    if (charged) return { targetChargeC: null };
    if (this.plan.targetChargeC) return { targetChargeC: this.plan.targetChargeC };
    const calib = this.d.getCalib ? this.d.getCalib() : null;
    const bean = this.d.getSelectedBean ? this.d.getSelectedBean() : '';
    const c = calib && bean ? calib.lastChargeByBean[bean] : null;
    return c ? { targetChargeC: c, targetChargeLabel: '上鍋入豆' } : { targetChargeC: null };
  }

  // Live hint in the lower right of the BT panel. Targets: the planned drop temperature, else
  // the same bean's last drop on this phone; event temperatures from this probe's taps.
  _paintHint({ charged, r, samples, ror, tp, nowMs, fcMs, calib }) {
    const chip = this.d.$('hintChip');
    const last = samples.length ? samples[samples.length - 1] : null;
    let next = null;
    if (charged && last && last.status === 'ok') {
      if (calib) {
        const live = extractBatches(r.events).slice(-1)[0];
        const bean = live ? live.beanName : '';
        const lastDropC = (bean && calib.lastDropByBean[bean]) || null;
        const targetDropC = this.plan.targetDropC || lastDropC;
        next = hint({
          nowMs: last.tMs, btC: last.tempC, ror, tp, chargeMs: r.chargeMs, yellowMs: r.yellowMs, crackMs: fcMs,
          fcC: calib.fcC, dryC: calib.dryC, targetDropC, dropFromLast: !this.plan.targetDropC && !!lastDropC, heatCutSince: (ms) => heatCutAfter(r.events, ms)
        });
      }
    }
    // Between batches (not under the summary card, which covers the chart): the charge
    // temperature. Not while a detected charge waits for its tap, nor while the reading
    // plunges (beans already in): both fall through the target without meaning it.
    const prevOk = samples.length > 1 && samples[samples.length - 2].status === 'ok' ? samples[samples.length - 2] : null;
    const plunge = !!last && last.status === 'ok' && fallingFast(prevOk, last);
    const waiting = !charged && !this.pending && !plunge && !!this.d.getSession() && this.d.$('summaryCard').classList.contains('hidden');
    const chargeRef = waiting ? this._chargeTarget(false) : { targetChargeC: null };
    const targetC = chargeRef.targetChargeC;
    const fresh = waiting && !!last && last.status === 'ok';
    if (fresh) next = chargeHint({ btC: last.tempC, targetC, fromLast: !!chargeRef.targetChargeLabel });
    // The target is part of the stage: another bean's target must not sit under the old text.
    this.hintState = charged ? holdHint(this.hintState, next, nowMs, `${r.yellowMs}|${fcMs}`)
      : waiting ? holdHint(this.hintState, next, nowMs, `wait|${targetC}`) : null;
    // Each kind of hint buzzes once per batch: the roaster watches the beans, not the screen,
    // and a hint that comes back must not buzz again.
    if (!charged) {
      this.buzzed = new Set();
      const b = chargeBuzz(this.chargeBuzzedC ?? null, { fresh, next, targetC });
      this.chargeBuzzedC = b.buzzedC;
      if (b.buzz && navigator.vibrate) { try { navigator.vibrate(60); } catch (_e) { /* no vibrator */ } }
    } else this.chargeBuzzedC = null;
    if (charged && this.hintState && !this.buzzed.has(this.hintState.key)) {
      this.buzzed.add(this.hintState.key);
      if (navigator.vibrate) { try { navigator.vibrate(60); } catch (_e) { /* no vibrator */ } }
    }
    const bt = this.scene && this.scene.panels && this.scene.panels.bt;
    if (!this.hintState || !bt) { chip.classList.add('hidden'); return; }
    chip.textContent = this.hintState.text;
    // The canvas sits 4 px inside the chart box (styles.css #curveCanvas).
    chip.style.left = `${this.scene.panels.right - 2}px`;
    chip.style.top = `${bt.top + bt.h - 2}px`;
    chip.classList.remove('hidden');
  }

  // Post-drop summary card for the batch that just finished.
  showSummary(batch) {
    if (!batch || !batch.charge || !batch.drop) return null;
    const c = batch.charge.press_ms;
    const d = batch.drop.press_ms;
    const p = this.batchProfile(c, batch.crack ? batch.crack.press_ms : null, batch.yellow ? batch.yellow.press_ms : null, d, batch.crack2 ? batch.crack2.press_ms : null);
    const curve = this.d.getSamples().filter((s) => s.status === 'ok' && s.tMs >= c && s.tMs <= d).map((s) => ({ sec: (s.tMs - c) / 1000, tempC: s.tempC }));
    const refDelta = this.ref && this.ref.label !== `參考 #${batch.batch}` ? compareToReference(curve, this.ref.bt) : null;
    const notes = [];
    for (const k of ['charge', 'drop']) {
      const det = this.detectedLog.filter((x) => x.type === k && Math.abs(x.tMs - (k === 'charge' ? c : d)) <= 60000).pop();
      if (det) {
        const diff = ((k === 'charge' ? c : d) - det.tMs) / 1000;
        notes.push(`${k === 'charge' ? '入豆' : '下豆'} ${Math.abs(diff) < 1 ? '一致' : `${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(0)}s`}`);
      }
    }
    const session = this.d.getSession();
    const amb = session && session.ambient ? session.ambient[batch.batch] : null;
    // The bean can be set (forgotten before the charge) or changed (a wrong or stale pick)
    // from the summary, with the bean chosen in the bean list.
    const named = batchHasBean(batch);
    renderSummary(this.d.$('summaryCard'), p, {
      title: `第 ${batch.batch} 鍋 · ${named ? batch.beanName || batch.beanId : '未指定豆款'}`, refDelta, detectedNote: notes.join('、'), ambient: amb,
      onNameBean: this.d.nameBatch ? () => this.d.nameBatch(batch.batch) : null,
      nameBeanLabel: named ? '改豆款' : '補記豆款'
    });
    this.lastSummaryBatch = batch.batch;
    this.summaryShownMs = this.d.nowMs();
    return p;
  }

  _bindCursor() {
    const canvas = this.d.$('curveCanvas');
    const move = (e) => {
      if (!this.scene) return;
      const rect = canvas.getBoundingClientRect();
      this.cursorSec = this.scene.secAtX(e.clientX - rect.left);
      clearTimeout(this.cursorTimer);
      this.paint();
    };
    canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture(e.pointerId); move(e); });
    canvas.addEventListener('pointermove', (e) => { if (e.buttons || e.pointerType === 'mouse') move(e); });
    const clear = () => {
      clearTimeout(this.cursorTimer);
      this.cursorTimer = setTimeout(() => { this.cursorSec = null; this.paint(); }, 2500);
    };
    canvas.addEventListener('pointerup', clear);
    canvas.addEventListener('pointerleave', clear);
  }
}
