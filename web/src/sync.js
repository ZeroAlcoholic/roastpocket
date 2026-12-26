// Google Apps Script sync client for browser (Chrome 101+) and Node tests.
// Uses Content-Type: text/plain;charset=utf-8 to avoid CORS OPTIONS preflight,
// because Google Apps Script Web Apps do not serve CORS preflight responses.

import { computeProfile } from './profile.js';
import { localIsoDate } from './alog.js';

const CFG_KEY = 'el600_sync_cfg_v1';
const CATALOG_KEY = 'el600_bean_catalog_v1';

// The apps-script/Code.gs version this page was written for (BRIDGE_VERSION there).
export const BRIDGE_VERSION_WANTED = 3;

// One line for the settings panel: is the deployed script the current one?
export function bridgeVersionLine(res) {
  const v = Number(res && res.bridge_version) || 0;
  if (v >= BRIDGE_VERSION_WANTED) return `Code.gs 版本 ${v}（最新）`;
  return `⚠ Code.gs 是舊版（${v || '無版本號'}，需要 ${BRIDGE_VERSION_WANTED}）：貼上新版 Code.gs，部署時選「新版本」`;
}

// What the script understood of the bean sheet, for the connection test.
export function beanSheetLines(p) {
  if (!p || !p.bean_columns) return [];
  const c = p.bean_columns;
  const col = (label, v) => `${label}=${v ? `「${v}」` : '無'}`;
  const lines = [`豆單欄位（第 ${p.bean_header_row} 列）：${col('品名', c.name)} ${col('處理法', c.process)} ${col('國家', c.country)} ${col('日期', c.date)}`];
  if (p.bean_total !== undefined) lines.push(`豆單共 ${p.bean_total} 支，手機列最新 ${p.bean_count} 支（新豆在試算表${p.bean_newest_at === 'top' ? '上方' : '下方'}）`);
  if (p.bean_preview && p.bean_preview.length) lines.push(`最新：${p.bean_preview.join('、')}`);
  return lines;
}

function toHex(buf) {
  const arr = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(text) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) {
    throw new Error('需要安全來源 (HTTPS 或 Chrome flag) 才能使用 SHA-256');
  }
  const bytes = new TextEncoder().encode(String(text));
  const digest = await subtle.digest('SHA-256', bytes);
  return toHex(digest);
}

export async function hmacSha256Hex(secret, message) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) {
    throw new Error('需要安全來源 (HTTPS 或 Chrome flag) 才能使用 HMAC-SHA256');
  }
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await subtle.sign('HMAC', key, enc.encode(String(message)));
  return toHex(sig);
}

export async function buildSignedBody(secret, action, payloadObj = {}, ts = Date.now()) {
  const payloadJson = JSON.stringify(payloadObj);
  const payloadSha = await sha256Hex(payloadJson);
  const sig = await hmacSha256Hex(secret, `${action}:${ts}:${payloadSha}`);
  return {
    action,
    ts,
    payload_sha256: payloadSha,
    sig,
    payload: payloadObj
  };
}

export function loadSyncConfig() {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (!raw) return { url: '', secret: '' };
    const parsed = JSON.parse(raw);
    return {
      url: String(parsed.url || '').trim(),
      secret: String(parsed.secret || '').trim()
    };
  } catch (_e) {
    return { url: '', secret: '' };
  }
}

export function saveSyncConfig(url, secret) {
  const clean = {
    url: String(url || '').trim(),
    secret: String(secret || '').trim()
  };
  localStorage.setItem(CFG_KEY, JSON.stringify(clean));
  return clean;
}

export function loadCachedCatalog() {
  try {
    const raw = localStorage.getItem(CATALOG_KEY);
    if (!raw) return { updatedUtc: null, beans: [] };
    const c = JSON.parse(raw);
    return Array.isArray(c && c.beans) ? c : { updatedUtc: null, beans: [] };
  } catch (_e) {
    return { updatedUtc: null, beans: [] };
  }
}

export function saveCachedCatalog(beans, updatedUtc = Date.now()) {
  const data = { updatedUtc, beans };
  localStorage.setItem(CATALOG_KEY, JSON.stringify(data));
  return data;
}

// An upload writes a dozen files and the sheet rows on the server; the other actions are short.
export const BRIDGE_TIMEOUT_MS = Object.freeze({ upload: 180000, other: 30000 });

export async function postToBridge(cfg, action, payload = {}, fetchImpl = globalThis.fetch,
  timeoutMs = action === 'upload' ? BRIDGE_TIMEOUT_MS.upload : BRIDGE_TIMEOUT_MS.other) {
  if (!cfg || !cfg.url || !cfg.secret) {
    throw new Error('尚未設定 Google Apps Script 網址與金鑰');
  }
  const body = await buildSignedBody(cfg.secret, action, payload);
  // A request that never answers (Wi-Fi with no way out) must end: the upload queue runs one
  // request at a time and would wait behind it forever.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(cfg.url, {
      method: 'POST',
      // Crucial: text/plain avoids CORS OPTIONS preflight which Apps Script rejects.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: ctl.signal
    });
    text = await res.text();
  } catch (err) {
    if (ctl.signal.aborted) throw new Error(`連線逾時（${Math.round(timeoutMs / 1000)} 秒沒有回應）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (_e) {
    throw new Error(`伺服器回應非 JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
  }
  if (!res.ok || !json.ok) {
    // answered: the bridge was reached and said no (unlike no network, a timeout, a login page).
    throw Object.assign(new Error(json.error || `上傳失敗 (HTTP ${res.status})`), { answered: true });
  }
  return json;
}

export function formatSamplesCsv(samples) {
  // New columns are only ever added at the end.
  const lines = ['seq,elapsed_ms,wall_utc,status,raw257,temp_c,rtt_ms,battery_pct,powered,tries'];
  for (const s of samples) {
    const raw = s.status === 'ok' && s.raw257 !== null ? s.raw257 : '';
    const tc = s.status === 'ok' && s.tempC !== null ? s.tempC.toFixed(1) : '';
    const rtt = s.rttMs !== null && s.rttMs !== undefined ? s.rttMs : '';
    const bat = s.batteryPct !== null && s.batteryPct !== undefined ? s.batteryPct : '';
    const pwr = s.powered ? 1 : 0;
    lines.push(`${s.slot},${Math.round(s.tMs)},${s.wallUtc || ''},${s.status},${raw},${tc},${rtt},${bat},${pwr},${s.tries || ''}`);
  }
  return lines.join('\n') + '\n';
}

export async function buildSessionPackage({ sessionMeta, samples, events, batches, alogMap }) {
  const samplesCsv = formatSamplesCsv(samples);
  const eventsJson = JSON.stringify(events, null, 2) + '\n';
  const validCount = samples.filter((s) => s.status === 'ok').length;
  let curGap = 0;
  let maxGap = 0;
  for (const s of samples) {
    if (s.status === 'ok') curGap = 0;
    else {
      curGap += 1;
      if (curGap > maxGap) maxGap = curGap;
    }
  }
  const files = {
    'samples.csv': samplesCsv,
    'events.json': eventsJson
  };
  for (const [name, content] of Object.entries(alogMap || {})) {
    if (content) files[name] = content;
  }
  const fileHashes = {};
  for (const [name, content] of Object.entries(files)) {
    fileHashes[name] = await sha256Hex(content);
  }
  const sessionInfo = {
    format: 'el600-session-v2',
    session_id: sessionMeta.sessionId,
    started_utc: new Date(sessionMeta.startedUtc).toISOString(),
    closed_utc: new Date(sessionMeta.closedUtc || Date.now()).toISOString(),
    // 'end' = 結束 was held; otherwise why the session closed by itself (autoclose.js).
    closed_by: sessionMeta.closedBy || 'end',
    simulated: !!sessionMeta.simulated,
    device: sessionMeta.device || {},
    slots: samples.length,
    valid_slots: validCount,
    max_gap_s: maxGap,
    battery_start: samples.length ? samples[0].batteryPct : null,
    battery_end: samples.length ? samples[samples.length - 1].batteryPct : null,
    batches_count: batches.length,
    ambient: sessionMeta.ambient || {},
    files_sha256: fileHashes
  };
  files['session.json'] = JSON.stringify(sessionInfo, null, 2) + '\n';

  const summaryRows = batches.map((b) => {
    const chargeMs = b.charge ? b.charge.press_ms : null;
    const crackMs = b.crack ? b.crack.press_ms : null;
    const dropMs = b.drop ? b.drop.press_ms : null;
    const nearestTemp = (ms) => {
      if (ms === null) return '';
      let best = null;
      let diff = 3000;
      for (const s of samples) {
        if (s.status !== 'ok') continue;
        const d = Math.abs(s.tMs - ms);
        if (d < diff) {
          diff = d;
          best = s.tempC;
        }
      }
      return best !== null ? Number(best.toFixed(1)) : '';
    };
    const totalSec = (chargeMs !== null && dropMs !== null) ? Math.round((dropMs - chargeMs) / 1000) : '';
    const crackSec = (chargeMs !== null && crackMs !== null) ? Math.round((crackMs - chargeMs) / 1000) : '';
    const dtrPct = (totalSec && crackSec !== '' && totalSec > 0)
      ? Number((((totalSec - crackSec) / totalSec) * 100).toFixed(1))
      : '';
    // Profile metrics (same definitions as the on-screen summary and Artisan).
    const p = chargeMs !== null && dropMs !== null
      ? computeProfile(samples, { chargeMs, crackMs, crack2Ms: b.crack2 ? b.crack2.press_ms : null, yellowMs: b.yellow ? b.yellow.press_ms : null, dropMs }, { fcEstC: sessionMeta.fcEstC })
      : null;
    const v = (x) => (x === null || x === undefined || (typeof x === 'number' && !Number.isFinite(x)) ? '' : x);
    const r1 = (x) => (typeof x === 'number' && Number.isFinite(x) ? Number(x.toFixed(1)) : '');
    const flags = p ? [
      ...(p.shape ? ['crash', 'flick', 'stall', 'preFcBump'].filter((k) => p.shape[k] && p.shape[k].detected) : []),
      // First crack not tapped: the dev numbers in this row come from the temperature estimate.
      ...(p.fc && p.fc.source !== 'marked' ? ['fc_est'] : []),
      // An event temperature or RoR here came from a straight line across a reading gap.
      ...(p.bridged ? ['gap_fill'] : [])
    ].join(' ') : '';
    const metrics = p ? {
      tp_s: r1(p.tp && p.tp.sec), tp_c: v(p.tp && p.tp.tempC),
      dry_s: r1(p.dryEnd && p.dryEnd.sec), dry_src: v(p.dryEnd && p.dryEnd.source),
      fc_c: v(p.fc && p.fc.tempC), dev_s: r1(p.devSec), dev_dt_c: v(p.devDeltaC),
      dry_pct: r1(p.phases && p.phases.drying && p.phases.drying.pct),
      maillard_pct: r1(p.phases && p.phases.maillard && p.phases.maillard.pct),
      dev_pct: r1(p.phases && p.phases.development && p.phases.development.pct),
      ror_fc: v(p.rorAtFc), ror_drop: v(p.rorAtDrop), auc: v(p.auc), shape_flags: flags,
      sc_s: p.sc ? Math.round(p.sc.sec) : '', sc_c: v(p.sc && p.sc.tempC)
    } : (b.charge && !b.drop ? { shape_flags: 'no_drop' } : {});
    const amb = sessionMeta.ambient ? sessionMeta.ambient[b.batch] : null;
    if (amb) Object.assign(metrics, { amb_c: amb.tempC, amb_rh: amb.rhPct, amb_hpa: amb.hPa });
    return {
      ...metrics,
      session_id: sessionMeta.sessionId,
      batch: b.batch,
      roast_date: localIsoDate(b.charge ? b.charge.utc_ms : sessionMeta.startedUtc),
      bean_id: b.beanId || '',
      bean_name: b.beanName || '',
      in_g: b.inG ?? '',
      charge_c: nearestTemp(chargeMs),
      // First crack not tapped: time and DTR come from the estimate, like dev_s (flagged fc_est).
      crack_s: crackSec === '' && p && p.fc ? Math.round(p.fc.sec) : crackSec,
      drop_s: totalSec,
      drop_c: nearestTemp(dropMs),
      // The profile's value when there is one: the same number as dev_pct and the summary
      // (whole-second rounding of the two times moved it by a few tenths).
      dtr_pct: p && p.dtrPct != null ? Number(p.dtrPct.toFixed(1)) : dtrPct
    };
  });

  const payload = {
    session_id: sessionMeta.sessionId,
    files,
    summary_rows: summaryRows
  };
  const payloadSha = await sha256Hex(JSON.stringify(payload));
  return {
    sessionId: sessionMeta.sessionId,
    closedUtc: sessionMeta.closedUtc || Date.now(),
    sessionMeta,
    payload,
    payloadSha,
    status: 'pending',
    driveUrl: '',
    lastError: ''
  };
}
