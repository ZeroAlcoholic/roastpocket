"""分析 webtest 匯出的逐秒 CSV，印出可貼進報告的統計。

用法：python webtest/analyze.py <run.csv> [更多 csv ...]
只讀檔，不改檔。
"""
import csv
import statistics
import sys
from collections import Counter
from pathlib import Path


def load(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def pct(sorted_vals, p):
    return sorted_vals[min(len(sorted_vals) - 1, int(p * len(sorted_vals)))]


def ror_endpoint(ts, temps, i, win_s):
    """頭尾相減：窗內第一點與最後一點的溫差換算成每分鐘。"""
    j = i
    while j > 0 and ts[i] - ts[j - 1] <= win_s:
        j -= 1
    if ts[i] - ts[j] < win_s * 0.9:
        return None
    return (temps[i] - temps[j]) / (ts[i] - ts[j]) * 60


def ror_lsq(ts, temps, i, win_s):
    """最小平方法：窗內所有點擬合直線的斜率。"""
    j = i
    while j > 0 and ts[i] - ts[j - 1] <= win_s:
        j -= 1
    if ts[i] - ts[j] < win_s * 0.9:
        return None
    xs, ys = ts[j : i + 1], temps[j : i + 1]
    mx, my = statistics.fmean(xs), statistics.fmean(ys)
    den = sum((x - mx) ** 2 for x in xs)
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den * 60


def jitter(series):
    """相鄰兩秒升溫率的變化量標準差：越小代表曲線越平穩。"""
    vals = [v for v in series if v is not None]
    diffs = [b - a for a, b in zip(vals, vals[1:])]
    return statistics.pstdev(diffs) if len(diffs) > 1 else float("nan")


def analyze(path):
    rows = load(path)
    raw_slots = [r for r in rows if r["slot"] != ""]
    seen, slots = set(), []
    for r in raw_slots:  # 舊版程式偶有同一秒記兩次：只留第一筆，統計才不灌水
        if r["slot"] not in seen:
            seen.add(r["slot"])
            slots.append(r)
    notes = [r for r in rows if r["status"] == "note"]
    ok = [r for r in slots if r["status"] == "ok"]
    print(f"=== {Path(path).name}")
    print(f"原始逐秒列 {len(raw_slots)}｜去重後 {len(slots)}｜有效 {len(ok)}｜狀態 {dict(Counter(r['status'] for r in slots))}")
    gap = cur = 0
    for r in slots:
        cur = 0 if r["status"] == "ok" else cur + 1
        gap = max(gap, cur)
    print(f"最長連續缺測 {gap} 秒")
    slot_ids = [r["slot"] for r in raw_slots]
    dup = [s for s, c in Counter(slot_ids).items() if c > 1]
    print(f"重複秒槽 {len(dup)} 個 {dup[:10]}")
    for n in notes:
        print(f"  事件 t={int(n['t_ms']) / 1000:.1f}s {n['note']}")
    if len(ok) < 2:
        return
    rtt = sorted(int(r["rtt_ms"]) for r in ok)
    print(f"回應 ms：p50 {pct(rtt, .5)}｜p95 {pct(rtt, .95)}｜max {rtt[-1]}")
    ts = [int(r["t_ms"]) / 1000 for r in ok]
    temps = [float(r["temp_c"]) for r in ok]
    iv = [round((b - a) * 1000) for a, b in zip(ts, ts[1:])]
    print(f"相鄰有效樣本間隔 ms：min {min(iv)}｜max {max(iv)}")
    print(f"溫度 {temps[0]} → {temps[-1]}（min {min(temps)}，max {max(temps)}）")
    steps = Counter(round(b - a, 1) for a, b in zip(temps, temps[1:]))
    print(f"每秒溫差分布 {dict(sorted(steps.items()))}")
    batt = [r["battery_pct"] for r in rows if r["battery_pct"] != ""]
    if batt:
        print(f"電量 {batt[0]}% → {batt[-1]}%")
    ep = [ror_endpoint(ts, temps, i, 30) for i in range(len(ts))]
    ls = [ror_lsq(ts, temps, i, 30) for i in range(len(ts))]
    print(f"30 秒升溫率逐秒跳動（標準差，°C/分）：頭尾相減 {jitter(ep):.3f}｜最小平方 {jitter(ls):.3f}")
    print("時間 s｜溫度｜升溫率 頭尾相減｜升溫率 最小平方")
    for i in range(30, len(ts), 15):
        f = lambda v: "   n/a" if v is None else f"{v:6.2f}"
        print(f"  {ts[i]:6.1f}｜{temps[i]:6.1f}｜{f(ep[i])}｜{f(ls[i])}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("用法：python analyze.py <run.csv> [...]")
    for p in sys.argv[1:]:
        analyze(p)
