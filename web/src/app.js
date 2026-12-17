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
  findTurningPoint,
  computeDevelopment,
  extractBatches
} from './roast.js';
import { buildAlog } from './alog.js';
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
let simTemp = 195.0;
let refCurve = null; // Previous completed batch curve in current session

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

function setStatus(msg) {
  $('statusLog').textContent = msg;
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

function simRead(nowMs) {
  if (roast.live && roast.chargeMs !== null) {
    const sec = (nowMs - roast.chargeMs) / 1000;
    if (sec < 75) {
      // Rapid drop to turning point ~86°C
      simTemp = Math.max(85.5, simTemp - (110 / 75));
    } else if (sec < 480) {
      // Maillard / steady ramp ~13 -> 8 °C/min
      simTemp += (12 - (sec - 75) * 0.008) / 60;
    } else {
      // Development gentle decline
      simTemp += 4.5 / 60;
    }
  } else {
    // Preheat hover near 198°C
    simTemp += (198 - simTemp) * 0.08;
  }
  const jitter = (Math.random() - 0.5) * 0.2;
  const raw = Math.round((simTemp + jitter) * 10);
  return { status: 'ok', raw257: raw, tempC: raw / 10, rttMs: 22, reason: '' };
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
  refCurve = null;

  try {
    await store.saveSessionMeta(session);
  } catch (err) {
    setAlert(`本機儲存初始化失敗：${err.message}`);
  }
  await acquireWakeLock();
  $('startBar').classList.add('hidden');
  $('controls').classList.remove('hidden');
  setStatus(`場次 ${session.sessionId} 已開啟，1 Hz 採集中`);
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
        store.putSample(missedRow).catch(() => {});
      }
      nextSlot = curSlot;
    }

    const slot = nextSlot++;
    const res = simMode ? simRead(nowMono - activeSession.originMono) : await usb.queryOnce(400);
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
      raw257: res.status === 'ok' ? res.raw257 : null,
      tempC: res.status === 'ok' ? res.tempC : null,
      rttMs: res.rttMs,
      batteryPct: bat.pct,
      powered: bat.powered
    };
    samples.push(row);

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
      setAlert(`警告：第 ${slot} 秒本機寫入失敗 (${err.message})`);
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
    setStatus('操作未生效（狀態不符或長按時間不足）');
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

  if (type === 'drop') {
    snapshotReferenceCurve();
  }
  paintUi();
  drawCurve();

  if (type === 'end') {
    await finalizeSession();
  }
  return true;
}

function snapshotReferenceCurve() {
  if (!roast.events.length || !samples.length) return;
  const batches = extractBatches(roast.events);
  const last = batches[batches.length - 1];
  if (!last || !last.charge || !last.drop) return;
  const start = last.charge.press_ms;
  const end = last.drop.press_ms;
  refCurve = samples
    .filter((s) => s.status === 'ok' && s.tMs >= start && s.tMs <= end)
    .map((s) => ({ relSec: (s.tMs - start) / 1000, tempC: s.tempC }));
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
      setStatus('已滑出取消');
    }
  });

  button.addEventListener('pointerup', (e) => {
    if (downMono < 0) return;
    const pressMono = downMono;
    const confirmMono = performance.now();
    cancel();
    if (confirmMono - pressMono < HOLD_MS) {
      setStatus('請按住滿 0.9 秒再放開');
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
  setStatus(`場次 ${closingMeta.sessionId} 已封存本機（${batches.length} 鍋），嘗試自動上傳 Google Drive…`);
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
    setStatus(`本機已封存 ${pending.length} 場（尚未設定 Google Drive 連動，請到「設定」填寫）`);
    return;
  }
  if (!navigator.onLine) {
    setStatus(`目前離線，${pending.length} 場已安全保存在本機，連上 Wi-Fi 將自動上傳`);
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
    setStatus(`已全部上傳至 Google Drive（${okCount} 場）`);
  } else {
    setStatus(`已上傳 ${okCount}/${pending.length} 場，未完成項目保留在本機佇列`);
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
    subEl.textContent = latest.rttMs !== null ? `即時有效 · RTT ${latest.rttMs} ms` : '即時有效';
  } else {
    btEl.innerHTML = `---.-<span class="unit">°C</span>`;
    btEl.classList.add('stale');
    if (lastOkSample && session) {
      const ago = Math.max(1, Math.round((performance.now() - session.originMono - lastOkSample.tMs) / 1000));
      subEl.textContent = `缺測（上次 ${lastOkSample.tempC.toFixed(1)} °C，距今 ${ago} 秒）`;
    } else {
      subEl.textContent = '尚未收到有效讀值';
    }
  }

  const ror = computeOlsRor(samples, 30000);
  $('rorVal').textContent = (latest && latest.status === 'ok' && ror !== null) ? ror.toFixed(1) : '--.-';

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
    coach.textContent = '按「開始新場次」或先連 EL600 即可開始記錄';
  } else if (roast.live) {
    const dev = computeDevelopment(roast.chargeMs, roast.crackMs, nowRelMs);
    if (dev) {
      coach.textContent = `發展 ${fmtClock(dev.devSec)}｜發展比 ${dev.dtrPct.toFixed(1)}%（18%→${fmtClock(dev.eta18Sec)} · 20%→${fmtClock(dev.eta20Sec)}）`;
    } else {
      const tp = findTurningPoint(samples, roast.chargeMs);
      if (tp) {
        coach.textContent = `回溫點 ${tp.tempC.toFixed(1)} °C @ ${fmtClock(tp.elapsedSec)}${roast.yellowMs ? ' · 已轉黃' : ''}`;
      } else {
        coach.textContent = `第 ${roast.batch} 鍋烘焙中 · 等待回溫點`;
      }
    }
  } else if (roast.lastDropMs !== null) {
    const gap = Math.round((nowRelMs - roast.lastDropMs) / 1000);
    coach.textContent = `已完成 ${roast.batch} 鍋 · 距下豆 ${fmtClock(gap)} · 核對下一袋後長按「已入豆」`;
  } else {
    coach.textContent = '預熱中 · 核對豆款與克數後，入豆當下長按「已入豆」';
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
  $('btnUndo').disabled = !canUndo;
  $('btnUndo').textContent = canUndo ? `撤回 (${Math.ceil(undoLeftMs / 1000)}s)` : '撤回';

  const dropUndoActive = roast.lastEvent && roast.lastEvent.event === 'drop' && undoLeftMs >= 0;
  $('btnEnd').disabled = !active || roast.live || dropUndoActive;
}

function drawCurve() {
  const canvas = $('curveCanvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal grid at 100 / 150 / 200 °C
  ctx.strokeStyle = '#1b352a';
  ctx.lineWidth = 1;
  const minT = 20;
  const maxT = 240;
  const yOf = (t) => h - ((Math.max(minT, Math.min(maxT, t)) - minT) / (maxT - minT)) * (h - 14) - 7;
  for (const temp of [100, 150, 200]) {
    const y = yOf(temp);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    ctx.fillStyle = '#5e7e6e';
    ctx.font = '11px monospace';
    ctx.fillText(`${temp}°`, 4, y - 3);
  }

  // Visible window: active batch (from charge) or last 600s
  const startMs = (roast.live && roast.chargeMs !== null)
    ? roast.chargeMs
    : (samples.length ? Math.max(0, samples[samples.length - 1].tMs - 600000) : 0);
  const endMs = samples.length ? Math.max(startMs + 120000, samples[samples.length - 1].tMs) : startMs + 120000;
  const xOf = (ms) => ((ms - startMs) / (endMs - startMs)) * (w - 16) + 8;

  // Optional ghost reference curve from previous batch
  if (roast.live && refCurve && refCurve.length > 1) {
    ctx.strokeStyle = 'rgba(106, 169, 255, 0.45)';
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    refCurve.forEach((p, idx) => {
      const x = xOf(startMs + p.relSec * 1000);
      const y = yOf(p.tempC);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Live BT line (strictly broken across any gap)
  ctx.strokeStyle = '#3ecf8e';
  ctx.lineWidth = 3;
  ctx.beginPath();
  let penDown = false;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.tMs < startMs) continue;
    if (s.status !== 'ok' || s.tempC === null) {
      penDown = false;
      continue;
    }
    const x = xOf(s.tMs);
    const y = yOf(s.tempC);
    if (!penDown) { ctx.moveTo(x, y); penDown = true; }
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // Event markers
  for (const ev of roast.events) {
    if (ev.press_ms < startMs || ev.press_ms > endMs) continue;
    if (!['charge', 'yellow', 'crack', 'drop'].includes(ev.event)) continue;
    const x = xOf(ev.press_ms);
    ctx.strokeStyle = ev.event === 'crack' ? '#ffca74' : '#80c4a8';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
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

  usb = new El600UsbClient({
    onStatus: () => updateUsbPill(),
    onDisconnect: (reason) => {
      updateUsbPill();
      setStatus(`USB 中斷（${reason}），計時與按鍵照常運作`);
    }
  });

  // Bind UI actions
  $('btnConnect').onclick = handleConnectClick;
  $('btnStartSession').onclick = startSession;
  $('btnYellow').onclick = () => recordHumanEvent('yellow', { pressMono: performance.now(), confirmMono: performance.now() });
  $('btnCrack').onclick = () => recordHumanEvent('crack', { pressMono: performance.now(), confirmMono: performance.now() });
  $('btnUndo').onclick = () => recordHumanEvent('undo', { pressMono: performance.now(), confirmMono: performance.now() });
  bindLongPress($('btnCharge'), 'charge');
  bindLongPress($('btnDrop'), 'drop');
  bindLongPress($('btnEnd'), 'end');

  $('btnNotchToggle').onclick = () => $('notchPanel').classList.toggle('hidden');
  document.querySelectorAll('.notch-btn').forEach((btn) => {
    btn.onclick = () => {
      if (!session) { setStatus('請先開始場次再記錄火力／風門'); return; }
      const kind = btn.dataset.kind;
      const val = Number(btn.dataset.val);
      document.querySelectorAll(`.notch-btn[data-kind="${kind}"]`).forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      recordHumanEvent(kind, { pressMono: performance.now(), confirmMono: performance.now(), value: val });
    };
  });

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
      nextSlot = prevSamples.length ? prevSamples[prevSamples.length - 1].slot + 1 : 0;
      savedSlot = nextSlot - 1;
      $('startBar').classList.add('hidden');
      $('controls').classList.remove('hidden');
      setStatus(`已接續前次未結束場次 ${prev.sessionId}（已讀回 ${prevSamples.length} 秒資料）`);
      scheduleNextTick();
    }
  }

  await renderOutbox();
  await refreshCatalogSilent();
  paintUi();
  drawCurve();
}

boot();
