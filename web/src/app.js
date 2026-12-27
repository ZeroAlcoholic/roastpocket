// EL600 PWA main controller (Chrome 101+ compatible, ES2020 vanilla JS).
// - 1 Hz monotonic slot scheduler (performance.now())
// - 1 Hz canvas redraw only (no 60fps battery drain on Xperia X IPS LCD)
// - Long-press 900 ms records press-down timestamp (press_ms), slide-out cancels
// - IndexedDB durability: 'strict' + automatic offline outbox upload to Google Apps Script

import { El600UsbClient, readWithRetry } from './usb.js';
import { beanTagModel, renderBeanTag, syncLiveSelect } from './beantag.js';
import { ChargeRemind, chargeRemindText } from './chargeremind.js';
import {
  HOLD_MS,
  UNDO_WINDOW_MS,
  RoastStateMachine,
  computeOlsRor,
  computeDevelopment,
  extractBatches,
  isKnobType,
  isAutoMark,
  nextCrackType
} from './roast.js';
import { LiveAssist, loadPlan, savePlan } from './assist.js';
import { PlausibilityGuard } from './plausibility.js';
import { AmbientCache, loadLocation, ambientLocation, saveLocation, parseLocation, formatAmbient, fetchAmbientAt } from './weather.js';
import { fillAmbient } from './ambientfill.js';
import { watchUpdate } from './update.js';
import { SessionLock } from './sessionlock.js';
import { KnobBar, currentKnobs } from './knobs.js';
import { linkAlert, linkHealthy, shouldReopen, LINK_BUZZ, LINK_TEXTS } from './linkalert.js';
import { RoasterPlant, FaultyEl600, pollVirtual, FAULT_PROFILES, PLANT_FC_C } from './plant.js';
import { LocalStore } from './storage.js';
import { fmtClock, saveState, heroSubline, timerState, coachText, clockText } from './hud.js';
import { parseSetup, encodeSetup, validateConfig, makeSecret } from './setup.js';
import { resumePoint, sleptMs, MAX_FILL_SEC } from './recovery.js';
import { OutboxRunner } from './outbox.js';
import { archiveSession, hasEnded } from './archive.js';
import { autoCloseReason, closeOnOpenReason, lastActivityUtc, AUTO_CLOSE_TEXT } from './autoclose.js';
import { personalCalib, liveCalibRows as buildLiveCalibRows } from './calib.js';
import {
  loadSyncConfig,
  saveSyncConfig,
  loadCachedCatalog,
  saveCachedCatalog,
  bridgeVersionLine,
  beanSheetLines,
  postToBridge,
  formatSamplesCsv
} from './sync.js';

const $ = (id) => document.getElementById(id);

const store = new LocalStore();
const roast = new RoastStateMachine();
let usb = null;
let wakeLock = null;
let noDeviceSec = 0;
let lastOkAtMono = null;
let batteryObj = null;

// Active session runtime state
let session = null; // { sessionId, startedUtc, originMono, simulated, device }
let samples = [];
let nextSlot = 0;
let pollTimer = null;
let savedSlot = -1;
let lastOkSample = null;
let consecutiveFailSec = 0;
let simMode = false;
let drill = null; // { plant, el600 } virtual roaster + faulty EL600 for drill mode
let assist = null;
let knobBar = null;
let chargeRemind = null;
// Personal calibration (calib.js): sheet rows of the sessions on the phone, plus the
// batches finished in this session. The session rows are rebuilt from the events (see
// refreshLiveCalib), so a drop taken back stops counting and a resumed session keeps its
// finished batches. Cache: batch -> { dropMs, row }.
let calibSessions = [];
let liveCalibRows = new Map();
const guard = new PlausibilityGuard();
const ambient = new AmbientCache();
const sessionLock = new SessionLock();
const LOCKED_TEXT = '另一個分頁正在記錄，請回到那一頁';
let lastTick = null; // { wall, mono } of the last sampling tick
let hiddenSinceTick = false;
let frozenShown = false;
const FROZEN_TEXT = '讀值 45 秒未變，檢查探針';

function vibrate(pattern) {
  if (navigator.vibrate) {
    try { navigator.vibrate(pattern); } catch (_e) {}
  }
}

let statusTimer = null;
function setStatus(msg) {
  const el = $('statusLog');
  el.textContent = msg;
  // Landscape shows the status as a short-lived notice over the chart (see styles.css).
  el.classList.add('fresh');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => el.classList.remove('fresh'), 4000);
}

function setAlert(msg) {
  const el = $('alertBanner');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function currentCalib() {
  const live = session ? [{ sessionId: session.sessionId, rows: [...liveCalibRows.values()].map((x) => x.row) }] : [];
  const c = personalCalib([...live, ...calibSessions]);
  // A drill reads the virtual roaster, whose first crack sits at its own temperature; the
  // machine's default would announce the crack early there.
  return simMode && c.fcSource === 'default' ? { ...c, fcC: PLANT_FC_C } : c;
}

function refreshLiveCalib() {
  liveCalibRows = buildLiveCalibRows(extractBatches(roast.events), liveCalibRows, (b) =>
    assist.batchProfile(b.charge.press_ms, b.crack ? b.crack.press_ms : null, b.yellow ? b.yellow.press_ms : null, b.drop.press_ms, b.crack2 ? b.crack2.press_ms : null));
}

function makeSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = Math.floor(100 + Math.random() * 900);
  return `${simMode ? 'SIM_' : ''}${stamp}_${rand}`;
}

function readBattery() {
  if (!batteryObj) return { pct: null, powered: false };
  return {
    pct: Math.round(batteryObj.level * 100),
    powered: !!batteryObj.charging
  };
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    if (!wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch (err) {
    setStatus(`螢幕常亮未啟用：${err.message}`);
  }
}

// Full screen hides the status bar, the address bar and the navigation keys: on the phone
// that is a quarter more height for the curve. Asked for when 開場 is tapped (a tap is
// required), and by the corner button at any time. Refused or unsupported: the layout fits
// without it.
function enterFullscreen() {
  const el = document.documentElement;
  if (document.fullscreenElement || !el.requestFullscreen) return;
  el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

let catalogBeans = [];

// The bean and weight chosen last stay chosen across page loads: a reload must not turn the
// next batch into 臨時豆 behind the roaster's back.
const BEAN_PICK_KEY = 'el600.beanPick';
// Only a pick made today: yesterday's bean chosen silently would put the wrong bean in the
// record (and the bean list would not ask).
function loadBeanPick() {
  try {
    const v = JSON.parse(localStorage.getItem(BEAN_PICK_KEY) || 'null');
    return v && typeof v.id === 'string' && v.day === new Date().toDateString() ? v : null;
  } catch (_e) {
    return null;
  }
}
function saveBeanPick() {
  const sel = $('beanSelect');
  const opt = sel.options[sel.selectedIndex];
  localStorage.setItem(BEAN_PICK_KEY, JSON.stringify({
    id: sel.value || '', name: (opt && opt.dataset.name) || '', text: opt ? opt.textContent : '', g: $('inGram').value, day: new Date().toDateString()
  }));
}

function populateCatalog(beans) {
  catalogBeans = beans || [];
  const sel = $('beanSelect');
  const saved = sel.value ? null : loadBeanPick();
  const prev = sel.value || (saved ? saved.id : '');
  const prevOpt = sel.value ? sel.options[sel.selectedIndex] : null;
  const kept = prevOpt ? { name: prevOpt.dataset.name || '', text: prevOpt.textContent } : (saved && saved.id ? { name: saved.name, text: saved.text } : null);
  sel.innerHTML = '';
  const adhoc = document.createElement('option');
  adhoc.value = '';
  adhoc.textContent = '臨時豆（未指定）';
  sel.appendChild(adhoc);
  for (const b of (beans || [])) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.dataset.name = b.name;
    const rem = b.remain !== '' && b.remain !== undefined ? ` (${b.remain})` : '';
    // label = the short form for this narrow list; the records keep the full name.
    opt.textContent = `${b.label || b.name}${rem}`;
    sel.appendChild(opt);
  }
  // The bean already chosen stays chosen when a refreshed list no longer has it (renamed in
  // the sheet, or pushed out of the newest ones): a choice that silently turned into
  // 臨時豆 would put the wrong bean in the record.
  if (prev && kept && ![...sel.options].some((o) => o.value === prev)) {
    const opt = document.createElement('option');
    opt.value = prev;
    opt.dataset.name = kept.name;
    opt.textContent = kept.text;
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function selectedBean() {
  const sel = $('beanSelect');
  const opt = sel.options[sel.selectedIndex];
  const gramRaw = Number($('inGram').value);
  return {
    beanId: sel.value || '',
    beanName: (opt && opt.dataset && opt.dataset.name) ? opt.dataset.name : (sel.value ? opt.textContent : '臨時豆'),
    inG: Number.isFinite(gramRaw) && gramRaw > 0 ? gramRaw : null
  };
}

// --- USB & Simulation ---

// The link's state and the way to (re)connect are one control: a state label beside a
// button that repeats it cost the top bar the room for the clock and the outdoor air.
function updateUsbPill() {
  const btn = $('btnConnect');
  const set = (text, level) => { btn.textContent = text; btn.className = `btn-sm link ${level}`; };
  btn.disabled = simMode;
  if (simMode) set('模擬訊號', 'warn');
  else if (usb && usb.connected) set('已連線', 'ok');
  else if (consecutiveFailSec > 0) set('重新連線', 'err');
  else set('連 EL600', 'off');
}

// Top bar, outside any session too: the wall clock, and the outdoor air read when the page
// opens and kept fresh. A charge takes its reading from the same cache (captureAmbient), so
// the moment the beans go in does not depend on the network.
let ambientTriedAt = 0;
const AMBIENT_RETRY_MS = 60000;
function paintTopInfo() {
  $('clockText').textContent = clockText(new Date());
  if (Date.now() - ambientTriedAt < AMBIENT_RETRY_MS) return;
  ambientTriedAt = Date.now();
  ambient.get(ambientLocation()).then((reading) => {
    // No answer: the last reading stays, dimmed (outdoor air does not change by the minute).
    if (reading || !$('ambText').textContent) $('ambText').textContent = formatAmbient(reading);
    $('ambText').classList.toggle('stale', !reading);
  });
}

// Takes the link banner down if it is still the one showing (another message written over
// it stays). A frozen-reading warning it covered comes back: its condition still holds.
function clearLinkAlert() {
  const shown = $('alertBanner').textContent;
  if (LINK_TEXTS.includes(shown)) setAlert(frozenShown ? FROZEN_TEXT : '');
}

async function handleConnectClick() {
  if (simMode) return;
  // Reading fine: a tap here must not close the link (see linkalert.js linkHealthy).
  if (session && linkHealthy({ connected: usb && usb.connected, sinceOkMs: lastOkAtMono === null ? null : performance.now() - lastOkAtMono })) {
    setStatus('EL600 已連線');
    return;
  }
  try {
    setAlert('');
    setStatus('正在請求 CH340 USB 授權…');
    const info = await usb.connectInteractive();
    // An automatic reconnect was already opening the adapter: it reports for itself.
    if (!info) return;
    consecutiveFailSec = 0;
    updateUsbPill();
    setStatus(`已連線 CH340（版本 ${info.chipVersion.join(',')}，LCR ${info.lcrAfter.join(',')}）`);
  } catch (err) {
    setAlert(`USB 連線失敗：${err.message}`);
    updateUsbPill();
  }
}

// Drill mode: a virtual roaster that follows the knob settings you record, read through a
// virtual EL600 that can inject sensor, wire and link faults. Replies go through the real
// Modbus parser, so the drill exercises the same path as the machine.
function newDrill() {
  const profile = $('drillFault') ? $('drillFault').value : 'clean';
  const plant = new RoasterPlant({ batchG: selectedBean().inG || 400 });
  // A drill recovered after a reload resumes from the last stored reading, so the virtual
  // roaster does not restart cold (that would draw a false step in the curve).
  const last = [...samples].reverse().find((s) => s.status === 'ok' && typeof s.tempC === 'number');
  if (last) plant.resume(last.tempC, roast.live);
  return { plant, el600: new FaultyEl600(profile, Date.now() % 100000) };
}

function simRead() {
  if (!drill) drill = newDrill();
  const k = currentKnobs(roast.events);
  drill.plant.setKnobs({ heat: k.heat, air: k.air });
  const r = pollVirtual(drill.plant, drill.el600);
  return { status: r.status, raw257: r.raw257, tempC: r.tempC, rttMs: r.rttMs, reason: r.reason || '' };
}

// An adapter already allowed once reconnects by itself: at start (page reload mid-roast),
// whenever it is plugged in again, and while a session reads 'no device'. No chooser, no tap.
const RECONNECT_EVERY_SLOTS = 3;
const HOLD_LAST_MS = 5000;
async function autoReconnect() {
  if (simMode || !usb) return;
  try {
    if (await usb.tryAutoReconnect()) {
      consecutiveFailSec = 0;
      updateUsbPill();
      setStatus('EL600 已自動重新連線');
    }
  } catch (err) {
    setStatus(`自動重連失敗：${err.message}`);
  }
}

// --- 1 Hz Monotonic Sampling Loop ---

async function startSession() {
  if (session) return;
  if (!(await sessionLock.acquire(500))) { setAlert(LOCKED_TEXT); return; }
  // Tapped twice, or a stored session resumed while waiting.
  if (session) return;
  setAlert('');
  const originMono = performance.now();
  const startedUtc = Date.now();
  session = {
    sessionId: makeSessionId(),
    startedUtc,
    originMono,
    simulated: simMode,
    device: {
      ua: navigator.userAgent,
      usb: usb && usb.initInfo ? usb.initInfo : null
    },
    state: 'active'
  };
  liveCalibRows = new Map();
  // The untapped-crack estimate of this session's archive (kept in the stored meta, so a
  // resumed or reopened session archives with the same value).
  session.fcEstC = currentCalib().fcC;
  samples = [];
  roast.reset();
  nextSlot = 0;
  savedSlot = -1;
  lastOkSample = null;
  lastOkAtMono = null;
  noDeviceSec = 0;
  consecutiveFailSec = 0;
  drill = simMode ? newDrill() : null;
  guard.reset();
  assist.resetSession();

  try {
    await store.saveSessionMeta(session);
  } catch (err) {
    setAlert(`本機儲存初始化失敗：${err.message}`);
  }
  await acquireWakeLock();
  enterFullscreen();
  $('startBar').classList.add('hidden');
  $('controls').classList.remove('hidden');
  setStatus('場次開始');
  refreshCatalogSilent();
  scheduleNextTick();
  paintUi();
}

function scheduleNextTick() {
  if (!session) { lastTick = null; return; }
  const targetMono = session.originMono + nextSlot * 1000;
  const delay = Math.max(10, targetMono - performance.now());
  pollTimer = setTimeout(runSlot, delay);
}

async function runSlot() {
  if (!session) return;
  const activeSession = session;
  try {
    const tick = { wall: Date.now(), mono: performance.now() };
    const slept = lastTick ? sleptMs({ wallMs: tick.wall - lastTick.wall, monoMs: tick.mono - lastTick.mono, wasHidden: hiddenSinceTick }) : 0;
    lastTick = tick;
    hiddenSinceTick = document.hidden;
    if (slept) {
      activeSession.originMono -= slept;
      setStatus(`手機休眠 ${fmtClock(slept / 1000)}，已補回時間`);
      // As after a reload: too long for a roast, so no row per second.
      if (slept > MAX_FILL_SEC * 1000) nextSlot = Math.floor((tick.mono - activeSession.originMono) / 1000);
    }
    const nowMono = performance.now();
    const curSlot = Math.floor((nowMono - activeSession.originMono) / 1000);
    if (curSlot > nextSlot) {
      // Mark skipped slots honestly as missed; never burst-poll.
      const missedRows = [];
      for (let m = nextSlot; m < curSlot; m++) {
        const missedRow = {
          sessionId: activeSession.sessionId,
          slot: m,
          tMs: m * 1000,
          wallUtc: new Date().toISOString(),
          status: 'missed',
          raw257: null,
          tempC: null,
          rttMs: null,
          batteryPct: readBattery().pct,
          powered: readBattery().powered
        };
        samples.push(missedRow);
        assist.onSample(missedRow);
        missedRows.push(missedRow);
      }
      // One transaction for the whole gap (a reload can leave hundreds of rows).
      store.putSamples(missedRows).catch((err) => setAlert(`讀值本機保存失敗：${err.message}`));
      nextSlot = curSlot;
    }

    const slot = nextSlot++;
    const res0 = simMode ? simRead() : await readWithRetry((ms) => usb.queryOnce(ms));
    // A lost adapter that Chrome still allows (a transfer error without an unplug) fires no
    // 'connect' event: ask for it again every few seconds instead of waiting for a tap.
    if (res0.status === 'no_device' && slot % RECONNECT_EVERY_SLOTS === 0) autoReconnect();
    // Plausibility guard: CRC-valid but physically impossible readings become non-ok.
    const g = guard.check({ status: res0.status, tempC: res0.tempC, tMs: nowMono - activeSession.originMono });
    // The raw register value is kept (raw257) so the guard can be audited; tempC stays null.
    const res = g.status === res0.status ? res0 : { ...res0, status: g.status, tempC: null, reason: g.note };
    if (guard.frozen !== frozenShown) {
      frozenShown = guard.frozen;
      setAlert(frozenShown ? FROZEN_TEXT : '');
    }
    if (!session || session.sessionId !== activeSession.sessionId) return;

    const doneMono = performance.now();
    const tMs = Math.max(0, doneMono - activeSession.originMono);
    const bat = readBattery();
    const row = {
      sessionId: activeSession.sessionId,
      slot,
      tMs,
      wallUtc: new Date().toISOString(),
      status: res.status,
      raw257: res.status === 'ok' || res.status === 'spike' || res.status === 'range' ? res.raw257 : null,
      tempC: res.status === 'ok' ? res.tempC : null,
      rttMs: res.rttMs,
      tries: res.tries || 1,
      batteryPct: bat.pct,
      powered: bat.powered
    };
    samples.push(row);
    assist.onSample(row);

    if (row.status === 'ok') {
      lastOkSample = row;
      consecutiveFailSec = 0;
    } else {
      consecutiveFailSec += 1;
    }
    if (row.status === 'ok') lastOkAtMono = performance.now();
    const link = linkAlert(noDeviceSec, { status: row.status, live: roast.live, canTap: !simMode, failSec: consecutiveFailSec });
    noDeviceSec = link.noDevSec;
    // Also when silent turns into gone (or back): the two need different actions.
    const shownAlert = $('alertBanner').textContent;
    if (link.entered || (link.banner && link.banner !== shownAlert && LINK_TEXTS.includes(shownAlert))) setAlert(link.banner);
    if (!simMode && shouldReopen({ status: row.status, failSec: consecutiveFailSec })) {
      usb.reopen().then(updateUsbPill, (err) => { updateUsbPill(); setStatus(`自動重連失敗：${err.message}`); });
    }
    if (link.buzz) vibrate(LINK_BUZZ);
    if (link.left) clearLinkAlert();

    try {
      await store.putSample(row);
      savedSlot = slot;
    } catch (err) {
      setAlert(`第 ${slot} 秒寫入失敗：${err.message}`);
    }

    // A forgotten 結束 (or a missed drop) still closes the session and uploads it. Not while a
    // knob change is still grouping: someone is at the roaster, and closing would lose it.
    const why = knobBar && knobBar.hasPending() ? null
      : autoCloseReason({ events: roast.events, samples, nowUtc: Date.now(), startedUtc: activeSession.startedUtc });
    if (why) {
      await finalizeSession(why);
      return;
    }

    paintUi();
    drawCurve();
  } catch (err) {
    setAlert(`採集例外：${err.message}`);
  } finally {
    if (session && session.sessionId === activeSession.sessionId) {
      scheduleNextTick();
    }
  }
}

// --- Human Events & Long-Press Protection ---

async function recordHumanEvent(type, { pressMono, confirmMono, value = null, note = '' }) {
  if (!session) return false;
  // A knob change still grouping is recorded first, so the event order matches the touches.
  if (!isKnobType(type) && type !== 'undo' && knobBar) knobBar.flush(confirmMono);
  const pressMs = Math.max(0, pressMono - session.originMono);
  const confirmMs = Math.max(pressMs, confirmMono - session.originMono);
  const bean = selectedBean();
  const undone = type === 'undo' ? roast.lastEvent : null;

  const ev = roast.record(type, {
    pressMs,
    confirmMs,
    utcMs: Date.now(),
    beanId: type === 'charge' || type === 'bean' ? bean.beanId : '',
    beanName: type === 'charge' || type === 'bean' ? bean.beanName : '',
    // A bean set after the charge keeps the batch's weight: the weight box may already
    // hold the next batch's.
    inG: type === 'charge' ? bean.inG : null,
    value,
    note
  });
  if (!ev) {
    vibrate([60, 40, 60]);
    setStatus('未記錄');
    return false;
  }

  try {
    await store.putEvent(session.sessionId, ev);
  } catch (err) {
    // The mark is already in the running session, and the archive is built from that: go on.
    // Stopping here left a session that 結束 had ended but that nothing could close.
    setAlert(`事件未存入本機：${err.message}（本頁仍有，收場前勿重新整理）`);
    vibrate([120, 60, 120]);
  }

  if (type === 'charge' || type === 'drop' || type === 'end') {
    vibrate([45, 45, 70]);
  } else {
    vibrate(30);
  }

  const labelMap = {
    charge: `第 ${ev.batch} 鍋已入豆（${bean.beanName}）`,
    // The time the tap put in place of the estimate, counted from the charge.
    yellow: `轉黃 ${fmtClock((ev.press_ms - roast.chargeMs) / 1000)}`,
    crack: `一爆 ${fmtClock((ev.press_ms - roast.chargeMs) / 1000)}`,
    crack2: '已記二爆',
    drop: `第 ${ev.batch} 鍋已下豆`,
    heat: `火力 → ${value}`,
    air: `風門 → ${value}`,
    undo: '已撤回最近一次標記',
    bean: `第 ${ev.batch} 鍋豆款 → ${bean.beanName}`,
    end: '場次已結束，正在封存…'
  };
  setStatus(labelMap[type] || '已記錄');

  if (undone) assist.onUndo(undone);
  assist.syncRoast();
  // Calibration first: the summary card below uses the session's untapped-crack estimate.
  if (type === 'drop' || type === 'undo' || type === 'bean') {
    refreshLiveCalib();
    const fc = currentCalib().fcC;
    if (session.fcEstC !== fc) {
      session.fcEstC = fc;
      store.saveSessionMeta(session).catch((err) => setAlert(`場次資料未存：${err.message}`));
    }
  }
  if (type === 'drop') {
    const done = extractBatches(roast.events).find((b) => b.batch === ev.batch);
    assist.showSummary(done);
    assist.snapshotReference(ev.batch);
  }
  // The open summary follows a bean set or taken back.
  if ((type === 'bean' || type === 'undo') && !roast.live && !$('summaryCard').classList.contains('hidden')) {
    const done = extractBatches(roast.events).filter((b) => b.drop).pop();
    if (done) assist.showSummary(done);
  }
  if (type === 'charge') {
    chargeRemind.show(chargeRemindText(currentKnobs(roast.events)));
    $('summaryCard').classList.add('hidden');
    captureAmbient(ev.batch).catch((err) => setAlert(`室外溫濕度未存：${err.message}`));
  }
  paintUi();
  drawCurve();

  if (type === 'end') {
    await finalizeSession();
  }
  return true;
}

// Outdoor conditions for this batch, stored in the session record (survives reload and is
// uploaded with the session). A batch missed here is filled in before the upload.
async function captureAmbient(batch) {
  const s = session;
  const reading = await ambient.get(ambientLocation());
  if (!session || session.sessionId !== s.sessionId) return;
  if (!reading) { setStatus(`室外溫濕度：${ambient.lastError}，上傳時補抓`); return; }
  session.ambient = { ...(session.ambient || {}), [batch]: reading };
  await store.saveSessionMeta(session);
  paintUi();
}

function bindLongPress(button, type) {
  const originalText = button.textContent;
  let downMono = -1;
  let readyTimer = null;

  const cancel = () => {
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
    downMono = -1;
    button.classList.remove('holding');
    button.textContent = originalText;
  };

  button.addEventListener('pointerdown', (e) => {
    if (button.disabled) return;
    e.preventDefault();
    button.setPointerCapture(e.pointerId);
    downMono = performance.now();
    button.classList.add('holding');
    button.textContent = '按住…';
    readyTimer = setTimeout(() => {
      if (downMono >= 0) {
        button.textContent = '放開';
        vibrate(25);
      }
    }, HOLD_MS);
  });

  button.addEventListener('pointermove', (e) => {
    if (downMono < 0) return;
    const rect = button.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
      cancel();
      setStatus('已取消');
    }
  });

  button.addEventListener('pointerup', (e) => {
    if (downMono < 0) return;
    const pressMono = downMono;
    const confirmMono = performance.now();
    cancel();
    if (confirmMono - pressMono < HOLD_MS) {
      setStatus('按住 0.9 秒');
      vibrate(40);
      return;
    }
    recordHumanEvent(type, { pressMono, confirmMono });
  });

  button.addEventListener('pointercancel', cancel);
}

// A session that was open when the page went away continues on its real timeline.
function resumeSession(prev, prevSamples, prevEvents) {
  const lastRow = prevSamples.length ? prevSamples[prevSamples.length - 1] : null;
  const at = resumePoint({
    startedUtc: prev.startedUtc,
    lastSlot: lastRow ? lastRow.slot : -1,
    lastTMs: lastRow ? lastRow.tMs : 0,
    nowUtc: Date.now()
  });
  session = { ...prev, originMono: performance.now() - at.elapsedMs };
  samples = prevSamples;
  roast.replay(prevEvents);
  assist.replaySamples(prevSamples);
  liveCalibRows = new Map();
  refreshLiveCalib();
  if (prev.simulated) {
    // A drill session must resume as a drill, never by reading USB.
    simMode = true;
    $('simBanner').classList.remove('hidden');
    $('btnToggleSim').textContent = '關閉模擬訊號演練';
  }
  nextSlot = at.nextSlot;
  savedSlot = lastRow ? lastRow.slot : -1;
  $('startBar').classList.add('hidden');
  $('controls').classList.remove('hidden');
  setStatus(`已接續場次 · 中斷 ${fmtClock(at.gapSec)}`);
  // The page opens already visible, so no visibilitychange will ask for it.
  acquireWakeLock();
  lastTick = null;
  scheduleNextTick();
}

// --- Session Finalization & Google Drive Outbox Sync ---

// closedBy: '' when 結束 was held, else the autoclose.js reason.
async function finalizeSession(closedBy = '') {
  if (!session) return;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  // Closed by itself: the session ended when activity stopped, not when the close noticed it.
  const meta = closedBy
    ? { ...session, closedBy, closedUtc: lastActivityUtc({ events: roast.events, samples, startedUtc: session.startedUtc }) }
    : session;
  const closing = { store, meta, samples: samples.slice(), events: roast.events.slice() };
  session = null;
  lastTick = null;
  // No sampling after this: nothing else would take the link banner down.
  clearLinkAlert();
  noDeviceSec = 0;
  releaseWakeLock();
  $('controls').classList.add('hidden');
  $('startBar').classList.remove('hidden');
  try {
    const n = await archiveSession(closing);
    setStatus(`${closedBy ? `${AUTO_CLOSE_TEXT[closedBy]}，` : ''}已封存 ${n} 鍋，上傳中…`);
  } catch (err) {
    // Readings and marks stay in the device database and the session stays open there: the
    // next start of the page builds the archive again (it has the 結束 mark, or is still idle).
    setAlert(`封存失敗：${err.message}（資料仍在本機，重新整理會再封存一次）`);
    paintUi();
    return;
  } finally {
    sessionLock.free();
  }
  // Knob bar and drill bar sit outside the controls: repaint so they follow the closed session.
  paintUi();
  await renderOutbox();
  // Not awaited: the upload can take minutes on a slow network and reports for itself.
  // A version that arrived during the session takes over once the upload has had its turn.
  syncPendingOutbox().catch((err) => setStatus(`上傳未完成：${err.message}`)).then(() => applyUpdate());
}

let ambientNote = ''; // why the last upload run left outdoor conditions empty
const outboxRunner = new OutboxRunner({
  store,
  upload: async (queued) => {
    const { item, error } = await fillAmbient(queued, {
      store,
      fetchAt: (times) => fetchAmbientAt(ambientLocation(), times),
      reachBridge: () => postToBridge(loadSyncConfig(), 'catalog', {})
    });
    if (error) ambientNote = ` · 溫濕度未補：${error}`;
    return postToBridge(loadSyncConfig(), 'upload', item.payload);
  }
});

async function syncPendingOutbox() {
  const cfg = loadSyncConfig();
  const pendingCount = (await store.listOutbox()).filter((i) => i.status !== 'synced').length;
  updateOutboxBadge(pendingCount);
  if (!pendingCount) return;
  if (!cfg.url || !cfg.secret) {
    setStatus(`${pendingCount} 場待上傳（未設定 Drive）`);
    return;
  }
  if (!navigator.onLine) {
    setStatus(`離線，${pendingCount} 場待上傳`);
    return;
  }
  const res = await outboxRunner.run();
  // null: another run is already uploading; it reports for itself.
  if (!res) return;
  await renderOutbox();
  setStatus((res.ok === res.pending ? `已上傳 ${res.ok} 場` : `已上傳 ${res.ok}/${res.pending} 場：${res.failed[0]}`) + ambientNote);
  ambientNote = '';
}

async function refreshCatalogSilent() {
  const cfg = loadSyncConfig();
  if (!cfg.url || !cfg.secret || !navigator.onLine) return;
  try {
    const res = await postToBridge(cfg, 'catalog', {});
    saveCachedCatalog(res.beans || [], res.updated_utc || Date.now());
    populateCatalog(res.beans || []);
  } catch (err) {
    setStatus(`豆單未更新：${err.message}`);
  }
}

function updateOutboxBadge(count) {
  const badge = $('outboxBadge');
  if (count > 0) {
    badge.textContent = String(count);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

// --- 1 Hz UI Paint & Canvas Redraw ---

function paintUi() {
  updateUsbPill();
  paintTopInfo();
  const bat = readBattery();
  $('batText').textContent = bat.pct !== null ? `${bat.pct}%${bat.powered ? '⚡' : ''}` : '--%';
  const save = saveState({ active: !!session, savedSlot, nextSlot });
  $('savedText').textContent = save.text;
  $('savedText').dataset.level = save.level;

  const latest = samples.length ? samples[samples.length - 1] : null;
  const latestOk = !!(latest && latest.status === 'ok');
  const btEl = $('btVal');
  // A reading missed for a moment keeps the last number on screen, dimmed (the line under it
  // says how old it is); only a longer silence blanks it. A blank that flashes for one
  // second reads as a fault and hides a temperature that is still right to the degree.
  const heldC = !latestOk && latest && lastOkSample && latest.tMs - lastOkSample.tMs <= HOLD_LAST_MS ? lastOkSample.tempC : null;
  const shownC = latestOk ? latest.tempC : heldC;
  btEl.innerHTML = `${shownC !== null ? shownC.toFixed(1) : '---.-'}<span class="unit">°C</span>`;
  btEl.classList.toggle('stale', !latestOk);
  const subNowSec = session ? (performance.now() - session.originMono) / 1000 : 0;
  const fcAuto = roast.live && roast.crackMs === null && assist.fcAuto ? assist.fcAuto : null;
  const fcAtMs = roast.live ? (roast.crackMs ?? (fcAuto ? fcAuto.tMs : null)) : null;
  const sinceFcSec = fcAtMs !== null ? Math.max(0, subNowSec - fcAtMs / 1000) : null;
  $('btSub').textContent = heroSubline({
    latestOk,
    lastOk: lastOkSample && session ? { tSec: lastOkSample.tMs / 1000, tempC: lastOkSample.tempC } : null,
    nowSec: subNowSec,
    sinceFcSec,
    fcApprox: !!fcAuto,
    riseC: latestOk && fcAtMs !== null && assist.fcTemp && assist.fcTemp.tMs === fcAtMs && assist.fcTemp.tempC !== null
      ? latest.tempC - assist.fcTemp.tempC : null
  });
  $('btSub').classList.toggle('fc', latestOk && sinceFcSec !== null);

  // RoR is hidden while cold beans quench the probe (charge pending, or < TP + 30 s):
  // a reading like -70 °C/min there is the probe, not the beans.
  const ror = computeOlsRor(samples, 30000);
  const tpNow = assist.detector.tp && roast.live && assist.detector.tp.tMs > roast.chargeMs ? assist.detector.tp : null;
  const latestMs = latest ? latest.tMs : 0;
  const quenched = (assist.pending && assist.pending.type === 'charge') ||
    (roast.live && roast.chargeMs !== null && (!tpNow || latestMs < tpNow.tMs + 30000));
  $('rorVal').textContent = (latestOk && ror !== null && !quenched) ? ror.toFixed(1) : '--.-';

  const nowRelMs = session ? Math.max(0, performance.now() - session.originMono) : 0;
  const timer = timerState({ active: !!session, live: roast.live, batch: roast.batch, nowMs: nowRelMs, chargeMs: roast.chargeMs, lastDropMs: roast.lastDropMs });
  const liveBatch = roast.live && roast.chargeMs !== null ? extractBatches(roast.events).slice(-1)[0] : null;
  renderBeanTag($('beanTag'), beanTagModel({ batch: liveBatch || null, selected: selectedBean(), catalog: catalogBeans }), { live: !!liveBatch });
  syncLiveSelect($('beanLive'), $('beanSelect'), { show: !!liveBatch, beanId: liveBatch ? liveBatch.beanId : '' });

  $('timerLabel').textContent = timer.label;
  $('timerVal').textContent = timer.value;

  $('coachBar').textContent = coachText({
    active: !!session,
    live: roast.live,
    batch: roast.batch,
    dev: roast.live ? computeDevelopment(roast.chargeMs, roast.crackMs, nowRelMs) : null,
    tp: tpNow,
    chargeMs: roast.chargeMs,
    yellowMs: roast.yellowMs
  });

  // Button states
  const active = !!session;
  // No bean chosen before a charge: the bean list is the next thing to set (same gold as the
  // next-step button). A batch without a bean has no same-bean target or comparison.
  $('beanSelect').classList.toggle('need', active && !roast.live && !$('beanSelect').value && catalogBeans.length > 0);
  $('btnYellow').disabled = !active || !roast.live || roast.yellowMs !== null || roast.crackMs !== null;
  // One button for both cracks: 一爆 until first crack is marked, then 二爆.
  const crackType = nextCrackType(roast);
  $('btnCrack').disabled = !active || !roast.live || crackType === null;
  $('btnCrack').textContent = crackType === 'crack2' ? '二爆' : '一爆';
  $('btnCharge').disabled = !active || roast.live;
  $('btnDrop').disabled = !active || !roast.live;

  const undoLeftMs = roast.lastEvent && roast.lastEvent.event !== 'end'
    ? UNDO_WINDOW_MS - (nowRelMs - roast.lastEvent.confirm_ms)
    : -1;
  const autoUndo = active && isAutoMark(roast.lastEvent);
  const canUndo = active && (undoLeftMs >= 0 || autoUndo);
  // A knob change that is still grouping can always be taken back.
  $('btnUndo').disabled = !canUndo && !(knobBar && knobBar.hasPending());
  $('btnUndo').textContent = undoLeftMs >= 0 && active ? `撤回 (${Math.ceil(undoLeftMs / 1000)}s)`
    : autoUndo ? `撤回自動${roast.lastEvent.event === 'charge' ? '入豆' : '下豆'}` : '撤回';

  const dropUndoActive = roast.lastEvent && roast.lastEvent.event === 'drop' && undoLeftMs >= 0;
  $('btnEnd').disabled = !active || roast.live || dropUndoActive;
  knobBar.update(roast.events, active, roast.live);
  // The charge it spoke for was taken back, or the batch is over.
  if (!roast.live) chargeRemind.hide();
  $('drillBar').classList.toggle('hidden', !(simMode && active));
  document.body.classList.toggle('drilling', simMode && active);
}

function drawCurve() {
  assist.paint();
}

// --- Settings Drawer & Backup Helpers ---

function downloadText(filename, content) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function renderOutbox() {
  const items = await store.listOutbox();
  calibSessions = items.map((i) => ({ sessionId: i.sessionId, rows: (i.payload && i.payload.summary_rows) || [] }));
  const pendingCount = items.filter((i) => i.status !== 'synced').length;
  updateOutboxBadge(pendingCount);
  const el = $('outboxList');
  if (!items.length) {
    el.textContent = '目前沒有已封存場次。';
    return;
  }
  el.innerHTML = '';
  for (const item of items) {
    const div = document.createElement('div');
    div.className = 'outbox-item';
    const badgeText = item.status === 'synced' ? '✅ 已同步 Drive' : (item.status === 'error' ? `⚠ 失敗：${item.lastError}` : '⏳ 待上傳');
    const batches = (item.payload && item.payload.summary_rows) ? item.payload.summary_rows.length : 0;
    // Text only: the error comes from the server reply and is stored, so it must never be markup.
    const strong = document.createElement('strong');
    strong.textContent = item.sessionId;
    div.append(strong, ` (${batches} 鍋) · ${badgeText}`);
    if (item.driveUrl) {
      const link = document.createElement('a');
      link.href = item.driveUrl;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = '在 Google Drive 開啟資料夾 ↗';
      div.appendChild(link);
    }
    const btns = document.createElement('div');
    btns.className = 'row-btns';
    const dlCsv = document.createElement('button');
    dlCsv.className = 'btn-sm';
    dlCsv.textContent = '下載 CSV';
    dlCsv.onclick = () => downloadText(`${item.sessionId}-samples.csv`, item.payload.files['samples.csv']);
    btns.appendChild(dlCsv);

    for (const [fname, content] of Object.entries(item.payload.files || {})) {
      if (!fname.endsWith('.alog')) continue;
      const dlAlog = document.createElement('button');
      dlAlog.className = 'btn-sm';
      dlAlog.textContent = `下載 ${fname}`;
      dlAlog.onclick = () => downloadText(`${item.sessionId}-${fname}`, content);
      btns.appendChild(dlAlog);
    }
    div.appendChild(btns);
    el.appendChild(div);
  }
}

function updateSysInfo() {
  const secure = window.isSecureContext ? '是' : '否（需 HTTPS 或 Chrome flag）';
  const webusb = El600UsbClient.isSupported() ? '支援' : '不支援';
  const persist = store.persisted ? '已持久鎖定' : '一般配額';
  const online = navigator.onLine ? '在線' : '離線';
  $('sysInfo').innerHTML =
    `安全來源：${secure} · WebUSB：${webusb}<br>` +
    `本機保存：IndexedDB (strict) / ${persist} · 網路：${online}<br>版本：${document.querySelector('meta[name="ver"]')?.content || '—'}`;
}

function openDrawer() {
  const cfg = loadSyncConfig();
  $('cfgUrl').value = cfg.url;
  $('cfgSecret').value = cfg.secret;
  updateSysInfo();
  renderOutbox();
  $('drawerBackdrop').classList.remove('hidden');
  $('drawer').classList.remove('hidden');
}

function closeDrawer() {
  $('drawerBackdrop').classList.add('hidden');
  $('drawer').classList.add('hidden');
  // The setup QR carries the key: it never stays on screen after the drawer closes.
  $('setupQr').classList.add('hidden');
  $('setupQr').innerHTML = '';
}

// A scanned or opened setup: store it, show it, and prove it works right away.
function applySetup(cfg) {
  // A link must not silently send every future upload somewhere else.
  const cur = loadSyncConfig();
  if (cur.url && (cur.url !== cfg.url || cur.secret !== cfg.secret)) {
    const id = cfg.url.split('/')[5] || '';
    if (!window.confirm(`改用新的 Google 設定？\n…${id.slice(-10)}`)) return;
  }
  saveSyncConfig(cfg.url, cfg.secret);
  openDrawer();
  $('driveDiag').textContent = '已匯入設定，測試中…';
  $('btnTestDrive').click();
}

// '#setup=…' in the address (the QR opened by the phone's camera). The key is read and
// removed from the address at once, before anything that could fail; applying it waits
// until the drawer handlers exist. Returns { cfg } or { error } or null.
function takeSetupFromAddress() {
  if (!location.hash.includes('setup=')) return null;
  const hash = location.hash;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    return { cfg: parseSetup(hash) };
  } catch (err) {
    return { error: err.message };
  }
}

function applyTakenSetup(taken) {
  if (!taken) return;
  if (taken.cfg) applySetup(taken.cfg);
  else setAlert(`設定連結無效：${taken.error}`);
}

// --- Bootstrapping ---

let applyUpdate = () => {}; // reloads into a version that arrived during a session

async function boot() {
  const takenSetup = takeSetupFromAddress();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    // The page names its own service worker: the deploy build gives it a private file name.
    const sw = document.querySelector('meta[name="sw"]');
    applyUpdate = watchUpdate({ sw: navigator.serviceWorker, isBusy: () => !!session, reload: () => location.reload(), notify: setStatus });
    if (sw) navigator.serviceWorker.register(sw.content).catch((err) => setStatus(`離線快取未啟用：${err.message}`));
    else setStatus('離線快取未啟用：頁面缺少 sw 設定');
  }
  if (navigator.getBattery) {
    try { batteryObj = await navigator.getBattery(); } catch (_e) {}
  }
  await store.init();
  populateCatalog(loadCachedCatalog().beans);

  assist = new LiveAssist({
    $,
    getSamples: () => samples,
    getRoast: () => roast,
    getSession: () => session,
    getCalib: () => currentCalib(),
    getSelectedBean: () => selectedBean().beanName,
    // 補記豆款 on the summary: the bean chosen in the bean bar goes to that batch.
    nameBatch: (batchNo) => {
      if (!session || batchNo !== roast.batch) return;
      const bean = selectedBean();
      if (!bean.beanId) {
        setStatus('先在豆款選單選豆，再按補記豆款');
        $('beanSelect').focus();
        return;
      }
      recordHumanEvent('bean', { pressMono: performance.now(), confirmMono: performance.now() });
    },
    nowMs: () => (session ? Math.max(0, performance.now() - session.originMono) : 0),
    // A tapped suggestion is recorded as a human event at the detected moment.
    record: (type, tMs, note) => {
      if (!session) return Promise.resolve(false);
      return recordHumanEvent(type, { pressMono: session.originMono + tMs, confirmMono: performance.now(), note }).then((ok) => {
        // ≈: the link was down when the beans went in, so the time is an estimate.
        if (ok && note.startsWith('auto-unconfirmed')) setStatus(type === 'charge' ? `自動記入豆${note.endsWith('plunge-gap') ? '≈' : ''} · 可撤回` : '自動記下豆 · 可撤回');
        return ok;
      });
    }
  });
  const plan = loadPlan();
  $('planDropC').value = plan.targetDropC || '';
  $('planChargeC').value = plan.targetChargeC || '';
  $('planDtr').value = plan.targetDtr || 20;
  const showLoc = () => {
    const loc = loadLocation();
    $('ambLoc').value = loc ? `${loc.lat}, ${loc.lon}` : '';
    $('ambDiag').textContent = loc ? '已設定' : '未設定，用新北';
  };
  showLoc();
  $('btnAmbHere').onclick = () => {
    if (!navigator.geolocation) { $('ambDiag').textContent = '此瀏覽器無定位'; return; }
    $('ambDiag').textContent = '定位中…';
    navigator.geolocation.getCurrentPosition(
      (pos) => { saveLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude }); showLoc(); },
      (err) => { $('ambDiag').textContent = `定位失敗：${err.message}`; },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 }
    );
  };
  $('btnAmbSave').onclick = () => {
    const text = $('ambLoc').value.trim();
    if (!text) { saveLocation(null); showLoc(); return; }
    const loc = parseLocation(text);
    if (!loc) { $('ambDiag').textContent = '格式：緯度, 經度（例 25.01, 121.46）'; return; }
    saveLocation(loc);
    showLoc();
  };
  $('btnAmbTest').onclick = async () => {
    $('ambDiag').textContent = '讀取中…';
    const r = await ambient.get(ambientLocation());
    $('ambDiag').textContent = r ? `室外 ${r.tempC.toFixed(1)}° · 濕度 ${r.rhPct}% · ${r.hPa} hPa` : `失敗：${ambient.lastError}`;
  };

  $('btnSavePlan').onclick = () => {
    assist.plan = savePlan({ targetDropC: $('planDropC').value, targetChargeC: $('planChargeC').value, targetDtr: $('planDtr').value });
    $('planDiag').textContent = '已儲存';
    drawCurve();
  };

  usb = new El600UsbClient({
    onStatus: () => updateUsbPill(),
    onDisconnect: (reason) => {
      updateUsbPill();
      setStatus(`USB 中斷：${reason}`);
    }
  });
  if (navigator.usb) navigator.usb.addEventListener('connect', autoReconnect);
  autoReconnect();

  // Bind UI actions
  $('btnConnect').onclick = handleConnectClick;
  $('btnStartSession').onclick = startSession;
  $('btnYellow').onclick = () => recordHumanEvent('yellow', { pressMono: performance.now(), confirmMono: performance.now() });
  $('beanSelect').addEventListener('change', () => { saveBeanPick(); paintUi(); });
  // The bean list over the bean tag, while a batch is in the drum: the choice goes to that
  // batch (撤回 takes it back) and stays chosen for the next one.
  $('beanLive').addEventListener('change', () => {
    const before = $('beanSelect').value;
    $('beanSelect').value = $('beanLive').value;
    saveBeanPick();
    $('beanLive').blur();
    recordHumanEvent('bean', { pressMono: performance.now(), confirmMono: performance.now() }).then((ok) => {
      if (ok) return;
      // Not recorded: the batch keeps its bean, so the next batch keeps its pick too.
      $('beanSelect').value = before;
      saveBeanPick();
      paintUi();
    });
  });
  $('inGram').addEventListener('change', saveBeanPick);
  { const pick = loadBeanPick(); if (pick && Number(pick.g) > 0) $('inGram').value = pick.g; }
  // Between batches the coach line, or the 下豆後 timer (the coach line is hidden in
  // landscape), reopens the last batch summary; it hides itself after a while.
  const reopenSummary = () => {
    if (!session || roast.live) return;
    const done = extractBatches(roast.events).filter((b) => b.drop).pop();
    if (done) assist.showSummary(done);
  };
  $('coachBar').onclick = reopenSummary;
  $('timerVal').parentElement.onclick = reopenSummary;
  $('btnCrack').onclick = () => {
    const type = nextCrackType(roast);
    if (type) recordHumanEvent(type, { pressMono: performance.now(), confirmMono: performance.now() });
  };
  $('btnUndo').onclick = () => {
    if (knobBar.cancelPending()) { setStatus('已取消'); return; }
    recordHumanEvent('undo', { pressMono: performance.now(), confirmMono: performance.now() });
  };
  bindLongPress($('btnCharge'), 'charge');
  bindLongPress($('btnDrop'), 'drop');
  bindLongPress($('btnEnd'), 'end');

  chargeRemind = new ChargeRemind($('chargeRemind'));
  knobBar = new KnobBar($('knobBar'), (kind, value, pressMono, confirmMono = performance.now()) => {
    if (!session) { setStatus('先開始場次'); return; }
    recordHumanEvent(kind, { pressMono, confirmMono, value });
  }, () => performance.now(), () => paintUi());
  const faultSel = $('drillFault');
  faultSel.innerHTML = Object.entries(FAULT_PROFILES).map(([k, f]) => `<option value="${k}">${f.label}</option>`).join('');
  faultSel.onchange = () => { if (drill) drill.el600.setProfile(faultSel.value); };
  $('btnDrillCharge').onclick = () => { if (drill) { drill.plant.charge(selectedBean().inG || 400); setStatus('演練：已倒入豆'); } };
  $('btnDrillDrop').onclick = () => { if (drill) { drill.plant.drop(); setStatus('演練：已倒出豆'); } };

  if (document.documentElement.requestFullscreen) {
    $('btnFull').classList.remove('hidden');
    $('btnFull').onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else enterFullscreen();
    };
  }
  // The chart is drawn once a second; a turned phone or a changed bar must not wait for it.
  window.addEventListener('resize', () => drawCurve());
  $('btnSettings').onclick = openDrawer;
  $('btnCloseDrawer').onclick = closeDrawer;
  $('drawerBackdrop').onclick = closeDrawer;

  $('btnGenSecret').onclick = () => {
    // Saved at once: the owner leaves for Apps Script to paste it, and a reload or a closed
    // drawer would otherwise refill the field with the old key.
    const key = makeSecret();
    $('cfgSecret').type = 'text';
    $('cfgSecret').value = key;
    saveSyncConfig($('cfgUrl').value, key);
    $('driveDiag').textContent = '已產生並儲存：貼到 Apps Script 的 SECRET';
  };

  $('btnShowQr').onclick = async () => {
    const box = $('setupQr');
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    try {
      const cfg = validateConfig({ url: $('cfgUrl').value, secret: $('cfgSecret').value });
      saveSyncConfig(cfg.url, cfg.secret);
      const { setupQrSvg } = await import('./pairing.js');
      box.innerHTML = setupQrSvg(encodeSetup(location.href, cfg));
      box.classList.remove('hidden');
      $('driveDiag').textContent = '手機：設定 → 掃描設定 QR';
    } catch (err) {
      $('driveDiag').textContent = `❌ ${err.message}`;
    }
  };

  // One scan at a time: a second tap while the camera permission prompt is up would open a
  // second camera that 取消 cannot reach.
  let scanning = false;
  $('btnScanSetup').onclick = async () => {
    if (scanning) return;
    scanning = true;
    try {
      const { scannerSupported, scanSetupQr } = await import('./pairing.js');
      if (!scannerSupported()) {
        $('driveDiag').textContent = '這台裝置不能掃描：用手機相機開 QR，或手動貼上';
        return;
      }
      const cfg = await scanSetupQr($('scanBox'), { onCancelBind: (cancel) => { $('btnScanCancel').onclick = cancel; } });
      if (cfg) applySetup(cfg);
    } catch (err) {
      $('driveDiag').textContent = `❌ 掃描失敗：${err.message}`;
    } finally {
      scanning = false;
    }
  };

  $('btnSaveCfg').onclick = () => {
    saveSyncConfig($('cfgUrl').value, $('cfgSecret').value);
    $('driveDiag').textContent = '已儲存。按「測試連線與寫入」驗證。';
  };

  $('btnTestDrive').onclick = async () => {
    const cfg = saveSyncConfig($('cfgUrl').value, $('cfgSecret').value);
    const out = $('driveDiag');
    out.textContent = '1/2 正在測試連線與讀取最新豆單 (ping)…';
    try {
      const p = await postToBridge(cfg, 'ping', {});
      out.textContent = [`1/2 PASS：資料夾「${p.folder_name}」· 豆單「${p.bean_sheet_name}」${p.bean_count} 筆 · 紀錄「${p.log_sheet_name}」`,
        bridgeVersionLine(p), ...beanSheetLines(p), '2/2 正在測試 Drive 寫入…'].join('\n');
      const w = await postToBridge(cfg, 'test_write', {});
      out.textContent += `\n2/2 PASS：寫入回讀一致 (${w.verified_sha256.slice(0, 16)}…) 並已自動清理測試檔。\n✅ Google Drive 連動驗證成功！`;
      await refreshCatalogSilent();
    } catch (err) {
      out.textContent += `\n❌ FAIL：${err.message}`;
    }
  };

  $('btnPullCatalog').onclick = async () => {
    const cfg = saveSyncConfig($('cfgUrl').value, $('cfgSecret').value);
    try {
      const res = await postToBridge(cfg, 'catalog', {});
      saveCachedCatalog(res.beans || [], res.updated_utc || Date.now());
      populateCatalog(res.beans || []);
      $('driveDiag').textContent = `✅ 已更新豆單：共 ${(res.beans || []).length} 款豆子。\n${bridgeVersionLine(res)}`;
    } catch (err) {
      $('driveDiag').textContent = `❌ 更新豆單失敗：${err.message}`;
    }
  };

  $('btnSyncAll').onclick = syncPendingOutbox;

  $('btnToggleSim').onclick = () => {
    if (session) {
      $('driveDiag').textContent = '請先結束目前場次，再切換模擬模式。';
      return;
    }
    simMode = !simMode;
    $('simBanner').classList.toggle('hidden', !simMode);
    $('btnToggleSim').textContent = simMode ? '關閉模擬訊號演練' : '開啟模擬訊號演練';
    updateUsbPill();
  };

  $('btnDownloadActive').onclick = () => {
    if (!samples.length) {
      $('driveDiag').textContent = '目前場次尚無採樣資料可匯出。';
      return;
    }
    const id = session ? session.sessionId : 'el600-rescue';
    downloadText(`${id}-samples.csv`, formatSamplesCsv(samples));
    downloadText(`${id}-events.json`, JSON.stringify(roast.events, null, 2));
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenSinceTick = true;
    if (document.visibilityState === 'visible' && session) {
      acquireWakeLock();
    }
  });
  window.addEventListener('online', () => {
    updateSysInfo();
    ambientTriedAt = 0;
    syncPendingOutbox().catch((err) => setStatus(`上傳未完成：${err.message}`));
  });

  // Sessions left open in the store, newest first. One that already has its 結束 mark is
  // archived now (the archive failed, or the page closed first): nothing more can be
  // recorded in it. So is one whose last activity was on another day (結束 forgotten).
  // One with no data is closed. The newest of the rest resumes.
  let open = await store.listActiveSessions();
  if (open.length && !(await sessionLock.acquire(3000))) {
    setAlert(LOCKED_TEXT);
    open = [];
  }
  for (const prev of open) {
    const prevSamples = await store.getSessionSamples(prev.sessionId);
    const prevEvents = await store.getSessionEvents(prev.sessionId);
    const why = closeOnOpenReason({ events: prevEvents, samples: prevSamples, nowUtc: Date.now(), startedUtc: prev.startedUtc });
    if (!prevSamples.length && !prevEvents.length) {
      await store.saveSessionMeta({ ...prev, state: 'closed' });
    } else if (hasEnded(prevEvents) || why) {
      try {
        const meta = why
          ? { ...prev, closedBy: why, closedUtc: lastActivityUtc({ events: prevEvents, samples: prevSamples, startedUtc: prev.startedUtc }) }
          : prev;
        await archiveSession({ store, meta, samples: prevSamples, events: prevEvents });
        if (why) setStatus(`上次場次：${AUTO_CLOSE_TEXT[why]}`);
      } catch (err) {
        setAlert(`封存失敗：${err.message}（資料仍在本機，重新整理會再封存一次）`);
      }
    } else if (!session) {
      resumeSession(prev, prevSamples, prevEvents);
    }
  }
  if (!session) sessionLock.free();

  await renderOutbox();
  // After the drawer handlers exist: an imported setup runs the connection test at once.
  applyTakenSetup(takenSetup);
  // Opening the link while the app is already open changes only the '#' part: no reload.
  window.addEventListener('hashchange', () => applyTakenSetup(takeSetupFromAddress()));
  paintUi();
  drawCurve();
  // Outside a session nothing else repaints: the clock still has to move.
  setInterval(paintTopInfo, 5000);
  // Network work last and not awaited: a slow network must not hold the first paint.
  // Sessions archived while offline upload here (no 'online' event fires when the app
  // starts already online).
  refreshCatalogSilent();
  syncPendingOutbox().catch((err) => setStatus(`上傳未完成：${err.message}`));
}

boot().catch((err) => setAlert(`啟動失敗：${err.message}（重新整理再試）`));
