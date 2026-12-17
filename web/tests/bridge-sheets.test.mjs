// Apps Script bridge with two spreadsheets: the bean list (another account's file, shared
// with this account as Viewer: read only) and the log (this account's own file: RoastLog).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';

import { postToBridge } from '../src/sync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = 'two-sheet-secret-0123456789abcdef0123';
const bytes = (buf) => Array.from(buf).map((b) => (b > 127 ? b - 256 : b));

function makeSpreadsheet(name, tabs, readOnly = false) {
  const deny = () => { throw new Error('您沒有編輯這個範圍的權限'); };
  const sheets = new Map();
  const makeTab = (tab, rows = []) => ({
    getName: () => tab,
    getDataRange: () => ({ getValues: () => rows }),
    appendRow: (r) => (readOnly ? deny() : rows.push([...r])),
    setFrozenRows: () => {},
    getLastColumn: () => (rows.length ? rows[0].length : 0),
    getRange: (row, col, nr, nc) => ({
      getValues: () => [rows[row - 1].slice(col - 1, col - 1 + nc)],
      setValues: (vals) => { if (readOnly) deny(); for (let j = 0; j < nc; j++) rows[row - 1][col - 1 + j] = vals[0][j]; }
    }),
    _rows: rows
  });
  for (const [tab, rows] of Object.entries(tabs)) sheets.set(tab, makeTab(tab, rows));
  return {
    getName: () => name,
    getSheetByName: (n) => sheets.get(n) || null,
    getSheets: () => Array.from(sheets.values()),
    insertSheet: (n) => { if (readOnly) deny(); const s = makeTab(n); sheets.set(n, s); return s; },
    _sheets: sheets
  };
}

function bridge(props, { logReadOnly = false, logTabs = {} } = {}) {
  const files = new Map();
  const folder = {
    getName: () => 'EL600',
    getUrl: () => 'https://drive.google.com/drive/folders/EL600',
    getFoldersByName: () => ({ hasNext: () => false }),
    createFolder: () => folder,
    getFilesByName: () => ({ hasNext: () => false }),
    createFile: (n, c) => { const f = { getBlob: () => ({ getDataAsString: () => String(c) }), setTrashed: () => files.delete(n) }; files.set(n, f); return f; }
  };
  const books = {
    BEAN: makeSpreadsheet('A 的豆單', { 最新豆: [['編號', '品名', '剩餘克數'], ['ETH-01', '耶加雪菲', 1500]] }),
    LOG: makeSpreadsheet('B 的烘焙紀錄', logTabs, logReadOnly)
  };
  const ctx = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || '' }) },
    DriveApp: { getFolderById: () => folder },
    SpreadsheetApp: {
      openById: (id) => {
        if (!books[id]) throw new Error(`no spreadsheet ${id}`);
        return books[id];
      }
    },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    MimeType: { PLAIN_TEXT: 'text/plain' },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: (t) => ({ setMimeType: () => ({ getContent: () => t }) }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (_a, s) => bytes(crypto.createHash('sha256').update(s, 'utf8').digest()),
      computeHmacSha256Signature: (m, k) => bytes(crypto.createHmac('sha256', k).update(m, 'utf8').digest()),
      formatDate: () => '20261218-090000'
    }
  });
  vm.runInContext(readFileSync(path.join(ROOT, 'apps-script', 'Code.gs'), 'utf8'), ctx);
  const fetch = async (_u, o) => ({ ok: true, status: 200, text: async () => ctx.doPost({ postData: { contents: o.body } }).getContent() });
  const call = (action, payload = {}) => postToBridge({ url: 'https://script.google.com/macros/s/mock/exec', secret: SECRET }, action, payload, fetch);
  return { call, books };
}

const PROPS = { SECRET, FOLDER_ID: 'F', BEAN_SHEET_ID: 'BEAN', LOG_SHEET_ID: 'LOG' };
const ROW = { session_id: 'S1', batch: 1, roast_date: '2026-12-18', bean_id: 'ETH-01', bean_name: '耶加雪菲', in_g: 400, crack_s: 480, drop_s: 600 };

test('bean list read from the Viewer-shared sheet; RoastLog written only to the own log sheet', async () => {
  const { call, books } = bridge(PROPS);
  const ping = await call('ping');
  assert.equal(ping.bean_sheet_name, 'A 的豆單');
  assert.equal(ping.log_sheet_name, 'B 的烘焙紀錄');
  assert.equal(ping.bean_count, 1);
  const cat = await call('catalog');
  assert.equal(cat.beans[0].name, '耶加雪菲');
  const up = await call('upload', { session_id: 'S1', files: { 'session.json': '{}\n' }, summary_rows: [ROW] });
  assert.equal(up.rows_appended, 1);
  assert.equal(books.LOG._sheets.get('RoastLog')._rows.length, 2, 'header + row in the log sheet');
  assert.deepEqual([...books.BEAN._sheets.keys()], ['最新豆'], 'bean sheet untouched');
  assert.equal(books.BEAN._sheets.get('最新豆')._rows.length, 2);
});

test('a log sheet this account can only view is refused by the connection test, with or without RoastLog', async () => {
  await assert.rejects(() => bridge(PROPS, { logReadOnly: true }).call('ping'), /紀錄試算表無法寫入/);
  const header = [['session_id', 'batch', 'roast_date']];
  await assert.rejects(() => bridge(PROPS, { logReadOnly: true, logTabs: { RoastLog: header } }).call('ping'), /紀錄試算表無法寫入/);
  const ok = bridge(PROPS, { logTabs: { RoastLog: [['session_id', 'batch', 'roast_date']] } });
  assert.equal((await ok.call('ping')).ok, true, 'a writable sheet passes');
  assert.equal(ok.books.LOG._sheets.get('RoastLog')._rows[0][0], 'session_id', 'the probe write leaves the header as it was');
});

test('missing log sheet setting is refused; one-sheet setups keep working; same tab twice is refused', async () => {
  await assert.rejects(() => bridge({ SECRET, FOLDER_ID: 'F', BEAN_SHEET_ID: 'BEAN' }).call('ping'), /LOG_SHEET_ID/);
  const legacy = bridge({ SECRET, FOLDER_ID: 'F', SHEET_ID: 'BEAN' });
  assert.equal((await legacy.call('ping')).bean_count, 1);
  await legacy.call('upload', { session_id: 'S2', files: { 'session.json': '{}\n' }, summary_rows: [{ ...ROW, session_id: 'S2' }] });
  assert.ok(legacy.books.BEAN._sheets.get('RoastLog'), 'one sheet: RoastLog is a tab next to 最新豆');
  await assert.rejects(() => bridge({ ...PROPS, LOG_SHEET_ID: 'BEAN', LOG_TAB: '最新豆' }).call('ping'), /不能是同一個頁籤/);
});
