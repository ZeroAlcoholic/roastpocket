import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';

import { FIXED_QUERY, crc16, parseReply } from '../src/modbus.js';
import { baudRegisters } from '../src/ch340.js';
import { awaitReply } from '../src/usb.js';
import {
  RoastStateMachine,
  computeOlsRor,
  findTurningPoint,
  computeDevelopment,
  extractBatches
} from '../src/roast.js';
import { buildAlog } from '../src/alog.js';
import {
  buildSignedBody,
  postToBridge,
  buildSessionPackage,
  formatSamplesCsv
} from '../src/sync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('Modbus fixed query, CRC16, valid/exception/corrupt replies', () => {
  assert.deepEqual(Array.from(FIXED_QUERY), [0x01, 0x03, 0x01, 0x01, 0x00, 0x01, 0xd4, 0x36]);
  assert.equal(crc16(FIXED_QUERY), 0);

  const okReply = new Uint8Array([0x01, 0x03, 0x02, 0x00, 0xe0, 0xb9, 0xcc]);
  const parsed = parseReply(okReply);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.raw257, 224);
  assert.equal(parsed.tempC, 22.4);

  // Every single bit flip must fail CRC/format validation.
  for (let bit = 0; bit < 56; bit++) {
    const mutated = new Uint8Array(okReply);
    mutated[bit >> 3] ^= 1 << (bit % 8);
    assert.notEqual(parseReply(mutated).status, 'ok');
  }

  // Exception reply: 01 83 02 + CRC
  const exc = new Uint8Array([0x01, 0x83, 0x02, 0x00, 0x00]);
  const c = crc16(exc, 3);
  exc[3] = c & 0xff;
  exc[4] = (c >> 8) & 0xff;
  assert.equal(parseReply(exc).status, 'exception');
  assert.equal(parseReply(new Uint8Array([])).status, 'timeout');
});

test('CH340 19200 baud register calculation matches verified EL600 values', () => {
  const regs = baudRegisters(19200);
  assert.equal(regs.reg1312, 0xd982);
  assert.equal(regs.reg0f2c, 0x0006);
  assert.equal(regs.divisor, 2);
});

test('awaitReply parses bytes that arrived during Chrome background timer throttling', async () => {
  let clock = 0;
  let buf = new Uint8Array([]);
  const valid = new Uint8Array([0x01, 0x03, 0x02, 0x00, 0xe0, 0xb9, 0xcc]);
  const res = await awaitReply({
    getBytes: () => buf,
    getLastRxAt: () => 25,
    isDisconnected: () => false,
    deadlineMs: 400,
    now: () => clock,
    sleep: async () => {
      // Simulate Chrome throttling a 10ms sleep into 1000ms while the reply already arrived at 25ms.
      buf = valid;
      clock = 1000;
    }
  });
  assert.equal(res.bytes.length, 7);
  assert.equal(parseReply(res.bytes).tempC, 22.4);
});

test('30s OLS RoR matches real 2026-12-16 Xperia X R2 data and resets strictly on gaps', () => {
  const csvPath = path.join(ROOT, 'data', '20261216-xperia-x', 'R2-quick-120s.csv');
  const lines = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/).slice(1);
  const samples = [];
  for (const line of lines) {
    const cols = line.split(',');
    if (cols[3] !== 'ok') continue;
    samples.push({
      slot: Number(cols[0]),
      tMs: Number(cols[1]),
      status: 'ok',
      raw257: Number(cols[4]),
      tempC: Number(cols[5])
    });
  }
  assert.equal(samples.length, 120);

  // Independently audited OLS RoR values at t = 30, 45, 60, 75, 90, 105 s.
  const expected = [
    [30, 11.37],
    [45, 8.16],
    [60, 6.55],
    [75, 5.09],
    [90, 3.36],
    [105, 1.80]
  ];
  for (const [sec, expRor] of expected) {
    const slice = samples.slice(0, sec + 1);
    const actual = computeOlsRor(slice, 30000);
    assert.ok(actual !== null, `RoR at ${sec}s should not be null`);
    assert.ok(Math.abs(actual - expRor) < 0.01, `at ${sec}s got ${actual.toFixed(3)}, expected ${expRor}`);
  }

  // One missing reading: the slope carries on over the readings that exist (nothing is filled in).
  const oneMissing = samples.slice(0, 60);
  oneMissing.push({ slot: 60, tMs: 60030, status: 'no_device', raw257: null, tempC: null });
  assert.equal(computeOlsRor(oneMissing, 30000), null, 'no value while the newest reading is missing');
  for (let i = 61; i < 85; i++) oneMissing.push(samples[i]);
  const full = computeOlsRor(samples.slice(0, 85), 30000);
  assert.ok(Math.abs(computeOlsRor(oneMissing, 30000) - full) < 0.15, 'one missing reading barely moves the slope');

  // A 5 s hole restarts the window: no slope until 30 s of readings exist again.
  const hole = samples.slice(0, 60);
  for (let i = 60; i < 65; i++) hole.push({ slot: i, tMs: i * 1000 + 30, status: 'no_device', raw257: null, tempC: null });
  for (let i = 65; i < 85; i++) hole.push(samples[i]);
  assert.equal(computeOlsRor(hole, 30000), null);
  for (let i = 85; i < 96; i++) hole.push(samples[i]);
  assert.ok(computeOlsRor(hole, 30000) !== null, 'back once the window is full again');
});

test('RoastStateMachine enforces long-press press_ms, undo window, TP and DTR math', () => {
  const sm = new RoastStateMachine();
  // Short press (< 900 ms) must be rejected.
  assert.equal(sm.record('charge', { pressMs: 10000, confirmMs: 10899, utcMs: 1700000000000 }), null);

  // Valid long press records press_ms (10000), not confirm_ms (10950).
  const ch = sm.record('charge', {
    pressMs: 10000,
    confirmMs: 10950,
    utcMs: 1700000000000,
    beanId: 'ETH-01',
    beanName: "Ethiopia 'Yirg' #1",
    inG: 400
  });
  assert.ok(ch);
  assert.equal(ch.press_ms, 10000);
  assert.equal(ch.confirm_ms, 10950);
  assert.equal(sm.chargeMs, 10000);
  assert.equal(sm.live, true);

  // Cannot end session while batch is still roasting.
  assert.equal(sm.record('end', { pressMs: 20000, confirmMs: 21000, utcMs: 1700000010000 }), null);

  // Crack + undo + re-crack
  assert.ok(sm.record('crack', { pressMs: 490000, confirmMs: 490000, utcMs: 1700000480000 }));
  assert.ok(sm.record('undo', { pressMs: 495000, confirmMs: 495000, utcMs: 1700000485000 }));
  assert.equal(sm.crackMs, null);
  assert.ok(sm.record('crack', { pressMs: 500000, confirmMs: 500000, utcMs: 1700000490000 }));

  const dev = computeDevelopment(sm.chargeMs, sm.crackMs, 610000);
  assert.equal(dev.devSec, 110);
  assert.equal(dev.totalSec, 600);
  assert.ok(Math.abs(dev.dtrPct - 18.333) < 0.05);

  // Heat / air notches + drop + end
  assert.ok(sm.record('heat', { pressMs: 510000, confirmMs: 510000, utcMs: 1700000500000, value: 3 }));
  assert.ok(sm.record('drop', { pressMs: 610000, confirmMs: 610950, utcMs: 1700000600000 }));
  assert.equal(sm.live, false);
  assert.ok(sm.record('end', { pressMs: 625000, confirmMs: 626000, utcMs: 1700000615000 }));
  assert.equal(sm.ended, true);

  const batches = extractBatches(sm.events);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].crack.press_ms, 500000);
  assert.equal(batches[0].adjustments.length, 1);

  // Turning Point detection test
  const tpSamples = [];
  for (let s = 0; s <= 120; s++) {
    const temp = s <= 60 ? (190 - s * 1.7) : (88 + (s - 60) * 0.25);
    tpSamples.push({ slot: s, tMs: 10000 + s * 1000, status: 'ok', tempC: Number(temp.toFixed(1)) });
  }
  const tp = findTurningPoint(tpSamples, 10000);
  assert.ok(tp);
  assert.equal(tp.elapsedSec, 60);
  assert.equal(tp.tempC, 88);
});

test('Artisan .alog output parses cleanly via Python ast.literal_eval with valid structure', () => {
  const sm = new RoastStateMachine();
  sm.record('charge', { pressMs: 5000, confirmMs: 5950, utcMs: 1797480000000, beanId: 'B1', beanName: "Kenya 'AA'\nLot 2", inG: 350 });
  sm.record('yellow', { pressMs: 35000, confirmMs: 35000, utcMs: 1797480030000 });
  sm.record('crack', { pressMs: 65000, confirmMs: 65000, utcMs: 1797480060000 });
  sm.record('heat', { pressMs: 70000, confirmMs: 70000, utcMs: 1797480065000, value: 2 });
  sm.record('drop', { pressMs: 85000, confirmMs: 85950, utcMs: 1797480080000 });

  const samples = [];
  for (let s = 0; s < 100; s++) {
    const gap = s === 50;
    samples.push({
      slot: s,
      tMs: s * 1000,
      status: gap ? 'timeout' : 'ok',
      raw257: gap ? null : 1000 + s * 10,
      tempC: gap ? null : 100 + s
    });
  }
  const [batch] = extractBatches(sm.events);
  const alog = buildAlog(batch, samples, { sessionId: 'TEST_01' });
  assert.ok(alog);

  const checkPy = `
import ast, sys
d = ast.literal_eval(sys.stdin.read())
assert d['mode'] == 'C'
assert d['roastertype'] == 'Rolltech EL'
assert len(d['timex']) == len(d['temp1']) == len(d['temp2'])
assert all(v == -1.0 for v in d['temp1'])
assert -1.0 in d['temp2']  # gap preserved as -1.0
assert d['timeindex'][0] >= 0 and d['timeindex'][2] > d['timeindex'][1] > d['timeindex'][0]
assert d['timeindex'][6] > d['timeindex'][2]
assert d['weight'] == [350, 0, 'g']
assert d['specialeventstype'] == [0, 3, 3]  # damper and burner as the charge sets them, then the noted change
c = d['computed']
assert c['CHARGE_BT'] == 105 and c['DRY_time'] == 30 and c['FCs_time'] == 60, c
assert c['DROP_time'] == 80 and c['totaltime'] == 80 and c['finishphasetime'] == 20, c
assert c['FCs_BT'] == 165 and c['DROP_BT'] == 185 and c['finish_phase_delta_temp'] == 20, c
assert c['AUCbase'] == 100 and c['AUCbegin'] == 'TP' and c['AUC'] > 0, c
assert not any(k.endswith('_ET') for k in c), c
print('PY_ALOG_OK', len(d['timex']), d['timeindex'])
`;
  const out = execFileSync('python', ['-B', '-c', checkPy], { input: alog, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
  assert.ok(out.includes('PY_ALOG_OK'));
});

test('Apps Script sync uses CORS-simple text/plain and matches Python HMAC-SHA256 bit-for-bit', async () => {
  const secret = 'test-secret-key-0123456789abcdef';
  const payload = { session_id: '2026-12-17_1300_123', files: { 'a.txt': 'hello' }, summary_rows: [] };
  const ts = 1797480000000;
  const body = await buildSignedBody(secret, 'upload', payload, ts);

  // Cross-verify SHA-256 & HMAC-SHA256 against Python stdlib (same spec as Apps Script Utilities).
  const pyCheck = `
import hashlib, hmac, json, sys
b = json.loads(sys.stdin.read())
pjson = json.dumps(b['payload'], separators=(',', ':'), ensure_ascii=False)
sha = hashlib.sha256(pjson.encode('utf8')).hexdigest()
assert sha == b['payload_sha256'], (sha, b['payload_sha256'])
msg = f"{b['action']}:{b['ts']}:{sha}"
sig = hmac.new(b'${secret}', msg.encode('utf8'), hashlib.sha256).hexdigest()
assert sig == b['sig'], (sig, b['sig'])
print('PY_HMAC_OK')
`;
  const pyOut = execFileSync('python', ['-B', '-c', pyCheck], { input: JSON.stringify(body), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
  assert.ok(pyOut.includes('PY_HMAC_OK'));

  // Verify postToBridge sends Content-Type: text/plain;charset=utf-8 (zero CORS preflight) & redirect: follow.
  let seenHeaders = null;
  let seenRedirect = null;
  const fakeFetch = async (_url, opts) => {
    seenHeaders = opts.headers;
    seenRedirect = opts.redirect;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, folder_url: 'https://drive.google.com/drive/folders/abc' })
    };
  };
  const res = await postToBridge({ url: 'https://script.google.com/macros/s/test/exec', secret }, 'ping', {}, fakeFetch);
  assert.equal(res.ok, true);
  assert.equal(seenHeaders['Content-Type'], 'text/plain;charset=utf-8');
  assert.equal(seenRedirect, 'follow');

  // Verify buildSessionPackage & formatSamplesCsv
  const samples = [
    { slot: 0, tMs: 25, wallUtc: '2026-12-17T05:00:00.000Z', status: 'ok', raw257: 1500, tempC: 150.0, rttMs: 25, batteryPct: 90, powered: false },
    { slot: 1, tMs: 1400, wallUtc: '2026-12-17T05:00:01.400Z', status: 'timeout', raw257: null, tempC: null, rttMs: null, batteryPct: 90, powered: false }
  ];
  const csv = formatSamplesCsv(samples);
  assert.ok(csv.includes('0,25,2026-12-17T05:00:00.000Z,ok,1500,150.0,25,90,0'));
  assert.ok(csv.includes('1,1400,2026-12-17T05:00:01.400Z,timeout,,,,90,0'));

  const pkg = await buildSessionPackage({
    sessionMeta: { sessionId: 'S1', startedUtc: ts, closedUtc: ts + 60000, simulated: false },
    samples,
    events: [],
    batches: [],
    alogMap: {}
  });
  assert.equal(pkg.status, 'pending');
  assert.ok(pkg.payload.files['session.json'].includes('"valid_slots": 1'));
  assert.ok(pkg.payload.files['session.json'].includes('"max_gap_s": 1'));
});

test('End-to-end integration: web/src/sync.js <-> apps-script/Code.gs (ping, test_write, catalog, upload, dedup)', async () => {
  const secret = 'e2e-secret-9876543210abcdef9876543210';
  const makeFolder = (name) => {
    const subfolders = new Map();
    const files = new Map();
    return {
      getName: () => name,
      getUrl: () => `https://drive.google.com/drive/folders/${name}`,
      getFoldersByName: (n) => {
        const hit = subfolders.get(n);
        let used = false;
        return { hasNext: () => !!hit && !used, next: () => { used = true; return hit; } };
      },
      createFolder: (n) => { const f = makeFolder(n); subfolders.set(n, f); return f; },
      getFilesByName: (n) => {
        const hit = files.get(n);
        let used = false;
        return { hasNext: () => !!hit && !used, next: () => { used = true; return hit; } };
      },
      createFile: (n, content) => {
        const fileObj = {
          name: n,
          content: String(content),
          trashed: false,
          getBlob: () => ({ getDataAsString: () => fileObj.content }),
          setTrashed: (flag) => { fileObj.trashed = flag; if (flag) files.delete(n); }
        };
        files.set(n, fileObj);
        return fileObj;
      },
      _subfolders: subfolders,
      _files: files
    };
  };

  const rootFolder = makeFolder('EL600');
  const sheets = new Map();
  const makeSheet = (name, initialRows = []) => {
    const rows = initialRows.map((r) => [...r]);
    return {
      getName: () => name,
      getDataRange: () => ({ getValues: () => rows }),
      appendRow: (r) => rows.push([...r]),
      setFrozenRows: () => {},
      getLastColumn: () => (rows.length ? rows[0].length : 0),
      getRange: (row, col, nr, nc) => ({
        getValues: () => [rows[row - 1].slice(col - 1, col - 1 + nc)],
        setValues: (vals) => { for (let j = 0; j < nc; j++) rows[row - 1][col - 1 + j] = vals[0][j]; }
      }),
      _rows: rows
    };
  };
  sheets.set('最新豆', makeSheet('最新豆', [
    ['編號', '品名', '剩餘克數'],
    ['ETH-01', '衣索比亞 耶加雪菲', 1500],
    ['KEN-02', '肯亞 AA', 900]
  ]));

  const ctx = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => ({ SECRET: secret, FOLDER_ID: 'F1', SHEET_ID: 'S1' })[k] || ''
      })
    },
    DriveApp: { getFolderById: () => rootFolder },
    SpreadsheetApp: {
      openById: () => ({
        getName: () => '我的咖啡豆單',
        getSheetByName: (n) => sheets.get(n) || null,
        getSheets: () => Array.from(sheets.values()),
        insertSheet: (n) => { const s = makeSheet(n); sheets.set(n, s); return s; }
      })
    },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    MimeType: { PLAIN_TEXT: 'text/plain' },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({ setMimeType: () => ({ getContent: () => txt }) })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (_alg, str) => Array.from(crypto.createHash('sha256').update(str, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
      computeHmacSha256Signature: (msg, key) => Array.from(crypto.createHmac('sha256', key).update(msg, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
      formatDate: () => '20261217-130000'
    }
  });
  vm.runInContext(readFileSync(path.join(ROOT, 'apps-script', 'Code.gs'), 'utf8'), ctx);

  const mockFetch = async (_url, opts) => {
    const out = ctx.doPost({ postData: { contents: opts.body } });
    return { ok: true, status: 200, text: async () => out.getContent() };
  };
  const cfg = { url: 'https://script.google.com/macros/s/mock/exec', secret };

  // 1. ping
  const ping = await postToBridge(cfg, 'ping', {}, mockFetch);
  assert.equal(ping.ok, true);
  assert.equal(ping.folder_name, 'EL600');
  assert.equal(ping.bean_count, 2);

  // 2. test_write
  const tw = await postToBridge(cfg, 'test_write', {}, mockFetch);
  assert.equal(tw.ok, true);
  assert.equal(tw.cleaned, true);
  assert.equal(rootFolder._files.size, 0);

  // 3. catalog
  const cat = await postToBridge(cfg, 'catalog', {}, mockFetch);
  assert.equal(cat.beans.length, 2);
  // No date column: the row further down is the newer one and comes first.
  assert.deepEqual(cat.beans.map((b) => b.name), ['肯亞 AA', '衣索比亞 耶加雪菲']);

  // 4. upload + idempotent retry (must NOT duplicate RoastLog rows!)
  const uploadPayload = {
    session_id: '2026-12-17_1315_101',
    files: {
      'session.json': '{"ok":true}\n',
      'samples.csv': 'seq,elapsed_ms\n0,25\n',
      'roast_01.alog': "{'mode': 'C'}\n"
    },
    summary_rows: [{
      session_id: '2026-12-17_1315_101',
      batch: 1,
      roast_date: '2026-12-17',
      bean_id: 'ETH-01',
      bean_name: '衣索比亞 耶加雪菲',
      in_g: 400,
      charge_c: 195.0,
      crack_s: 480,
      drop_s: 600,
      drop_c: 208.5,
      dtr_pct: 20.0,
      tp_s: 92,
      tp_c: 88.4,
      auc: 512,
      shape_flags: 'crash',
      amb_c: 19,
      amb_rh: 94
    }]
  };
  const up1 = await postToBridge(cfg, 'upload', uploadPayload, mockFetch);
  assert.equal(up1.ok, true);
  assert.equal(up1.dedup, false);
  assert.equal(up1.rows_appended, 1);
  assert.equal(sheets.get('RoastLog')._rows.length, 2); // header + 1 row
  const [hdr, row] = sheets.get('RoastLog')._rows;
  assert.equal(hdr.length, row.length, 'header and row must have the same columns');
  assert.deepEqual(hdr.slice(0, 3), ['session_id', 'batch', 'roast_date'], 'original columns keep their order');
  assert.equal(row[hdr.indexOf('tp_s')], 92);
  assert.equal(row[hdr.indexOf('shape_flags')], 'crash');
  assert.equal(row[hdr.indexOf('amb_c')], 19);
  assert.equal(row[hdr.indexOf('amb_hpa')], '', 'no pressure sent: empty cell');
  assert.equal(row[hdr.indexOf('ror_fc')], '', 'missing metric is an empty cell');

  const up2 = await postToBridge(cfg, 'upload', uploadPayload, mockFetch);
  assert.equal(up2.ok, true);
  assert.equal(up2.dedup, true);
  assert.equal(sheets.get('RoastLog')._rows.length, 2); // STILL 2 rows, zero duplication!

  // 4b. An older 16-column RoastLog is extended in place; a custom 17th column stops the upload.
  const base16 = sheets.get('RoastLog')._rows[0].slice(0, 16);
  sheets.set('RoastLog', makeSheet('RoastLog', [base16]));
  const up3 = await postToBridge(cfg, 'upload', { ...uploadPayload, session_id: '2026-12-17_1400_001', summary_rows: [{ ...uploadPayload.summary_rows[0], session_id: '2026-12-17_1400_001' }] }, mockFetch);
  assert.equal(up3.ok, true);
  const [h3, r3] = sheets.get('RoastLog')._rows;
  assert.equal(h3.length, r3.length);
  assert.equal(r3[h3.indexOf('tp_s')], 92);
  sheets.set('RoastLog', makeSheet('RoastLog', [[...base16, '我的備註']]));
  await assert.rejects(
    () => postToBridge(cfg, 'upload', { ...uploadPayload, session_id: '2026-12-17_1400_002', summary_rows: [{ ...uploadPayload.summary_rows[0], session_id: '2026-12-17_1400_002' }] }, mockFetch),
    /第 17 欄表頭是「我的備註」/
  );
  assert.equal(sheets.get('RoastLog')._rows.length, 1, 'nothing written under a mismatched header');
  // The refused upload left no receipt: after the sheet is fixed (here: an empty hand-made
  // tab), the same upload is retried and its rows do arrive.
  sheets.set('RoastLog', makeSheet('RoastLog', []));
  const retry = await postToBridge(cfg, 'upload', { ...uploadPayload, session_id: '2026-12-17_1400_002', summary_rows: [{ ...uploadPayload.summary_rows[0], session_id: '2026-12-17_1400_002' }] }, mockFetch);
  assert.equal(retry.dedup, false, 'a refused upload must not count as done');
  assert.equal(sheets.get('RoastLog')._rows.length, 2, 'empty tab gets the header, then the row');
  assert.equal(sheets.get('RoastLog')._rows[0][0], 'session_id');

  // 5. Wrong secret must be rejected
  await assert.rejects(
    () => postToBridge({ url: cfg.url, secret: 'wrong-secret' }, 'ping', {}, mockFetch),
    /金鑰驗證失敗/
  );
});
