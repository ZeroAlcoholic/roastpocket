import csv, glob, html, json, os

D = r"D:\Develop\coffee\el600-diagnostics"

# ---- temperature series from the two watch logs (1 Hz), de-duplicated by clock time
series = {}
for fn in sorted(glob.glob(os.path.join(D, "watch-*.csv"))):
    with open(fn, newline="") as f:
        for row in csv.DictReader(f):
            series[row["time"]] = int(row["r257"])
times = sorted(series)
def sec(t):
    h, m, s = map(int, t.split(":")); return h * 3600 + m * 60 + s
pts = [{"t": t, "s": sec(t) - sec(times[0]), "raw": series[t], "c": series[t] / 10} for t in times]
pts_ds = pts[::3] + ([pts[-1]] if (len(pts) - 1) % 3 else [])
tmax_pt = max(pts, key=lambda p: p["c"])

# ---- register snapshot (first row of the 100 s poll) and whether each one ever moved in any log
with open(os.path.join(D, "timeseries.csv"), newline="") as f:
    rows = list(csv.DictReader(f))
regs = [int(k[1:]) for k in rows[0] if k.startswith("r")]
snap = {r: int(rows[0][f"r{r}"]) for r in regs}
lo, hi = dict(snap), dict(snap)
allrows = rows[:]
for fn in glob.glob(os.path.join(D, "watch-*.csv")):
    with open(fn, newline="") as f:
        allrows += list(csv.DictReader(f))
for row in allrows:
    for r in regs:
        v = row.get(f"r{r}")
        if v not in (None, ""):
            lo[r], hi[r] = min(lo[r], int(v)), max(hi[r], int(v))

NOTE = {
    256: "推測：設定溫度 ×10（220.0°C）", 257: "溫度 PV ×10，已對面板校正", 258: "推測：輸出上限 ×10（100.0%）",
    261: "推測：溫度上限 ×10（230.0°C）", 262: "推測：溫度上限 ×10（230.0°C）", 263: "通訊緩衝區殘值，不可用",
    2: "推測：上限 230.0°C", 3: "推測：上限 230.0°C", 7: "推測：上限 230.0°C", 12: "推測：量程 300.0°C",
    33: "推測：輸出上限 100.0%", 35: "推測：設定溫度 220.0°C",
}
def reg_rows(keys):
    out = []
    for r in keys:
        if r == 257: beh, cls = f"變動 {lo[r]}–{hi[r]}", "live"
        elif r == 263: beh, cls = "每次讀取皆不同", "junk"
        else: beh, cls = ("不變" if lo[r] == hi[r] else f"變動 {lo[r]}–{hi[r]}"), ""
        val = "—" if r == 263 else snap[r]
        out.append(f'<tr class="{cls}"><td class="n">{r}</td><td class="m">0x{r:04X}</td><td class="n">{val}</td><td>{beh}</td><td>{html.escape(NOTE.get(r, ""))}</td></tr>')
    return "\n".join(out)

W, H, L, R, T, B = 920, 320, 52, 20, 18, 34
smax = pts[-1]["s"]; cmin, cmax = 20, 70
def X(s): return L + (W - L - R) * s / smax
def Y(c): return T + (H - T - B) * (1 - (c - cmin) / (cmax - cmin))
path = "M" + " L".join(f"{X(p['s']):.1f},{Y(p['c']):.1f}" for p in pts_ds)
ygrid = "".join(f'<line x1="{L}" x2="{W-R}" y1="{Y(c):.1f}" y2="{Y(c):.1f}" class="grid"/><text x="{L-8}" y="{Y(c)+4:.1f}" class="ax" text-anchor="end">{c}</text>' for c in range(20, 71, 10))
xt = [p for p in pts if p["t"].endswith(":00") and int(p["t"][3:5]) % 2 == 0]
xgrid = "".join(f'<text x="{X(p["s"]):.1f}" y="{H-12}" class="ax" text-anchor="middle">{p["t"][:5]}</text>' for p in xt)
end = pts[-1]

page = f"""<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rolltech EL600 USB 介面檢測報告</title>
<style>
:root{{--bg:#08110d;--panel:#0e1b15;--panel2:#12241c;--line:#1f3a2e;--text:#e4efe8;--mute:#8ea79a;--green:#3ecf8e;--green2:#1f8f5f;--blue:#6aa9ff;--brown:#c79a6b}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--text);font:15px/1.65 "Segoe UI","Microsoft JhengHei",sans-serif}}
main{{max-width:1000px;margin:0 auto;padding:36px 22px 80px}}
h1{{font-size:28px;margin:0 0 4px}}h2{{font-size:19px;margin:44px 0 12px;padding-bottom:8px;border-bottom:1px solid var(--line);color:var(--green)}}
h3{{font-size:15px;margin:22px 0 8px;color:var(--text)}}.sub{{color:var(--mute);margin:0 0 22px}}
.tiles{{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}}.tile{{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}}
.tile b{{display:block;font-size:30px;line-height:1.2;color:var(--green)}}.tile span{{color:var(--mute);font-size:13px}}
.box{{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 18px;margin:12px 0}}
.box.key{{border-left:3px solid var(--green)}}.box.warn{{border-left:3px solid var(--brown)}}
table{{width:100%;border-collapse:collapse;margin:8px 0 4px;font-size:14px}}th,td{{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}}
th{{color:var(--mute);font-weight:600;background:var(--panel2)}}td.n{{text-align:right;font-variant-numeric:tabular-nums}}td.m,code{{font-family:Consolas,monospace;font-size:13px}}
code{{background:var(--panel2);padding:1px 6px;border-radius:4px}}tr.live td{{background:#123524;font-weight:600}}tr.junk td{{color:var(--mute)}}
.scroll{{max-height:420px;overflow:auto;border:1px solid var(--line);border-radius:10px}}.scroll table{{margin:0}}.scroll th{{position:sticky;top:0}}
.chart{{position:relative;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 10px 6px}}
.chart h3{{margin:0 0 2px 10px}}.chart p{{margin:0 0 6px 10px;color:var(--mute);font-size:13px}}
svg{{display:block;width:100%;height:auto}}.grid{{stroke:var(--line);stroke-width:1}}.ax{{fill:var(--mute);font-size:12px}}.lbl{{fill:var(--text);font-size:12px}}
#tip{{position:absolute;pointer-events:none;background:#04100b;border:1px solid var(--green2);border-radius:6px;padding:6px 10px;font-size:13px;display:none;white-space:nowrap}}
ul{{margin:6px 0;padding-left:22px}}.tag{{color:var(--blue)}}footer{{margin-top:50px;color:var(--mute);font-size:13px}}
@media(max-width:760px){{.tiles{{grid-template-columns:repeat(2,1fr)}}}}
</style></head><body><main>
<h1>Rolltech EL600 USB 介面檢測報告</h1>
<p class="sub">實測日期 2026-12-14｜接線：烘豆機 USB-A → 電腦 COM3｜全程唯讀（Modbus FC03），未對控制器寫入任何值</p>

<div class="tiles">
<div class="tile"><b>1</b><span>可用的即時感測值（溫度）</span></div>
<div class="tile"><b>58</b><span>有回應的暫存器／65,536 個位址</span></div>
<div class="tile"><b>0</b><span>通訊失敗／48,258 筆查詢</span></div>
<div class="tile"><b>16.5 ms</b><span>單筆查詢延遲中位數</span></div>
</div>

<h2>1. 結論</h2>
<div class="box key"><ul>
<li>這台機器透過 USB <b>只提供一個即時感測值：溫度</b>，位於暫存器 257，原始值除以 10 為 °C。已對照機器面板確認。</li>
<li>沒有第二顆溫度，也沒有火力、風門的讀值。火力與風門是機械旋鈕，不經過控制器。</li>
<li>通訊規格：CH340 USB 轉序列、19200 8N1、Modbus RTU、站號 1、只支援讀暫存器（FC03）。</li>
<li>Artisan 5.0.0 已安裝並連線成功，畫面溫度與面板一致。</li>
<li>Artisan 官方內建的 Rolltech EL 設定少了「除以 10」，直接用會顯示成 10 倍；本專案的設定檔已修正。</li>
<li>電腦上的 CH340 驅動 3.9.2024.9 會讓 Artisan 無法直接開 COM3；目前以本機閘道程式解決。</li>
</ul></div>

<h2>2. 硬體與 USB 層</h2>
<table>
<tr><th style="width:28%">項目</th><th>實測值</th></tr>
<tr><td>USB 晶片</td><td>WCH CH340（VID <code>1A86</code>／PID <code>7523</code>，版本碼 <code>0254</code>，裝置字串 <code>USB2.0-Ser!</code>）</td></tr>
<tr><td>USB 類別</td><td>廠商自訂類別（Class FF／SubClass 01／Protocol 02），不是標準 CDC-ACM</td></tr>
<tr><td>晶片位置</td><td>烘豆機端；機器出來的是 USB-A 公頭</td></tr>
<tr><td>供電</td><td>由主機端（電腦或手機）供 5V</td></tr>
<tr><td>控制線</td><td>DTR／RTS 開或關都不影響通訊；CTS／DSR／RI／DCD 恆為作用中，無資訊</td></tr>
<tr><td>Windows 連接埠</td><td>COM3，裝置狀態正常</td></tr>
<tr><td>Windows 驅動</td><td>WCH CH341SER 3.9.2024.9（2024-09-16），今日 20:58 首次安裝</td></tr>
</table>

<h2>3. 序列層與協定層</h2>
<table>
<tr><th style="width:28%">項目</th><th>實測值</th></tr>
<tr><td>鮑率／格式</td><td><b>19200、8 資料位元、無同位、1 停止位元</b>，無流量控制</td></tr>
<tr><td>協定</td><td>Modbus RTU</td></tr>
<tr><td>站號</td><td>1</td></tr>
<tr><td>支援的功能碼</td><td>只有 FC03（讀保持暫存器）</td></tr>
<tr><td>單次最多讀取</td><td>參數區 16 個、狀態區 9 個；超過或跨區回例外碼 03</td></tr>
<tr><td>非法位址</td><td>40–63、73–255 回例外碼 03；265 以上回例外碼 02</td></tr>
<tr><td>異常封包</td><td>CRC 錯誤、站號不符、殘缺封包一律不回應；下一筆正常封包立即恢復</td></tr>
<tr><td>主動輸出</td><td>無，機器只回應查詢</td></tr>
</table>
<p>讀溫度的完整封包：送 <code>01 03 01 01 00 01 D4 36</code>，回 <code>01 03 02 00 E0 B9 CC</code>（0x00E0 = 224 → 22.4°C）。</p>

<h2>4. 檢測涵蓋範圍</h2>
<table>
<tr><th style="width:34%">檢測項目</th><th style="width:30%">範圍</th><th>結果</th></tr>
<tr><td>被動監聽</td><td>7 種鮑率，各 3.5 秒</td><td>全部 0 位元組</td></tr>
<tr><td>鮑率 × 同位</td><td>1200–115200 共 10 種 × 無／偶／奇 = 30 組</td><td>只有 19200 無同位有回應</td></tr>
<tr><td>站號</td><td>1–247 與廣播位址 0</td><td>只有站號 1 回應</td></tr>
<tr><td>暫存器位址</td><td>0–65535 逐一讀取</td><td>58 個有效，無隱藏區段</td></tr>
<tr><td>功能碼</td><td>1–127 中讀取類與保留碼共 100 個</td><td>只有 FC03 有效，其餘回例外碼 01</td></tr>
<tr><td>裝置識別</td><td>FC11、FC2B/0E 三種等級</td><td>不支援，控制器不提供型號或韌體版本</td></tr>
<tr><td>即時變動</td><td>冷機 100 秒（516 輪）+ 升溫 13 分鐘（每秒一輪）讀全部數值</td><td>只有暫存器 257 變動</td></tr>
</table>
<div class="box warn">刻意沒有送出的指令：寫入類功能碼（5、6、15、16、21、22、23）與廠商自訂範圍（65–72、100–110）。已決定這台機器永不寫入。</div>

<h2>5. 效能與穩定度</h2>
<table>
<tr><th style="width:34%">測試</th><th>次數</th><th>錯誤</th><th>速率</th><th>延遲（最小／中位／p95／最大）</th></tr>
<tr><td>單一暫存器連續讀取</td><td class="n">1,000</td><td class="n">0</td><td>52 次／秒</td><td>13.1／16.5／26.5／34.1 ms</td></tr>
<tr><td>8 個暫存器區塊（狀態區）</td><td class="n">300</td><td class="n">0</td><td>34 次／秒</td><td>21.6／29.4／34.4／38.8 ms</td></tr>
<tr><td>全部 49 個暫存器輪詢</td><td class="n">516 輪</td><td class="n">0</td><td>每輪 193 ms</td><td>—</td></tr>
<tr><td>經閘道（TCP）單一暫存器</td><td class="n">300</td><td class="n">0</td><td>—</td><td>中位 15.0／p95 16.4／最大 19.2 ms</td></tr>
<tr><td>閘道累計（含全位址掃描與 Artisan 取樣）</td><td class="n">48,258</td><td class="n">0</td><td>—</td><td>—</td></tr>
</table>
<p>Artisan 每 3 秒取樣一次，機器可承受的速率是它的 150 倍以上。</p>

<h2>6. 溫度校正與升溫曲線</h2>
<div class="box key">面板顯示 23°C 上下時，暫存器 257 原始值為 223–225。換算：<b>°C = 原始值 ÷ 10</b>，解析度 0.1°C。</div>
<div class="chart" id="chart">
<h3>暫存器 257 換算後的溫度（°C）</h3>
<p>每秒一筆，{times[0]} – {times[-1]}，共 {len(pts)} 筆。滑鼠移到曲線上可看每一點的數值。</p>
<svg viewBox="0 0 {W} {H}" id="svg" role="img" aria-label="溫度由 {pts[0]['c']}°C 升至最高 {tmax_pt['c']}°C 的折線圖">
{ygrid}{xgrid}
<path d="{path}" fill="none" stroke="var(--green)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
<circle cx="{X(end['s']):.1f}" cy="{Y(end['c']):.1f}" r="4" fill="var(--green)" stroke="var(--panel)" stroke-width="2"/>
<text x="{X(end['s'])-8:.1f}" y="{Y(end['c'])-10:.1f}" class="lbl" text-anchor="end">{end['c']}°C</text>
<line id="cx" y1="{T}" y2="{H-B}" stroke="var(--mute)" stroke-width="1" style="display:none"/>
<circle id="cd" r="5" fill="var(--green)" stroke="var(--panel)" stroke-width="2" style="display:none"/>
<rect x="{L}" y="{T}" width="{W-L-R}" height="{H-T-B}" fill="transparent" id="hit"/>
</svg><div id="tip"></div></div>
<table>
<tr><th>時間</th><th>原始值</th><th>換算</th><th>說明</th></tr>
<tr><td>21:15 之前</td><td class="n">190</td><td class="n">19.0°C</td><td>首次讀到，冷機（確切時刻未記錄）</td></tr><tr><td>21:15:30</td><td class="n">192</td><td class="n">19.2°C</td><td>100 秒取樣開始</td></tr>
<tr><td>21:17:10</td><td class="n">198</td><td class="n">19.8°C</td><td>100 秒取樣結束</td></tr>
<tr><td>21:41</td><td class="n">223</td><td class="n">22.3°C</td><td>面板顯示 23 度上下</td></tr>
<tr><td>{times[0]}</td><td class="n">{pts[0]['raw']}</td><td class="n">{pts[0]['c']}°C</td><td>開始升溫</td></tr>
<tr><td>{tmax_pt['t']}</td><td class="n">{tmax_pt['raw']}</td><td class="n">{tmax_pt['c']}°C</td><td>監看期間最高值</td></tr>
<tr><td>{times[-1]}</td><td class="n">{end['raw']}</td><td class="n">{end['c']}°C</td><td>監看結束；同時 Artisan 顯示 65.8°C</td></tr>
</table>
<p>完整逐秒資料：<code>watch-20261214-214210.csv</code>、<code>watch-20261214-214346.csv</code>。</p>

<h2>7. 暫存器全表</h2>
<table>
<tr><th style="width:44%">類別</th><th>數量</th><th>說明</th></tr>
<tr><td>有回應的暫存器</td><td class="n">58</td><td>0–39、64–72、256–264</td></tr>
<tr><td>扣掉鏡像</td><td class="n">49</td><td>64–72 與 256–264 內容相同</td></tr>
<tr><td>扣掉通訊殘值</td><td class="n">48</td><td>暫存器 263</td></tr>
<tr class="live"><td>即時感測值</td><td class="n">1</td><td>暫存器 257，溫度</td></tr>
<tr><td>靜態數值</td><td class="n">47</td><td>冷機到 66°C 全程不變，屬控制器設定或參數</td></tr>
</table>
<h3>狀態區 256–264（鏡像於 64–72）</h3>
<table><tr><th>位址</th><th>十六進位</th><th>值</th><th>行為</th><th>判讀</th></tr>
{reg_rows([r for r in regs if r >= 256])}
</table>
<h3>參數區 0–39</h3>
<div><table><tr><th>位址</th><th>十六進位</th><th>值</th><th>行為</th><th>判讀</th></tr>
{reg_rows([r for r in regs if r < 256])}
</table></div>
<p>標示「推測」的欄位是依數值樣態判斷，沒有對照面板驗證。只有暫存器 257 經過校正。</p>

<h2>8. Artisan 安裝與設定</h2>
<table>
<tr><th style="width:28%">項目</th><th>內容</th></tr>
<tr><td>版本</td><td>Artisan 5.0.0（官方 GitHub release，SHA-256 與官方公布值一致，簽章有效）</td></tr>
<tr><td>安裝位置</td><td><code>C:\\Program Files\\Artisan\\</code></td></tr>
<tr><td>機器／裝置</td><td>Rolltech EL／MODBUS</td></tr>
<tr><td>輸入 1</td><td>站號 1、功能碼 3、暫存器 257、<b>除數 1/10</b>、攝氏</td></tr>
<tr><td>取樣間隔</td><td>3 秒</td></tr>
<tr><td>曲線</td><td>只有 BT；這台機器沒有 ET 可接</td></tr>
<tr><td>連線方式（目前）</td><td>MODBUS TCP → <code>127.0.0.1:5020</code>（本機閘道）</td></tr>
<tr><td>驗證</td><td>ON 之後畫面顯示 29.8°C 時原始值 299；65.8°C 時原始值 658</td></tr><tr><td>設定持久化</td><td>正常關閉後不帶設定檔重新開啟：機器、MODBUS TCP、除數 1/10 皆保留，畫面 61.5°C 時原始值 614</td></tr>
</table>
<p>火力與風門的調整，在 Artisan 以事件按鈕手動標記。</p>

<h2>9. 發現的問題與處理</h2>
<table>
<tr><th style="width:30%">問題</th><th style="width:34%">證據</th><th>處理</th></tr>
<tr><td>CH340 驅動 3.9.2024.9 設定鮑率時間歇回錯誤 31</td><td>.NET 開埠 7/7 失敗；pyserial 5/5 失敗；pymodbus 連線失敗</td><td>以閘道程式直接呼叫 Win32 API 並重試，對外提供 Modbus TCP。已知根治方式是換成驅動 3.5.2019.1，<b>尚未執行</b>，驅動檔已備在專案資料夾</td></tr>
<tr><td>Artisan 官方 Rolltech EL 設定缺少除數</td><td>面板 23°C 時 Artisan 顯示 225</td><td>設定檔 <code>input1div</code> 由 0 改為 1，重新驗證通過</td></tr>
<tr><td>Artisan 拒絕手動載入的設定檔</td><td>日誌：不是有效的設定檔</td><td>設定檔補上 <code>Mode=C</code> 欄位</td></tr>
<tr><td>暫存器 263 數值亂跳</td><td>連續讀取在 7625 與 51485 間交替（位元組互換）</td><td>判定為通訊緩衝區殘值，排除不用</td></tr>
</table>

<h2>10. 手機直連所需規格</h2>
<ol>
<li>手機以 USB Host 身分供電，並辨識 VID <code>1A86</code>／PID <code>7523</code>。</li>
<li>用 CH340 廠商協定把連接埠設為 19200 8N1。</li>
<li>每隔數秒送出 <code>01 03 01 01 00 01 D4 36</code>。</li>
<li>收 7 個位元組，驗證 CRC16（Modbus，多項式 0xA001），取第 4–5 位元組的大端整數，除以 10 即為 °C。</li>
</ol>
<table>
<tr><th style="width:20%">手機</th><th>可行性</th></tr>
<tr><td>Android</td><td>可用 USB-A 母轉 USB-C 公的 OTG 轉接頭直連，需要內建 CH340 驅動的 App。Artisan 沒有手機版，App 要另外做</td></tr>
<tr><td>iPhone</td><td>系統不開放存取這類 USB 序列晶片，中間必須加無線橋接板</td></tr>
</table>
<p>以上可行性是依平台規格判斷，本次沒有接手機實測。</p>

<h2>11. 檔案清單</h2>
<table>
<tr><th style="width:46%">路徑（<code>D:\\Develop\\coffee\\</code> 之下）</th><th>內容</th></tr>
<tr><td><code>start-el600.cmd</code></td><td>一鍵啟動閘道與 Artisan</td></tr>
<tr><td><code>gateway\\el600_gateway.py</code></td><td>Modbus TCP 閘道，只轉送 FC03</td></tr>
<tr><td><code>gateway\\el600_watch.py</code></td><td>每秒記錄全部暫存器並列出變動</td></tr>
<tr><td><code>artisan-settings\\EL600-tcp-gateway.aset</code></td><td>Artisan 設定，經閘道（目前使用）</td></tr>
<tr><td><code>artisan-settings\\EL600-serial-COM3.aset</code></td><td>Artisan 設定，直連 COM3（換驅動後才能用）</td></tr>
<tr><td><code>el600-diagnostics\\EL600-USB規格與診斷紀錄.md</code></td><td>規格文字版</td></tr>
<tr><td><code>el600-diagnostics\\fullscan-valid-registers.csv</code></td><td>全位址掃描得到的 58 個有效暫存器</td></tr>
<tr><td><code>el600-diagnostics\\timeseries.csv</code></td><td>冷機 100 秒、516 輪全暫存器取樣</td></tr>
<tr><td><code>el600-diagnostics\\watch-*.csv</code></td><td>升溫期間逐秒紀錄</td></tr>
<tr><td><code>el600-diagnostics\\Rolltech-EL.official.aset</code></td><td>Artisan 官方原始設定檔（對照用）</td></tr>
<tr><td><code>el600-diagnostics\\driver-wch-ch341ser-3.5.2019.1\\</code></td><td>Microsoft Update Catalog 的 WHQL 簽章驅動</td></tr>
</table>
<footer>檢測工具：Win32 序列埠 API、自寫 Modbus RTU 探測程式、pyserial 3.5、pymodbus 3.16.3、Artisan 5.0.0。</footer>
</main>
<script>
const P={json.dumps([[p["s"],p["c"],p["t"],p["raw"]] for p in pts])};
const W={W},L={L},R={R},T={T},H={H},B={B},smax={smax},cmin={cmin},cmax={cmax};
const svg=document.getElementById('svg'),tip=document.getElementById('tip'),cx=document.getElementById('cx'),cd=document.getElementById('cd'),box=document.getElementById('chart');
function move(e){{const r=svg.getBoundingClientRect(),x=(e.clientX-r.left)/r.width*W,s=Math.max(0,Math.min(smax,(x-L)/(W-L-R)*smax));
 let lo=0,hi=P.length-1;while(hi-lo>1){{const m=(lo+hi)>>1;if(P[m][0]<s)lo=m;else hi=m}}const p=(s-P[lo][0]<P[hi][0]-s)?P[lo]:P[hi];
 const px=L+(W-L-R)*p[0]/smax,py=T+(H-T-B)*(1-(p[1]-cmin)/(cmax-cmin));
 cx.setAttribute('x1',px);cx.setAttribute('x2',px);cx.style.display='';cd.setAttribute('cx',px);cd.setAttribute('cy',py);cd.style.display='';
 tip.innerHTML='<b>'+p[1].toFixed(1)+'°C</b>　'+p[2]+'　原始值 '+p[3];tip.style.display='block';
 const b=box.getBoundingClientRect();let lx=r.left-b.left+px/W*r.width+12;if(lx+tip.offsetWidth>b.width-8)lx-=tip.offsetWidth+24;
 tip.style.left=lx+'px';tip.style.top=(r.top-b.top+py/H*r.height-34)+'px';}}
svg.addEventListener('mousemove',move);svg.addEventListener('mouseleave',()=>{{tip.style.display='none';cx.style.display='none';cd.style.display='none'}});
</script></body></html>"""

out = os.path.join(D, "EL600-檢測報告.html")
with open(out, "w", encoding="utf-8") as f:
    f.write(page)
print("written", out, len(page), "chars;", len(pts), "points;", pts[0], tmax_pt, end)
