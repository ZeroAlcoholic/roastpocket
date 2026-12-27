// Heads-up text: what the top bar, the temperature block, the timer and the coach line say.
// Pure functions of state, so every wording rule is testable without a browser; app.js
// only writes the results into the page.

export function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// Save indicator. A healthy save is a quiet dot; only a save that falls behind the
// sampling clock gets words, because that is the one case the roaster must act on.
// lagSec = seconds between the newest sample slot and the newest stored slot.
export function saveState({ active, savedSlot, nextSlot }) {
  if (!active) return { text: '', level: 'idle' };
  if (savedSlot < 0) return nextSlot > 3 ? { text: `存檔落後 ${nextSlot} 秒`, level: 'warn' } : { text: '', level: 'ok' };
  const lagSec = Math.max(0, nextSlot - 1 - savedSlot);
  if (lagSec > 3) return { text: `存檔落後 ${lagSec} 秒`, level: 'warn' };
  return { text: '', level: 'ok' };
}

// Wall clock for the top bar: full screen hides the phone's own.
export function clockText(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Line under the big temperature: missing-reading age when stale; after first crack the
// time since it (the coach line is hidden while roasting, the phase bar is too narrow
// right after the crack). Outdoor air is in the top bar.
// fcApprox: first crack not tapped, counted from its estimate (≈; a tap corrects it).
// riseC: how far the temperature has moved since first crack. Development is read as time
// and as this rise together: the same time with twice the rise is a different roast.
export function heroSubline({ latestOk, lastOk, nowSec, sinceFcSec = null, fcApprox = false, riseC = null }) {
  if (latestOk) {
    if (sinceFcSec !== null) {
      const rise = typeof riseC === 'number' && Number.isFinite(riseC) ? ` ${riseC >= 0 ? '+' : '−'}${Math.abs(riseC).toFixed(1)}°` : '';
      return `一爆後${fcApprox ? '≈' : ''} ${fmtClock(sinceFcSec)}${rise}`;
    }
    return '';
  }
  if (lastOk) {
    const ago = Math.max(1, Math.round(nowSec - lastOk.tSec));
    return `缺測 ${ago} 秒 · 上次 ${lastOk.tempC.toFixed(1)}°`;
  }
  return '等待讀值';
}

// Timer label + value. During a batch the clock counts from CHARGE; between batches from
// the last DROP; before the first batch from session start.
export function timerState({ active, live, batch, nowMs, chargeMs, lastDropMs }) {
  if (!active) return { label: '時間', value: '00:00' };
  if (live && chargeMs !== null) return { label: `第 ${batch} 鍋`, value: fmtClock((nowMs - chargeMs) / 1000) };
  if (batch > 0) return { label: '下豆後', value: fmtClock((nowMs - (lastDropMs ?? 0)) / 1000) };
  return { label: '預熱', value: fmtClock(nowMs / 1000) };
}

// Coach line: the one next thing worth knowing. dev = computeDevelopment() result or null.
export function coachText({ active, live, batch, dev, tp, chargeMs, yellowMs }) {
  if (!active) return '連 EL600 後開場';
  if (live) {
    if (dev) return `一爆後 ${fmtClock(dev.devSec)} · ${dev.dtrPct.toFixed(1)}% · 20%→${fmtClock(dev.eta20Sec)}`;
    if (tp) return `回溫點 ${tp.tempC.toFixed(1)}° @ ${fmtClock((tp.tMs - chargeMs) / 1000)}${yellowMs ? ' · 已轉黃' : ''}`;
    return `第 ${batch} 鍋 · 等回溫點`;
  }
  return batch > 0 ? `第 ${batch} 鍋完成 · 點此看摘要` : '預熱中';
}
