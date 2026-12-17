// Artisan 5.x native .alog exporter (Python dict literal format).
// Produces one .alog file per completed (or started) batch with BT curve and human events.

function pyStr(s) {
  const text = String(s == null ? '' : s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
  return `'${text}'`;
}

function nearestIndex(samples, targetMs) {
  if (!samples.length || targetMs == null) return -1;
  let bestIdx = 0;
  let bestDiff = Math.abs(samples[0].tMs - targetMs);
  for (let i = 1; i < samples.length; i++) {
    const diff = Math.abs(samples[i].tMs - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function buildAlog(batchInfo, allSamples, sessionMeta = {}) {
  if (!batchInfo || !batchInfo.charge) return null;
  const chargeMs = batchInfo.charge.press_ms;
  const dropMs = batchInfo.drop ? batchInfo.drop.press_ms : (
    allSamples.length ? allSamples[allSamples.length - 1].tMs : chargeMs
  );
  // Keep 15s pre-charge and 15s post-drop context when available.
  const winStart = Math.max(0, chargeMs - 15000);
  const winEnd = dropMs + 15000;
  const slice = allSamples.filter((s) => s.tMs >= winStart && s.tMs <= winEnd);
  if (!slice.length) return null;

  const baseMs = slice[0].tMs;
  const timex = slice.map((s) => Number(((s.tMs - baseMs) / 1000).toFixed(2)));
  const temp1 = slice.map(() => -1.0); // EL600 has no ET probe
  const temp2 = slice.map((s) => (s.status === 'ok' && typeof s.tempC === 'number' ? Number(s.tempC.toFixed(1)) : -1.0));

  const chargeIdx = nearestIndex(slice, chargeMs);
  const yellowIdx = batchInfo.yellow ? nearestIndex(slice, batchInfo.yellow.press_ms) : 0;
  const crackIdx = batchInfo.crack ? nearestIndex(slice, batchInfo.crack.press_ms) : 0;
  const dropIdx = batchInfo.drop ? nearestIndex(slice, dropMs) : 0;
  // Artisan timeindex: [CHARGE, DRY_END, FCs, FCe, SCs, SCe, DROP, COOL]
  const timeindex = [chargeIdx, yellowIdx, crackIdx, 0, 0, 0, dropIdx, 0];

  const specialevents = [];
  const specialeventstype = [];
  const specialeventsvalue = [];
  const specialeventsStrings = [];
  for (const adj of (batchInfo.adjustments || [])) {
    const idx = nearestIndex(slice, adj.press_ms);
    if (idx < 0) continue;
    // Artisan types: 0 = Air, 3 = Burner/Gas
    const etype = adj.event === 'air' ? 0 : 3;
    const val = Number(adj.value);
    specialevents.push(idx);
    specialeventstype.push(etype);
    specialeventsvalue.push(Number.isFinite(val) ? val : 0);
    specialeventsStrings.push(adj.note || `${adj.event === 'air' ? '風門' : '火力'} ${adj.value}`);
  }

  const utc = new Date(batchInfo.charge.utc_ms || Date.now());
  const isoDate = utc.toISOString().slice(0, 10);
  const hhmmss = utc.toTimeString().slice(0, 8);
  const epoch = Math.floor(utc.getTime() / 1000);
  const tzOffset = -utc.getTimezoneOffset() * 60;
  const beanLabel = batchInfo.beanName || batchInfo.beanId || '未指定豆款';
  const title = `${beanLabel} #${batchInfo.batch}`;
  const inG = Number.isFinite(Number(batchInfo.inG)) ? Number(batchInfo.inG) : 0;

  const entries = [
    `'recording_version': 'EL600-PWA-1.0'`,
    `'roastertype': 'Rolltech EL'`,
    `'mode': 'C'`,
    `'roastdate': ${pyStr(utc.toDateString())}`,
    `'roastisodate': ${pyStr(isoDate)}`,
    `'roasttime': ${pyStr(hhmmss)}`,
    `'roastepoch': ${epoch}`,
    `'roasttzoffset': ${tzOffset}`,
    `'roastUUID': ${pyStr(`${sessionMeta.sessionId || 'session'}-b${batchInfo.batch}`)}`,
    `'title': ${pyStr(title)}`,
    `'beans': ${pyStr(beanLabel)}`,
    `'weight': [${inG}, 0, 'g']`,
    `'roastingnotes': ${pyStr(batchInfo.charge.note || '')}`,
    `'timex': [${timex.join(', ')}]`,
    `'temp1': [${temp1.join(', ')}]`,
    `'temp2': [${temp2.join(', ')}]`,
    `'timeindex': [${timeindex.join(', ')}]`,
    `'specialevents': [${specialevents.join(', ')}]`,
    `'specialeventstype': [${specialeventstype.join(', ')}]`,
    `'specialeventsvalue': [${specialeventsvalue.join(', ')}]`,
    `'specialeventsStrings': [${specialeventsStrings.map(pyStr).join(', ')}]`
  ];
  return `{\n  ${entries.join(',\n  ')}\n}\n`;
}
