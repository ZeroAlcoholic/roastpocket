// 取樣統計：每個秒槽記一筆狀態，算有效數與最長連續缺測。
// 「缺測」＝任何非 ok 的槽，包含逾時、錯包、例外、無裝置、錯過的槽。

// 斷線前 30 秒內有效讀值的升溫率（°C/分）；用來對照斷線是否集中在加熱中。
function rateBefore(rows, idx) {
  const end = rows[idx].t_ms;
  const pts = rows
    .slice(0, idx)
    .filter((r) => r.status === 'ok' && end - r.t_ms <= 30000);
  if (pts.length < 2) return null;
  const a = pts[0];
  const b = pts[pts.length - 1];
  const min = (b.t_ms - a.t_ms) / 60000;
  return min > 0 ? Math.round(((b.temp_c - a.temp_c) / min) * 10) / 10 : null;
}

// 由逐秒紀錄產生測試摘要；斷線與重連都從 note 列辨認。
export function summarize(rows) {
  const st = new Stats();
  for (const r of rows) if (r.slot !== '') st.add(r.status);
  const disconnects = [];
  const reconnects = [];
  rows.forEach((r, i) => {
    if (r.status !== 'note') return;
    if (r.note.startsWith('斷線')) {
      disconnects.push({ at_s: Math.round(r.t_ms / 100) / 10, cause: r.note, rate_c_per_min_before: rateBefore(rows, i) });
    } else if (r.note.startsWith('重新連線')) {
      reconnects.push({ at_s: Math.round(r.t_ms / 100) / 10, note: r.note });
    }
  });
  const batt = rows.filter((r) => r.battery_pct !== '');
  return {
    slots: st.total,
    ok: st.ok,
    maxGapSeconds: st.maxGap,
    byStatus: st.byStatus,
    verdict: st.verdict(),
    disconnects,
    reconnects,
    batteryStart: batt.length ? batt[0].battery_pct : null,
    batteryEnd: batt.length ? batt[batt.length - 1].battery_pct : null,
  };
}

// 計時器可能比預定時刻早不到 1 ms 觸發，floor 後仍是上一槽：回傳 null 表示「還沒到，重排」，
// 否則同一槽會被記兩次，有效數與總數都灌水。
export function slotAt(nowMs, t0Ms, lastSlot) {
  const slot = Math.floor((nowMs - t0Ms) / 1000);
  return slot <= lastSlot ? null : slot;
}

export class Stats {
  constructor() {
    this.total = 0;
    this.ok = 0;
    this.byStatus = {};
    this.curGap = 0;
    this.maxGap = 0;
  }

  add(status) {
    this.total++;
    this.byStatus[status] = (this.byStatus[status] || 0) + 1;
    if (status === 'ok') {
      this.ok++;
      this.curGap = 0;
    } else {
      this.curGap++;
      if (this.curGap > this.maxGap) this.maxGap = this.curGap;
    }
  }

  // T3：600 槽至少 599 有效，最長缺口 ≤ 2 秒（比例換算到任意槽數）。
  verdict() {
    if (this.total === 0) return '尚無資料';
    const ratio = this.ok / this.total;
    const pass = ratio >= 599 / 600 && this.maxGap <= 2;
    return pass ? '合格' : '不合格';
  }
}
