// EL600 PWA main controller (Chrome 101+ compatible, ES2020 vanilla JS).
// - 1 Hz monotonic slot scheduler (performance.now())
// - 1 Hz canvas redraw only (no 60fps battery drain on Xperia X IPS LCD)
// - Long-press 900 ms records press-down timestamp (press_ms), slide-out cancels
// - IndexedDB durability: 'strict' + automatic offline outbox upload to Google Apps Script

import { El600UsbClient } from './usb.js';
import {
  HOLD_MS,
  UNDO_WINDOW_MS,
  RoastStateMachine,
  computeOlsRor,
  computeDevelopment,
  extractBatches,
  isKnobType
} from './roast.js';
import { buildAlog } from './alog.js';
import { LiveAssist, loadPlan, savePlan } from './assist.js';
import { PlausibilityGuard } from './plausibility.js';
import { AmbientCache, loadLocation, saveLocation, parseLocation, formatAmbient } from './weather.js';
import { KnobBar, currentKnobs } from './knobs.js';
import { RoasterPlant, FaultyEl600, pollVirtual, FAULT_PROFILES } from './plant.js';
import { LocalStore } from './storage.js';
import {
  loadSyncConfig,
  saveSyncConfig,
  loadCachedCatalog,
  saveCachedCatalog,
  postToBridge,
  buildSessionPackage,
  formatSamplesCsv
} from './sync.js';

const $ = (id) => document.getElementById(id);

const store = new LocalStore();
const roast = new RoastStateMachine();
let usb = null;
let wakeLock = null;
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
const guard = new PlausibilityGuard();
const ambient = new AmbientCache();
let frozenShown = false;

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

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
  } catch (_e) {}
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

function populateCatalog(beans) {
  const sel = $('beanSelect');
  const prev = sel.value;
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
    opt.textContent = `${b.name}${rem}`;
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

function updateUsbPill() {
  const pill = $('usbPill');
  const btn = $('btnConnect');
  if (simMode) {
    pill.textContent = '模擬訊號';
    pill.className = 'pill warn';
    btn.textContent = '模擬中';
    btn.disabled = true;
    return;
  }
  btn.disabled = false;
  if (usb && usb.connected) {
    pill.textContent = 'EL600 已連線';
    pill.className = 'pill ok';
    btn.textContent = '已連線';
  } else {
    pill.textContent = consecutiveFailSec > 0 ? `斷線 ${consecutiveFailSec}s` : '未連線';
    pill.className = consecutiveFailSec > 0 ? 'pill err' : 'pill off';
    btn.textContent = consecutiveFailSec > 0 ? '重新連線' : '連 EL600';
  }
}

async function handleConnectClick() {
  if (simMode) return;
  try {
    setAlert('');
    setStatus('正在請求 CH340 USB 授權…');
    const info = await usb.connectInteractive();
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

// --- 1 Hz Monotonic Sampling Loop ---

async function startSession() {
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
  samples = [];
  roast.reset();
  nextSlot = 0;
  savedSlot = -1;
  lastOkSample = null;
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
  $('startBar').classList.add('hidden');
  $('controls').classList.remove('hidden');
  setStatus('場次開始');
  refreshCatalogSilent();
  scheduleNextTick();
  paintUi();
}

function scheduleNextTick() {
  if (!session) return;
  const targetMono = session.originMono + nextSlot * 1000;
  const delay = Math.max(10, targetMono - performance.now());
  pollTimer = setTimeout(runSlot, delay);
}

async function runSlot() {
  if (!session) return;
  const activeSession = session;
  try {
    const nowMono = performance.now();
    const curSlot = Math.floor((nowMono - activeSession.originMono) / 1000);
    if (curSlot > nextSlot) {
      // Mark skipped slots honestly as missed; never burst-poll.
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
        store.putSample(missedRow).catch(() => {});
      }
      nextSlot = curSlot;
    }

    const slot = nextSlot++;
    const res0 = simMode ? simRead() : await usb.queryOnce(400);
    // Plausibility guard: CRC-valid but physically impossible readings become non-ok.
    const g = guard.check({ status: res0.status, tempC: res0.tempC, tMs: nowMono - activeSession.originMono });
    // The raw register value is kept (raw257) so the guard can be audited; tempC stays null.
    const res = g.status === res0.status ? res0 : { ...res0, status: g.status, tempC: null, reason: g.note };
    if (guard.frozen !== frozenShown) {
      frozenShown = guard.frozen;
      setAlert(frozenShown ? '讀值 45 秒未變，檢查探針' : '');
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

    try {
      await store.putSample(row);
      savedSlot = slot;
    } catch (err) {
      setAlert(`第 ${slot} 秒寫入失敗：${err.message}`);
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

  const ev = roast.record(type, {
    pressMs,
    confirmMs,
    utcMs: Date.now(),
    beanId: type === 'charge' ? bean.beanId : '',
    beanName: type === 'charge' ? bean.beanName : '',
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
    setAlert(`事件本機保存失敗：${err.message}`);
    vibrate([120, 60, 120]);
    return false;
  }

  if (type === 'charge' || type === 'drop' || type === 'end') {
    vibrate([45, 45, 70]);
  } else {
    vibrate(30);
  }

  const labelMap = {
    charge: `第 ${ev.batch} 鍋已入豆（${bean.beanName}）`,
    yellow: '已記轉黃',
    crack: '已記一爆',
    drop: `第 ${ev.batch} 鍋已下豆`,
    heat: `火力 → ${value}`,
    air: `風門 → ${value}`,
    undo: '已撤回最近一次標記',
    end: '場次已結束，正在封存…'
  };
  setStatus(labelMap[type] || '已記錄');

  assist.syncRoast();
  if (type === 'drop') {
    const done = extractBatches(roast.events).find((b) => b.batch === ev.batch);
    assist.showSummary(done);
    assist.snapshotReference(ev.batch);
  }
  if (type === 'charge') {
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
// uploaded with the session). Without a location or network the batch simply has none.
async function captureAmbient(batch) {
  const s = session;
  const loc = loadLocation();
  if (!loc) return;
  const reading = await ambient.get(loc);
  if (!session || session.sessionId !== s.sessionId) return;
  if (!reading) { setStatus(`室外溫濕度：${ambient.lastError}`); return; }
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
    button.textContent = '按住不放…';
    readyTimer = setTimeout(() => {
      if (downMono >= 0) {
        button.textContent = '放開即確認';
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

// --- Session Finalization & Google Drive Outbox Sync ---

async function finalizeSession() {
  if (!session) return;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  const closingMeta = { ...session, closedUtc: Date.now(), state: 'closed' };
  const closingSamples = samples.slice();
  const closingEvents = roast.events.slice();
  session = null;
  releaseWakeLock();

  const batches = extractBatches(closingEvents);
  const alogMap = {};
  for (const b of batches) {
    const alog = buildAlog(b, closingSamples, closingMeta);
    if (alog) {
      const idx = String(b.batch).padStart(2, '0');
      alogMap[`roast_${idx}.alog`] = alog;
    }
  }

  const pkg = await buildSessionPackage({
    sessionMeta: closingMeta,
    samples: closingSamples,
    events: closingEvents,
    batches,
    alogMap
  });
  await store.enqueueOutbox(pkg);

  $('controls').classList.add('hidden');
  $('startBar').classList.remove('hidden');
  setStatus(`已封存 ${batches.length} 鍋，上傳中…`);
  await renderOutbox();
  await syncPendingOutbox();
}

async function syncPendingOutbox() {
  const cfg = loadSyncConfig();
  const items = await store.listOutbox();
  const pending = items.filter((i) => i.status !== 'synced');
  updateOutboxBadge(pending.length);
  if (!pending.length) return;
  if (!cfg.url || !cfg.secret) {
    setStatus(`${pending.length} 場待上傳（未設定 Drive）`);
    return;
  }
  if (!navigator.onLine) {
    setStatus(`離線，${pending.length} 場待上傳`);
    return;
  }

  let okCount = 0;
  for (const item of pending) {
    try {
      const res = await postToBridge(cfg, 'upload', item.payload);
      await store.updateOutbox(item.sessionId, {
        status: 'synced',
        driveUrl: res.folder_url || '',
        lastError: ''
      });
      okCount += 1;
    } catch (err) {
      await store.updateOutbox(item.sessionId, {
        status: 'error',
        lastError: err.message
      });
    }
  }
  await renderOutbox();
  if (okCount === pending.length) {
    setStatus(`已上傳 ${okCount} 場`);
  } else {
    setStatus(`已上傳 ${okCount}/${pending.length} 場`);
  }
}

async function refreshCatalogSilent() {
  const cfg = loadSyncConfig();
  if (!cfg.url || !cfg.secret || !navigator.onLine) return;
  try {
    const res = await postToBridge(cfg, 'catalog', {});
    saveCachedCatalog(res.beans || [], res.updated_utc || Date.now());
    populateCatalog(res.beans || []);
  } catch (_e) {}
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
  const bat = readBattery();
  $('batText').textContent = bat.pct !== null ? `${bat.pct}%${bat.powered ? '⚡' : ''}` : '--%';
  $('savedText').textContent = session ? (savedSlot >= 0 ? `已存 ${savedSlot + 1}s` : '寫入中') : '未開場';

  const latest = samples.length ? samples[samples.length - 1] : null;
  const btEl = $('btVal');
  const subEl = $('btSub');
  if (latest && latest.status === 'ok') {
    btEl.innerHTML = `${latest.tempC.toFixed(1)}<span class="unit">°C</span>`;
    btEl.classList.remove('stale');
    const amb = session && session.ambient && roast.batch > 0 ? session.ambient[roast.batch] : null;
    subEl.textContent = [latest.rttMs !== null ? `${latest.rttMs} ms` : '即時', amb ? `室外 ${formatAmbient(amb)}` : ''].filter(Boolean).join(' · ');
  } else {
    btEl.innerHTML = `---.-<span class="unit">°C</span>`;
    btEl.classList.add('stale');
    if (lastOkSample && session) {
      const ago = Math.max(1, Math.round((performance.now() - session.originMono - lastOkSample.tMs) / 1000));
      subEl.textContent = `缺測 ${ago} 秒（上次 ${lastOkSample.tempC.toFixed(1)}°）`;
    } else {
      subEl.textContent = '等待讀值';
    }
  }

  // RoR is hidden while cold beans quench the probe (charge pending, or < TP + 30 s):
  // a reading like -70 °C/min there is the probe, not the beans.
  const ror = computeOlsRor(samples, 30000);
  const tpNow = assist.detector.tp && roast.live && assist.detector.tp.tMs > roast.chargeMs ? assist.detector.tp : null;
  const latestMs = latest ? latest.tMs : 0;
  const quenched = (assist.pending && assist.pending.type === 'charge') ||
    (roast.live && roast.chargeMs !== null && (!tpNow || latestMs < tpNow.tMs + 30000));
  $('rorVal').textContent = (latest && latest.status === 'ok' && ror !== null && !quenched) ? ror.toFixed(1) : '--.-';

  const nowRelMs = session ? Math.max(0, performance.now() - session.originMono) : 0;
  if (session && roast.live && roast.chargeMs !== null) {
    $('timerLabel').textContent = `第 ${roast.batch} 鍋時間`;
    $('timerVal').textContent = fmtClock((nowRelMs - roast.chargeMs) / 1000);
  } else if (session) {
    $('timerLabel').textContent = roast.batch > 0 ? '鍋間經過' : '場次時間';
    const refMs = roast.lastDropMs !== null ? roast.lastDropMs : 0;
    $('timerVal').textContent = fmtClock((nowRelMs - refMs) / 1000);
  } else {
    $('timerLabel').textContent = '場次時間';
    $('timerVal').textContent = '00:00';
  }

  // Coaching line: Turning Point / Development Time & DTR ETA / Between-batch timer
  const coach = $('coachBar');
  if (!session) {
    coach.textContent = '連 EL600 或開始場次';
  } else if (roast.live) {
    const dev = computeDevelopment(roast.chargeMs, roast.crackMs, nowRelMs);
    if (dev) {
      coach.textContent = `發展 ${fmtClock(dev.devSec)}｜發展比 ${dev.dtrPct.toFixed(1)}%（18%→${fmtClock(dev.eta18Sec)} · 20%→${fmtClock(dev.eta20Sec)}）`;
    } else {
      const tp = assist.detector.tp && assist.detector.tp.tMs > roast.chargeMs ? assist.detector.tp : null;
      if (tp) {
        coach.textContent = `回溫點 ${tp.tempC.toFixed(1)} °C @ ${fmtClock((tp.tMs - roast.chargeMs) / 1000)}${roast.yellowMs ? ' · 已轉黃' : ''}`;
      } else {
        coach.textContent = `第 ${roast.batch} 鍋 · 等回溫點`;
      }
    }
  } else if (roast.lastDropMs !== null) {
    const gap = Math.round((nowRelMs - roast.lastDropMs) / 1000);
    coach.textContent = `第 ${roast.batch} 鍋完成 · 下豆後 ${fmtClock(gap)}`;
  } else {
    coach.textContent = '預熱中';
  }

  // Button states
  const active = !!session;
  $('btnYellow').disabled = !active || !roast.live || roast.yellowMs !== null;
  $('btnCrack').disabled = !active || !roast.live || roast.crackMs !== null;
  $('btnCharge').disabled = !active || roast.live;
  $('btnDrop').disabled = !active || !roast.live;

  const undoLeftMs = roast.lastEvent && roast.lastEvent.event !== 'end'
    ? UNDO_WINDOW_MS - (nowRelMs - roast.lastEvent.confirm_ms)
    : -1;
  const canUndo = active && undoLeftMs >= 0;
  // A knob change that is still grouping can always be taken back.
  $('btnUndo').disabled = !canUndo && !(knobBar && knobBar.hasPending());
  $('btnUndo').textContent = canUndo ? `撤回 (${Math.ceil(undoLeftMs / 1000)}s)` : '撤回';

  const dropUndoActive = roast.lastEvent && roast.lastEvent.event === 'drop' && undoLeftMs >= 0;
  $('btnEnd').disabled = !active || roast.live || dropUndoActive;
  knobBar.update(roast.events, active);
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
    div.innerHTML = `<strong>${item.sessionId}</strong> (${batches} 鍋) · ${badgeText}`;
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
    `本機保存：IndexedDB (strict) / ${persist} · 網路：${online}`;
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
}

// --- Bootstrapping ---

async function boot() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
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
    nowMs: () => (session ? Math.max(0, performance.now() - session.originMono) : 0),
    // A tapped suggestion is recorded as a human event at the detected moment.
    record: (type, tMs, note) => {
      if (!session) return;
      recordHumanEvent(type, { pressMono: session.originMono + tMs, confirmMono: performance.now(), note });
    }
  });
  const plan = loadPlan();
  $('planDropC').value = plan.targetDropC || '';
  $('planChargeC').value = plan.targetChargeC || '';
  $('planDtr').value = plan.targetDtr || 20;
  const showLoc = () => {
    const loc = loadLocation();
    $('ambLoc').value = loc ? `${loc.lat}, ${loc.lon}` : '';
    $('ambDiag').textContent = loc ? '已設定' : '未設定（不抓天氣）';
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
    const r = await ambient.get(loadLocation());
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

  // Bind UI actions
  $('btnConnect').onclick = handleConnectClick;
  $('btnStartSession').onclick = startSession;
  $('btnYellow').onclick = () => recordHumanEvent('yellow', { pressMono: performance.now(), confirmMono: performance.now() });
  $('btnCrack').onclick = () => recordHumanEvent('crack', { pressMono: performance.now(), confirmMono: performance.now() });
  $('btnUndo').onclick = () => {
    if (knobBar.cancelPending()) { setStatus('已取消'); return; }
    recordHumanEvent('undo', { pressMono: performance.now(), confirmMono: performance.now() });
  };
  bindLongPress($('btnCharge'), 'charge');
  bindLongPress($('btnDrop'), 'drop');
  bindLongPress($('btnEnd'), 'end');

  knobBar = new KnobBar($('knobBar'), (kind, value, pressMono, confirmMono = performance.now()) => {
    if (!session) { setStatus('先開始場次'); return; }
    recordHumanEvent(kind, { pressMono, confirmMono, value });
  }, () => performance.now(), () => paintUi());
  const faultSel = $('drillFault');
  faultSel.innerHTML = Object.entries(FAULT_PROFILES).map(([k, f]) => `<option value="${k}">${f.label}</option>`).join('');
  faultSel.onchange = () => { if (drill) drill.el600.setProfile(faultSel.value); };
  $('btnDrillCharge').onclick = () => { if (drill) { drill.plant.charge(selectedBean().inG || 400); setStatus('演練：已倒入豆'); } };
  $('btnDrillDrop').onclick = () => { if (drill) { drill.plant.drop(); setStatus('演練：已倒出豆'); } };

  $('btnSettings').onclick = openDrawer;
  $('btnCloseDrawer').onclick = closeDrawer;
  $('drawerBackdrop').onclick = closeDrawer;

  $('btnSaveCfg').onclick = () => {
    saveSyncConfig($('cfgUrl').value, $('cfgSecret').value);
    $('driveDiag').textContent = '已儲存至本機瀏覽器。請按「測試 Drive 連線與寫入」驗證。';
  };

  $('btnTestDrive').onclick = async () => {
    const cfg = saveSyncConfig($('cfgUrl').value, $('cfgSecret').value);
    const out = $('driveDiag');
    out.textContent = '1/2 正在測試連線與讀取最新豆單 (ping)…';
    try {
      const p = await postToBridge(cfg, 'ping', {});
      out.textContent = `1/2 PASS：資料夾「${p.folder_name}」· 試算表「${p.sheet_name}」(${p.bean_count} 筆豆款)\n2/2 正在實測 Drive 寫入與 SHA-256 回讀 (test_write)…`;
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
      $('driveDiag').textContent = `✅ 已更新豆單：共 ${(res.beans || []).length} 款豆子。`;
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
    if (document.visibilityState === 'visible' && session) {
      acquireWakeLock();
    }
  });
  window.addEventListener('online', () => {
    updateSysInfo();
    syncPendingOutbox();
  });

  // Recover an active session if the page reloaded unexpectedly.
  const prev = await store.getActiveSession();
  if (prev) {
    const prevSamples = await store.getSessionSamples(prev.sessionId);
    const prevEvents = await store.getSessionEvents(prev.sessionId);
    if (prevSamples.length || prevEvents.length) {
      const lastT = prevSamples.length ? prevSamples[prevSamples.length - 1].tMs : 0;
      session = { ...prev, originMono: performance.now() - lastT };
      samples = prevSamples;
      roast.replay(prevEvents);
      assist.replaySamples(prevSamples);
      if (prev.simulated) {
        // A drill session must resume as a drill, never by reading USB.
        simMode = true;
        $('simBanner').classList.remove('hidden');
        $('btnToggleSim').textContent = '關閉模擬訊號演練';
      }
      nextSlot = prevSamples.length ? prevSamples[prevSamples.length - 1].slot + 1 : 0;
      savedSlot = nextSlot - 1;
      $('startBar').classList.add('hidden');
      $('controls').classList.remove('hidden');
      setStatus(`已接續場次（${prevSamples.length} 秒）`);
      scheduleNextTick();
    }
  }

  await renderOutbox();
  await refreshCatalogSilent();
  paintUi();
  drawCurve();
}

boot();
