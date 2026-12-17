// Builds docs/simulation/index.html: every simulated roast drawn with the app's own chart
// renderer, plus detection / metric accuracy tables and the fault matrix.
// Run: node tools/sim-report/build.mjs   (deterministic: same seeds, same report)
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { simulateRoast, scenarioMatrix } from '../../web/src/simulate.js';
import { virtualRoast, FAULT_PROFILES } from '../../web/src/plant.js';
import { PlausibilityGuard } from '../../web/src/plausibility.js';
import { detectEvents } from '../../web/src/detect.js';
import { computeProfile } from '../../web/src/profile.js';
import { olsRorSeries } from '../../web/src/ror.js';
import { buildChartModel } from '../../web/src/roastview.js';
import { buildScene, sceneToSvg, fmtMmSs } from '../../web/src/chart.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'docs', 'simulation');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const f1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(1));
const sgn = (v) => (v === null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(0)}`);
const STYLE_ZH = { classic: '標準遞減', crash: '一爆後崩落', flick: '下豆前上揚', crashflick: '崩落後上揚', stall: '停滯', longdry: '乾燥偏長', midbump: '梅納段回升' };
const guarded = (ss) => { const g = new PlausibilityGuard(); return ss.map((s) => g.check(s)); };

function chartSvg(samples, ev, det, title, w = 340, h = 230) {
  const chargeMs = ev.chargeMs;
  const p = computeProfile(samples, ev);
  const ror = olsRorSeries(samples);
  const pending = [];
  if (det.charge) pending.push({ type: 'charge', tMs: det.charge.tMs, tempC: det.charge.tempC });
  if (det.drop) pending.push({ type: 'drop', tMs: det.drop.tMs, tempC: det.drop.tempC });
  const model = buildChartModel({
    samples, ror, nowMs: ev.dropMs, chargeMs, fcMs: ev.crackMs, dropMs: ev.dropMs, dryEndMs: null,
    tp: p.tp ? { tMs: chargeMs + p.tp.sec * 1000, tempC: p.tp.tempC } : null,
    dryEndAuto: p.dryEnd ? { tMs: chargeMs + p.dryEnd.sec * 1000 } : null,
    pending
  });
  return { svg: sceneToSvg(buildScene(model, { w, h, fontPx: 10 }), title), p };
}

// 1. Scenario matrix (6-18 min x 7 curve styles)
const cards = [];
const rows = [];
const flagOk = { crash: 0, flick: 0, bump: 0, n: 0 };
for (const sc of scenarioMatrix()) {
  const { samples, truth } = simulateRoast(sc);
  const ev = { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 };
  const det = detectEvents(samples, { fcMs: ev.crackMs });
  const title = `${sc.totalSec / 60} 分 · ${STYLE_ZH[sc.style]}`;
  const { svg, p } = chartSvg(samples, ev, det, title);
  const s = p.shape;
  const expCrash = ['crash', 'crashflick', 'stall'].includes(sc.style);
  const expFlick = ['flick', 'crashflick'].includes(sc.style);
  flagOk.n++;
  if (s.crash.detected === expCrash) flagOk.crash++;
  if (s.flick.detected === expFlick) flagOk.flick++;
  if (s.preFcBump.detected === (sc.style === 'midbump')) flagOk.bump++;
  const flags = [s.crash.detected && '崩落', s.flick.detected && '上揚', s.stall.detected && '停滯', s.preFcBump.detected && '一爆前回升'].filter(Boolean).join('、') || '—';
  cards.push(`<figure>${svg}<figcaption><b>${esc(title)}</b> · 回溫點 ${fmtMmSs(p.tp.sec)} ${f1(p.tp.tempC)}° · 發展比 ${f1(p.dtrPct)}% · 一爆升溫率 ${f1(p.rorAtFc)} · 判讀：${esc(flags)}</figcaption></figure>`);
  rows.push(`<tr><td>${sc.totalSec / 60}</td><td>${STYLE_ZH[sc.style]}</td><td>${sgn(det.charge ? det.charge.tMs / 1000 - truth.chargeSec : null)}</td><td>${sgn(det.drop ? det.drop.tMs / 1000 - truth.dropSec : null)}</td><td>${fmtMmSs(p.tp.sec)} / ${f1(p.tp.tempC)}</td><td>${fmtMmSs(p.dryEnd.sec)}</td><td>${f1(p.phases.drying.pct)} / ${f1(p.phases.maillard.pct)} / ${f1(p.phases.development.pct)}</td><td>${f1(p.rorAtFc)} / ${f1(p.rorAtDrop)}</td><td>${p.auc}</td><td>${esc(flags)}</td></tr>`);
}

// 2. Noise robustness on the matrix
const noiseRows = [];
for (const noiseC of [0.15, 0.4, 0.6]) {
  let n = 0, c = 0, d = 0, early = 0, worstTpC = 0;
  for (const sc of scenarioMatrix()) {
    const { samples, truth } = simulateRoast({ ...sc, noiseC });
    const det = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
    n++;
    if (det.charge && Math.abs(det.charge.tMs / 1000 - truth.chargeSec) <= 3) c++;
    if (det.drop && Math.abs(det.drop.tMs / 1000 - truth.dropSec) <= 5) d++;
    if (det.drop && det.drop.tMs / 1000 < truth.dropSec - 5) early++;
    if (det.tp) worstTpC = Math.max(worstTpC, Math.abs(det.tp.tempC - truth.tpC));
  }
  noiseRows.push(`<tr><td>±${noiseC}</td><td>${c}/${n}</td><td>${d}/${n}</td><td>${early}</td><td>${worstTpC.toFixed(2)}</td></tr>`);
}

// 3. Fault matrix on the virtual roaster
const faultRows = [];
const faultCards = [];
for (const profile of Object.keys(FAULT_PROFILES)) {
  for (const emptyProbeC of [-60, 0]) {
    let n = 0, c = 0, d = 0, early = 0, rawEarly = 0, okPct = 0, spikes = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const { samples, truth } = virtualRoast({ profile, seed, emptyProbeC });
      const clean = guarded(samples);
      const det = detectEvents(clean, { fcMs: truth.fcSec * 1000 });
      const raw = detectEvents(samples, { fcMs: truth.fcSec * 1000 });
      n++;
      okPct += (100 * clean.filter((s) => s.status === 'ok').length) / clean.length;
      spikes += clean.filter((s) => s.status === 'spike' || s.status === 'range').length;
      if (det.charge && Math.abs(det.charge.tMs / 1000 - truth.chargeSec) <= 3) c++;
      if (det.drop && Math.abs(det.drop.tMs / 1000 - truth.dropSec) <= 5) d++;
      if (det.drop && det.drop.tMs / 1000 < truth.dropSec - 5) early++;
      if (raw.drop && raw.drop.tMs / 1000 < truth.dropSec - 5) rawEarly++;
      if (seed === 1 && emptyProbeC < 0) {
        const ev = { chargeMs: truth.chargeSec * 1000, crackMs: truth.fcSec * 1000, dropMs: truth.dropSec * 1000 };
        faultCards.push(`<figure>${chartSvg(clean, ev, det, FAULT_PROFILES[profile].label).svg}<figcaption><b>${esc(FAULT_PROFILES[profile].label)}</b> · 有效讀值 ${((100 * clean.filter((s) => s.status === 'ok').length) / clean.length).toFixed(1)}%</figcaption></figure>`);
      }
    }
    faultRows.push(`<tr><td>${esc(FAULT_PROFILES[profile].label)}</td><td>${emptyProbeC < 0 ? '下降' : '上升（讀爐內空氣）'}</td><td>${(okPct / n).toFixed(1)}%</td><td>${spikes}</td><td>${c}/${n}</td><td>${d}/${n}</td><td>${early}</td><td>${rawEarly}</td></tr>`);
  }
}

const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EL600 烘焙曲線模擬驗證報告</title>
<style>
body{margin:0;background:#07120e;color:#eaf4ee;font:15px/1.55 system-ui,"Segoe UI","Microsoft JhengHei",sans-serif}
main{max-width:1180px;margin:0 auto;padding:18px}
h1{font-size:24px;margin:6px 0}h2{font-size:19px;margin:28px 0 8px;border-bottom:1px solid #214033;padding-bottom:4px}
p,li{color:#cfe0d6}.note{color:#9db3a7;font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px}
figure{margin:0;background:#0e1d17;border:1px solid #214033;border-radius:10px;overflow:hidden}
figure svg{display:block;width:100%;height:auto}figcaption{padding:6px 10px;font-size:12.5px;color:#cfe0d6}
table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums;margin:8px 0}
th,td{padding:5px 7px;border-bottom:1px solid #1d3329;text-align:right}th{color:#9db3a7;font-weight:600}
td:nth-child(2),th:nth-child(2),td:first-child,th:first-child{text-align:left}
.kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:12px 0}
.kpi div{background:#0e1d17;border:1px solid #214033;border-radius:10px;padding:10px}.kpi b{display:block;font-size:26px}.kpi span{color:#9db3a7;font-size:12.5px}
</style></head><body><main>
<h1>EL600 烘焙曲線模擬驗證報告</h1>
<p class="note">全部為<b>模擬資料</b>，用來驗證偵測、指標與畫面；不是實機量測。產生方式：<code>node tools/sim-report/build.mjs</code>（固定亂數種子，可重現）。曲線使用 App 同一套繪圖程式（上：豆溫；下：升溫率 30 秒最小平方；虛線為自動偵測的入豆／下豆建議）。</p>
<div class="kpi">
<div><b>${scenarioMatrix().length}</b><span>曲線情境（6–18 分鐘 × 7 種走勢）</span></div>
<div><b>${flagOk.crash}/${flagOk.n}</b><span>「崩落」判讀與情境一致</span></div>
<div><b>${flagOk.flick}/${flagOk.n}</b><span>「上揚」判讀與情境一致</span></div>
<div><b>${flagOk.bump}/${flagOk.n}</b><span>「一爆前回升」判讀與情境一致</span></div>
</div>
<h2>1. 雜訊對自動偵測的影響（${scenarioMatrix().length} 條曲線）</h2>
<table><thead><tr><th>讀值雜訊</th><th>入豆 ±3 秒內</th><th>下豆 ±5 秒內</th><th>提早誤報下豆</th><th>回溫點溫度最大誤差 °C</th></tr></thead><tbody>${noiseRows.join('')}</tbody></table>
<h2>2. 故障情境（虛擬烘豆機＋虛擬 EL600，Modbus 位元組層注入，每列 8 個種子）</h2>
<p>「下豆後探針」是尚未實測的機器行為：探針讀值下降時可用溫度偵測下豆；若探針改讀爐內空氣而上升，溫度本身無法定位下豆，系統只保證<b>不提早誤報</b>，下豆以按鍵為準。</p>
<table><thead><tr><th>故障情境</th><th>下豆後探針</th><th>有效讀值</th><th>判為突波/超範圍</th><th>入豆 ±3 秒</th><th>下豆 ±5 秒</th><th>提早誤報下豆（有檢查）</th><th>提早誤報下豆（無檢查）</th></tr></thead><tbody>${faultRows.join('')}</tbody></table>
<div class="grid">${faultCards.join('')}</div>
<h2>3. 曲線情境指標總表</h2>
<table><thead><tr><th>分</th><th>走勢</th><th>入豆偵測誤差 s</th><th>下豆偵測誤差 s</th><th>回溫點</th><th>乾燥結束(150°)</th><th>乾燥/梅納/發展 %</th><th>升溫率 一爆/下豆</th><th>AUC</th><th>形狀判讀</th></tr></thead><tbody>${rows.join('')}</tbody></table>
<h2>4. 全部曲線</h2>
<div class="grid">${cards.join('')}</div>
</main></body></html>`;
mkdirSync(OUT, { recursive: true });
writeFileSync(path.join(OUT, 'index.html'), html);
console.log(`wrote ${path.relative(ROOT, path.join(OUT, 'index.html'))} (${(html.length / 1024).toFixed(0)} KB)`);
console.log(noiseRows.join('\n').replace(/<[^>]+>/g, ' '));
console.log(faultRows.join('\n').replace(/<[^>]+>/g, ' '));
