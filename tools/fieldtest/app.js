import { READ_TEMP, parseReply } from './modbus.js';
import { CH340 } from './ch340.js';
import { Stats, slotAt, summarize } from './stats.js';
import { withTimeout, isCh340, describe, openCh340, closeQuietly, awaitReply } from './usb.js';

const BAUD = 19200;
const QUICK_SECONDS = 120;
const UPLOAD_EVERY_MS = 5 * 60 * 1000;
const REPLY_TIMEOUT_MS = 400;
const WRITE_TIMEOUT_MS = 300;
const WRITE_FAILS_BEFORE_LOST = 3;
const SAVE_KEY = 'el600-webtest-rows';
const PREV_KEY = 'el600-webtest-prev';
const UNSENT_KEY = 'el600-webtest-unsent';
const $ = (id) => document.getElementById(id);

const S = {
  dev: null, inEp: 0, outEp: 0, rx: [], gen: 0,
  running: false, finished: false, t0: 0, slot: -1, timer: 0,
  rows: [], stats: new Stats(),
  lastOk: null, battery: null, wake: null, lostAt: null,
  writeFails: 0, pollTimer: 0, info: {}, attaching: false, rxAt: 0, limit: QUICK_SECONDS, uploadTimer: 0,
};

// ---------- 紀錄 ----------
function log(msg) {
  const t = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  $('log').textContent = `${t} ${msg}\n` + $('log').textContent.slice(0, 4000);
}

const battPct = () => (S.battery ? Math.round(S.battery.level * 100) : '');
const nowS = () => (performance.now() - S.t0) / 1000;

function addRow(slot, status, extra = {}) {
  S.rows.push({
    slot,
    t_ms: Math.round(performance.now() - S.t0),
    wall: new Date().toISOString(),
    status,
    raw257: extra.raw ?? '',
    temp_c: extra.tempC ?? '',
    rtt_ms: extra.rtt ?? '',
    reason: extra.reason ?? '',
    battery_pct: battPct(),
    note: extra.note ?? '',
  });
  if (slot !== '') S.stats.add(status);
}

function note(text) {
  log(text);
  if (S.running) addRow('', 'note', { note: text });
}

// ---------- 連線與斷線 ----------
// 同一時間只允許一個連線流程；輪詢、connect 事件、手動按鈕可能同時觸發，第二個會關掉第一個正在開的裝置。
async function attach(dev, how) {
  if (S.attaching || S.dev) return;
  S.attaching = true;
  let eps;
  try {
    eps = await openCh340(dev, BAUD, log);
  } finally {
    S.attaching = false;
  }
  S.dev = dev;
  S.inEp = eps.inEp;
  S.outEp = eps.outEp;
  S.rx = [];
  S.writeFails = 0;
  const gen = ++S.gen;
  readerLoop(gen);
  S.info = { ...describe(dev), chrome: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || '' };
  $('devinfo').textContent = `${S.info.product}｜${S.info.serial ? '序號 ' + S.info.serial : '無序號'}`;
  if (S.lostAt !== null) {
    note(`重新連線（${how}），距斷線 ${((performance.now() - S.lostAt) / 1000).toFixed(1)} 秒`);
    S.lostAt = null;
  } else {
    note(`已連線 CH340｜${S.info.serial ? '序號 ' + S.info.serial : '無序號'}｜${S.info.product}`);
  }
  stopPolling();
  $('reconnect').hidden = true;
}

// 背景接收：一直掛一個 transferIn；出錯即視為斷線，不默默改成每秒逾時。
async function readerLoop(gen) {
  while (S.dev && S.gen === gen) {
    try {
      const r = await S.dev.transferIn(S.inEp, 64);
      if (S.gen !== gen) return;
      if (r.status === 'ok' && r.data) {
        for (const b of new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)) S.rx.push(b);
        S.rxAt = performance.now();
      } else if (r.status === 'stall') {
        await S.dev.clearHalt('in', S.inEp);
      }
    } catch (e) {
      if (S.gen === gen) lostDevice(`讀取端錯誤 ${e.message}`);
      return;
    }
  }
}

function lostDevice(cause) {
  if (!S.dev) return;
  const dev = S.dev;
  S.gen++;
  S.dev = null;
  S.lostAt = performance.now();
  note(`斷線：${cause}`);
  closeQuietly(dev);
  $('reconnect').hidden = false;
  if (!S.running) return;
  saveNow();
  sendToPc('partial', true);
  startPolling();
}

// 斷線後每秒查一次已授權裝置：裝置有序號、或只是通訊卡住而未真的拔除時，可不經人手自動接回。
function startPolling() {
  stopPolling();
  S.pollTimer = setInterval(async () => {
    if (S.dev || !S.running) return stopPolling();
    const list = (await navigator.usb.getDevices()).filter(isCh340);
    if (!list.length) return;
    try {
      await attach(list[0], '自動');
    } catch (e) {
      log(`自動重連失敗：${e.message}`);
    }
  }, 1000);
}

function stopPolling() {
  clearInterval(S.pollTimer);
  S.pollTimer = 0;
}

async function pickAndAttach(how) {
  const dev = await navigator.usb.requestDevice({ filters: [CH340] });
  await attach(dev, how);
}

// ---------- 2 分鐘測試流程 ----------
function resetRun() {
  S.rows = [];
  S.stats = new Stats();
  S.lastOk = null;
  S.lostAt = null;
  S.finished = false;
  $('verdict').textContent = '';
  $('verdict').className = '';
}

async function startTest(limit) {
  if (S.running) return;
  S.limit = limit;
  keepUnsent();
  resetRun();
  try {
    if (!S.dev) {
      const known = (await navigator.usb.getDevices()).filter(isCh340);
      if (known.length) await attach(known[0], '已授權');
      else await pickAndAttach('手動');
    }
  } catch (e) {
    setStatus(`連不上：${e.message}`);
    log(`連線失敗：${e.message}`);
    return;
  }
  localStorage.setItem(UNSENT_KEY, '1');
  S.running = true;
  S.t0 = performance.now();
  S.slot = -1;
  note(`開始${limit ? ` ${limit} 秒測試` : '整場記錄'}｜${S.info.serial ? '序號 ' + S.info.serial : '無序號'}｜${S.info.chrome}`);
  $('start').disabled = true;
  $('full').disabled = true;
  $('stop').hidden = false;
  if (!limit) S.uploadTimer = setInterval(() => sendToPc('partial', true), UPLOAD_EVERY_MS);
  keepAwake();
  scheduleNext();
}

function finishTest(reason) {
  if (!S.running) return;
  note(`測試結束：${reason}`);
  S.running = false;
  S.finished = true;
  clearTimeout(S.timer);
  clearInterval(S.uploadTimer);
  stopPolling();
  saveNow();
  $('start').disabled = false;
  $('full').disabled = false;
  $('stop').hidden = true;
  render();
  showVerdict();
  sendToPc('final', false);
}

function scheduleNext() {
  const next = S.t0 + (S.slot + 1) * 1000;
  S.timer = setTimeout(tick, Math.max(0, next - performance.now()) + 2);
}

async function tick() {
  if (!S.running) return;
  const slot = slotAt(performance.now(), S.t0, S.slot);
  if (slot === null) return scheduleNext();
  if (S.limit && slot >= S.limit) return finishTest('時間到');
  for (let s = S.slot + 1; s < slot; s++) addRow(s, 'missed'); // 錯過的槽不追發
  S.slot = slot;
  try {
    if (S.dev) await readOnce(slot);
    else addRow(slot, 'no_device');
    render();
  } catch (e) {
    addRow(slot, 'error', { reason: e.message });
    setStatus(`程式錯誤：${e.message}（取樣繼續）`);
  } finally {
    if (S.running) scheduleNext();
  }
}

async function readOnce(slot) {
  S.rx = []; // 丟掉上一槽的殘包
  const t1 = performance.now();
  try {
    const w = await withTimeout(S.dev.transferOut(S.outEp, READ_TEMP), WRITE_TIMEOUT_MS, '送出');
    if (w.status !== 'ok') throw new Error(`送出狀態 ${w.status}`);
    S.writeFails = 0;
  } catch (e) {
    S.writeFails++;
    addRow(slot, 'write_fail', { reason: e.message });
    if (S.writeFails >= WRITE_FAILS_BEFORE_LOST) lostDevice(`連續 ${S.writeFails} 次送不出去（${e.message}）`);
    return;
  }
  const res = await awaitReply(() => S.rx, t1, REPLY_TIMEOUT_MS, () => performance.now(), (ms) => new Promise((r) => setTimeout(r, ms)));
  // 回應時間用最後一個位元組實際抵達的時刻，不受輪詢間隔影響。
  const rtt = Math.round((res.status === 'incomplete' ? performance.now() : S.rxAt) - t1);
  if (res.status === 'incomplete') return addRow(slot, 'timeout', { rtt, reason: `bytes=${S.rx.length}` });
  if (res.status === 'ok') {
    S.lastOk = { t: performance.now(), temp: res.tempC };
    return addRow(slot, 'ok', { raw: res.raw, tempC: res.tempC, rtt });
  }
  if (res.status === 'exception') return addRow(slot, 'exception', { rtt, reason: `code=${res.code}` });
  return addRow(slot, 'bad', { rtt, reason: res.reason });
}

// ---------- 畫面 ----------
const setStatus = (t) => { $('status').textContent = t; };

function render() {
  const last = S.rows.filter((r) => r.slot !== '').at(-1);
  if (last && last.status === 'ok') {
    $('temp').textContent = last.temp_c.toFixed(1);
    $('temp').classList.remove('stale');
    setStatus('讀取中');
  } else {
    $('temp').textContent = '--.-';
    $('temp').classList.add('stale');
    const age = S.lastOk ? `｜最後有效 ${S.lastOk.temp.toFixed(1)}°C，${Math.round((performance.now() - S.lastOk.t) / 1000)} 秒前` : '';
    if (S.running) setStatus(S.dev ? `沒有有效讀值（${last ? last.status : ''}）${age}` : `斷線中，正在自動找裝置${age}`);
  }
  const sec = Math.floor(nowS());
  const clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  $('elapsed').textContent = !S.running ? (S.finished ? '記錄完成' : '') : S.limit ? `剩 ${Math.max(0, S.limit - sec)} 秒` : `整場記錄 ${clock}`;
  const st = S.stats;
  $('stats').textContent = `已測 ${st.total} 秒｜有效 ${st.ok}｜最長缺口 ${st.maxGap} 秒｜斷線 ${S.rows.filter((r) => r.note.startsWith('斷線')).length} 次｜電量 ${battPct()}%`;
}

function showVerdict() {
  const s = summarize(S.rows);
  // 與報告 T7 一致：合格只看有效比例與最長缺口；斷線造成的缺測已計入，斷線次數另列。
  const pass = s.verdict === '合格';
  const lines = [pass ? `✅ 合格：${s.slots} 秒每秒都讀到` : '❌ 不合格'];
  if (s.batteryStart !== null && s.slots >= 900) {
    lines.push(`耗電 ${s.batteryStart}% → ${s.batteryEnd}%，約每小時 ${(((s.batteryStart - s.batteryEnd) * 3600) / s.slots).toFixed(1)}%`);
  }
  lines.push(`斷線 ${s.disconnects.length} 次`);
  if (s.disconnects.length) {
    for (const d of s.disconnects) {
      const heat = d.rate_c_per_min_before === null ? '' : `，斷線前升溫 ${d.rate_c_per_min_before}°C/分`;
      lines.push(`第 ${d.at_s} 秒斷線${heat}`);
    }
  }
  if (s.ok !== s.slots) lines.push(`有效 ${s.ok}/${s.slots} 秒，最長缺口 ${s.maxGapSeconds} 秒`);
  $('verdict').textContent = lines.join('\n');
  $('verdict').className = pass ? 'pass' : 'fail';
}

// ---------- 螢幕常亮與可見性 ----------
async function keepAwake() {
  if (!('wakeLock' in navigator) || S.wake) return;
  try {
    S.wake = await navigator.wakeLock.request('screen');
    S.wake.addEventListener('release', () => { S.wake = null; });
  } catch (e) {
    log(`螢幕常亮失敗：${e.message}`);
  }
}

// 驗證 V2：實體鍵（音量、相機快門）是否送得進網頁。收到就記一列，收不到就什麼都不會出現。
document.addEventListener('keydown', (e) => {
  note(`按鍵 key=${e.key} code=${e.code} keyCode=${e.keyCode}${e.repeat ? ' 連發' : ''}`);
});

document.addEventListener('visibilitychange', () => {
  note(`畫面${document.visibilityState === 'visible' ? '回到前景' : '轉入背景'}`);
  if (document.visibilityState === 'visible') keepAwake();
});

// ---------- 保存與傳送 ----------
const COLS = ['slot', 't_ms', 'wall', 'status', 'raw257', 'temp_c', 'rtt_ms', 'reason', 'battery_pct', 'note'];

function toCsv(rows) {
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v);
  return [COLS.join(','), ...rows.map((r) => COLS.map((c) => esc(r[c])).join(','))].join('\n');
}

function saveNow() {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(S.rows));
  } catch (e) {
    log(`暫存失敗：${e.message}`);
    setStatus(`手機暫存已滿或失敗：${e.message}｜資料仍靠每 5 分鐘傳電腦`);
  }
}

// 開新記錄前，若上一場還沒成功傳到電腦，先把它移到「上次的資料」，不讓新記錄覆寫。
function keepUnsent() {
  const cur = localStorage.getItem(SAVE_KEY);
  if (cur && localStorage.getItem(UNSENT_KEY)) {
    localStorage.setItem(PREV_KEY, cur);
    log('上一場尚未傳到電腦，已保留為「上次的資料」');
  }
  localStorage.removeItem(SAVE_KEY);
}
setInterval(() => { if (S.running) saveNow(); }, 15000);

async function postFile(name, text) {
  const r = await fetch(`/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body: text });
  if (!r.ok) throw new Error(`${name}：HTTP ${r.status}`);
}

// quiet＝斷線時的中途備份：失敗只記紀錄，不蓋掉狀態列。
async function sendToPc(tag, quiet) {
  const summary = { ...summarize(S.rows), device: S.info, limitSeconds: S.limit };
  const jobs = [
    [`${tag}-run.csv`, toCsv(S.rows)],
    [`${tag}-summary.json`, JSON.stringify(summary, null, 2)],
    [`${tag}-log.txt`, $('log').textContent],
  ];
  try {
    for (const [name, text] of jobs) await postFile(name, text);
    if (tag === 'final') localStorage.removeItem(UNSENT_KEY);
    log(`已傳到電腦（${tag}）`);
    if (!quiet) setStatus('已自動傳到電腦');
  } catch (e) {
    log(`傳到電腦失敗：${e.message}`);
    if (!quiet) setStatus(`自動傳送失敗：${e.message}｜確認 Wi-Fi 後按「重傳」`);
    $('resend').hidden = false;
  }
}

// ---------- 啟動 ----------
async function boot() {
  if (!('usb' in navigator)) {
    const why = window.isSecureContext
      ? '這個網址已被當成安全網址，但瀏覽器仍沒有 USB 功能'
      : `Chrome 沒把這個網址當成安全網址。chrome://flags 那一格要填的正是：${location.origin}`;
    setStatus(`無法使用 USB：${why}`);
    $('start').disabled = true;
    $('full').disabled = true;
    return;
  }
  if (navigator.getBattery) S.battery = await navigator.getBattery();
  const saved = localStorage.getItem(SAVE_KEY);
  if (saved) {
    localStorage.setItem(PREV_KEY, saved);
    localStorage.removeItem(SAVE_KEY);
  }
  navigator.usb.addEventListener('disconnect', (e) => {
    if (S.dev && e.device === S.dev) lostDevice('Android 回報 USB 裝置消失');
  });
  navigator.usb.addEventListener('connect', async (e) => {
    note(`Android 回報 USB 裝置插入 ${describe(e.device).id}`);
    if (!S.dev && S.running && isCh340(e.device)) {
      try { await attach(e.device, '自動'); } catch (err) { log(`自動重連失敗：${err.message}`); }
    }
  });
  setStatus('快測按綠鈕；正常烘豆時按藍鈕整場記錄');
  render();
}

$('start').onclick = () => startTest(QUICK_SECONDS);
$('full').onclick = () => startTest(0);
$('stop').onclick = () => finishTest('手動結束');
$('reconnect').onclick = async () => {
  try {
    await pickAndAttach('手動');
  } catch (e) {
    log(`手動重連失敗：${e.message}`);
    setStatus(`清單裡沒有裝置：拔掉 OTG 線再插回，按 Sony「偵測 USB 裝置」，再按一次「重新連線」`);
  }
};
$('resend').onclick = () => sendToPc('final', false);
$('sendprev').onclick = async () => {
  const prev = localStorage.getItem(PREV_KEY);
  if (!prev) return setStatus('沒有上次的資料');
  try {
    await postFile('previous-run.csv', toCsv(JSON.parse(prev)));
    setStatus('上次的資料已傳到電腦');
  } catch (e) {
    setStatus(`傳送失敗：${e.message}`);
  }
};
for (const b of document.querySelectorAll('[data-mark]')) {
  b.onclick = () => note(`標記：${b.dataset.mark}`);
}
boot().catch((e) => setStatus(`啟動錯誤：${e.message}`));
