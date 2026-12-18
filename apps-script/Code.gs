/**
 * EL600 Personal Google Drive & Sheets Bridge (Google Apps Script)
 *
 * Scope locked strictly to:
 *   1. Read-only bean list ("最新豆" tab) in the bean spreadsheet. It may belong to another
 *      Google account that shares it with this one as Viewer: it is never written.
 *   2. Append-only session folders inside ONE Drive folder (FOLDER_ID/sessions/)
 *   3. Append-only batch summary rows in ONE tab ("RoastLog") of the log spreadsheet, which
 *      this account owns or can edit.
 *
 * Required Script Properties (Project Settings -> Script Properties):
 *   SECRET        : 32+ char random secret (rotate here in 10s if old phone is lost)
 *   FOLDER_ID     : Google Drive folder ID for EL600/
 *   BEAN_SHEET_ID : spreadsheet with the bean list (read only)
 *   LOG_SHEET_ID  : spreadsheet that receives RoastLog rows (this account must be able to edit)
 *   (Older setups: SHEET_ID alone stands for both.)
 * Optional Script Properties:
 *   BEAN_TAB  : Defaults to "最新豆"
 *   LOG_TAB   : Defaults to "RoastLog"
 */

var MAX_SKEW_MS = 10 * 60 * 1000; // +-10 minutes replay window

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonOut({ ok: false, error: '空白請求內容' });
    }
    var req = JSON.parse(e.postData.contents);
    var cfg = getConfig_();
    verifyAuth_(req, cfg.secret);

    var action = String(req.action || '');
    var payload = req.payload || {};

    if (action === 'ping') {
      return jsonOut(handlePing_(cfg));
    }
    if (action === 'test_write') {
      return jsonOut(handleTestWrite_(cfg));
    }
    if (action === 'catalog') {
      return jsonOut(handleCatalog_(cfg));
    }
    if (action === 'upload') {
      return jsonOut(handleUpload_(cfg, payload, req.payload_sha256));
    }
    return jsonOut({ ok: false, error: '不支援的操作: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  var secret = (props.getProperty('SECRET') || '').trim();
  var folderId = (props.getProperty('FOLDER_ID') || '').trim();
  var legacy = (props.getProperty('SHEET_ID') || '').trim();
  var beanSheetId = (props.getProperty('BEAN_SHEET_ID') || '').trim() || legacy;
  var logSheetId = (props.getProperty('LOG_SHEET_ID') || '').trim() || legacy;
  if (!secret || !folderId || !beanSheetId || !logSheetId) {
    throw new Error('請先於指令碼屬性設定 SECRET、FOLDER_ID、BEAN_SHEET_ID、LOG_SHEET_ID');
  }
  var beanTab = (props.getProperty('BEAN_TAB') || '最新豆').trim();
  var logTab = (props.getProperty('LOG_TAB') || 'RoastLog').trim();
  if (beanSheetId === logSheetId && beanTab === logTab) {
    throw new Error('BEAN_TAB 與 LOG_TAB 不能是同一個頁籤');
  }
  return {
    secret: secret,
    folderId: folderId,
    beanSheetId: beanSheetId,
    logSheetId: logSheetId,
    beanTab: beanTab,
    logTab: logTab
  };
}

function verifyAuth_(req, secret) {
  var ts = Number(req.ts);
  if (!ts || Math.abs(Date.now() - ts) > MAX_SKEW_MS) {
    throw new Error('請求時間戳逾時，請確認手機時間');
  }
  var payloadJson = JSON.stringify(req.payload || {});
  var actualSha = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, payloadJson, Utilities.Charset.UTF_8));
  if (actualSha !== String(req.payload_sha256 || '')) {
    throw new Error('內容摘要不符');
  }
  var msg = String(req.action || '') + ':' + ts + ':' + actualSha;
  var expectedSig = bytesToHex_(Utilities.computeHmacSha256Signature(msg, secret, Utilities.Charset.UTF_8));
  if (!safeEqual_(expectedSig, String(req.sig || ''))) {
    throw new Error('金鑰驗證失敗');
  }
}

function handlePing_(cfg) {
  var folder = DriveApp.getFolderById(cfg.folderId);
  var beanSs = SpreadsheetApp.openById(cfg.beanSheetId);
  var beans = readBeans_(beanSs, cfg.beanTab);
  var logSs = SpreadsheetApp.openById(cfg.logSheetId);
  assertLogWritable_(logSs, cfg.logTab);
  return {
    ok: true,
    folder_name: folder.getName(),
    bean_sheet_name: beanSs.getName(),
    log_sheet_name: logSs.getName(),
    bean_tab: cfg.beanTab,
    bean_count: beans.length,
    server_utc: new Date().toISOString()
  };
}

// The log spreadsheet must be writable by the account the script runs as. Checked at ping by
// an actual write (the RoastLog tab is created, or its first cell rewritten with its own
// value), so a Viewer-only share is reported by the connection test, not by the first
// upload. A permission lookup would miss shared drives and group shares; a write does not.
function assertLogWritable_(ss, tabName) {
  try {
    var sheet = ss.getSheetByName(tabName);
    if (sheet && sheet.getLastColumn() > 0) {
      var a1 = sheet.getRange(1, 1, 1, 1);
      a1.setValues(a1.getValues());
    } else {
      ensureLogSheet_(ss, tabName);
    }
  } catch (err) {
    throw new Error('紀錄試算表無法寫入：LOG_SHEET_ID 要是本帳號可編輯的試算表（' + (err && err.message ? err.message : err) + '）');
  }
  // Header check (its own message) once writing is known to work.
  ensureLogSheet_(ss, tabName);
}

function handleTestWrite_(cfg) {
  var folder = DriveApp.getFolderById(cfg.folderId);
  var stamp = new Date().toISOString();
  var content = JSON.stringify({ el600_self_test: true, utc: stamp }) + '\n';
  var expectedSha = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, content, Utilities.Charset.UTF_8));
  var file = folder.createFile('_el600_connection_test.json', content, MimeType.PLAIN_TEXT);
  var readBack = file.getBlob().getDataAsString('UTF-8');
  var actualSha = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, readBack, Utilities.Charset.UTF_8));
  file.setTrashed(true);
  if (actualSha !== expectedSha) {
    throw new Error('寫入回讀摘要不符');
  }
  return {
    ok: true,
    folder_name: folder.getName(),
    verified_sha256: actualSha,
    cleaned: true
  };
}

function handleCatalog_(cfg) {
  var ss = SpreadsheetApp.openById(cfg.beanSheetId);
  var beans = readBeans_(ss, cfg.beanTab);
  return {
    ok: true,
    updated_utc: Date.now(),
    beans: beans
  };
}

function handleUpload_(cfg, payload, payloadSha) {
  var sessionId = String(payload.session_id || '').replace(/[^A-Za-z0-9_\-]/g, '');
  if (!sessionId) throw new Error('缺少有效的 session_id');
  var files = payload.files || {};
  var summaryRows = payload.summary_rows || [];

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    // Sheet first: a header problem must stop the upload before anything is written, or the
    // receipt would mark the session as done and a retry would never append its rows.
    var logSheet = summaryRows.length > 0 ? ensureLogSheet_(SpreadsheetApp.openById(cfg.logSheetId), cfg.logTab) : null;
    var rootFolder = DriveApp.getFolderById(cfg.folderId);
    var sessionsFolder = getOrCreateSubfolder_(rootFolder, 'sessions');
    var sessionFolder = getOrCreateSubfolder_(sessionsFolder, sessionId);

    // Idempotent check: if _receipt.txt matches payloadSha, skip duplicate writes & sheet rows.
    var existingReceipt = findFileByName_(sessionFolder, '_receipt.txt');
    if (existingReceipt) {
      var prevSha = existingReceipt.getBlob().getDataAsString('UTF-8').trim();
      if (prevSha === payloadSha) {
        return {
          ok: true,
          dedup: true,
          session_id: sessionId,
          folder_url: sessionFolder.getUrl()
        };
      }
      // Different revision for same sessionId -> save into versioned subfolder to avoid overwriting.
      sessionFolder = getOrCreateSubfolder_(sessionFolder, 'rev-' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMdd-HHmmss'));
    }

    // A retry after a run that stopped half way (timeout, quota) finds some files already
    // there and no receipt: those files are kept, not written twice.
    var retry = !existingReceipt;
    var written = [];
    for (var name in files) {
      if (!Object.prototype.hasOwnProperty.call(files, name)) continue;
      if (!/^[A-Za-z0-9_.\-]+$/.test(name) || name === '_receipt.txt') continue;
      if (retry && findFileByName_(sessionFolder, name)) continue;
      sessionFolder.createFile(name, String(files[name]), MimeType.PLAIN_TEXT);
      written.push(name);
    }
    // Append batch summary rows to RoastLog tab.
    if (logSheet) {
      var folderUrl = sessionFolder.getUrl();
      var already = retry ? loggedBatches_(logSheet, sessionId) : {};
      for (var i = 0; i < summaryRows.length; i++) {
        var r = summaryRows[i];
        if (already[String(r.batch)]) continue;
        logSheet.appendRow(sheetSafe_([
          sessionId,
          r.batch || '',
          r.roast_date || '',
          r.bean_id || '',
          r.bean_name || '',
          r.in_g !== undefined ? r.in_g : '',
          '', // out_g (fill post-roast in Sheets)
          '', // loss_pct (formula in Sheets)
          r.charge_c !== undefined ? r.charge_c : '',
          r.crack_s !== undefined ? r.crack_s : '',
          r.drop_s !== undefined ? r.drop_s : '',
          r.drop_c !== undefined ? r.drop_c : '',
          r.dtr_pct !== undefined ? r.dtr_pct : '',
          '', // cup_score (fill after resting)
          '', // notes
          folderUrl
        ].concat(METRIC_COLUMNS.map(function (k) { return r[k] !== undefined ? r[k] : ''; }))));
      }
    }

    // Receipt last: it marks the whole upload (files and rows) as done.
    sessionFolder.createFile('_receipt.txt', payloadSha + '\n', MimeType.PLAIN_TEXT);

    return {
      ok: true,
      dedup: false,
      session_id: sessionId,
      written_files: written,
      rows_appended: summaryRows.length,
      folder_url: sessionFolder.getUrl()
    };
  } finally {
    lock.releaseLock();
  }
}

var BEAN_LIST_MAX = 20;

// A sheet date cell as a number to sort by: a Date, or text such as 2026/11/02. Anything
// else (empty, a note) sorts as oldest.
function dateMs_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? 0 : v.getTime();
  if (Object.prototype.toString.call(v) === '[object Date]') return Number(v) || 0;
  var m = String(v || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : 0;
}

function readBeans_(ss, tabName) {
  // No guessing another tab: with one spreadsheet for both lists, that could be RoastLog.
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) throw new Error('豆單試算表找不到頁籤「' + tabName + '」：請確認名稱，或在指令碼屬性設定 BEAN_TAB');
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var headers = values[0].map(function (h) { return String(h || '').trim(); });
  var idCol = findCol_(headers, ['豆款ID', '編號', 'ID', 'id', '批號', 'bean_id']);
  var nameCol = findCol_(headers, ['品名', '豆名', '豆款', '名稱', 'name', '豆子']);
  var remCol = findCol_(headers, ['剩餘', '餘量', '克數', '庫存', '重量', 'remain']);
  var countryCol = findCol_(headers, ['國家', '產國', '國別']);
  var processCol = findCol_(headers, ['處理法', '處理方式', '處理']);
  if (nameCol < 0) nameCol = 0;

  // label: what the phone's narrow list shows (name + process).
  // name:  what goes into the records (country + name + process).
  // A part already written inside the name column is not repeated.
  var cell = function (row, col) { return col >= 0 && col !== nameCol ? String(row[col] || '').trim() : ''; };
  // Newest first, and only the newest BEAN_LIST_MAX: the phone's list is for picking what was
  // bought lately, not for scrolling the whole purchase history. Newest = latest date in the
  // date column; rows with the same date, with no date, or a sheet with no date column keep
  // the rule "further down the sheet is newer".
  var dateCol = findCol_(headers, ['日期', 'date']);
  var order = [];
  for (var i = 1; i < values.length; i++) order.push({ r: i, t: dateCol >= 0 ? dateMs_(values[i][dateCol]) : 0 });
  order.sort(function (a, b) { return (b.t - a.t) || (b.r - a.r); });

  var list = [];
  var seen = {};
  for (var k = 0; k < order.length && list.length < BEAN_LIST_MAX; k++) {
    var r = order[k].r;
    var row = values[r];
    var base = String(row[nameCol] || '').trim();
    if (!base) continue;
    var process = cell(row, processCol);
    var country = cell(row, countryCol);
    var label = process && base.indexOf(process) === -1 ? base + ' ' + process : base;
    var name = country && label.indexOf(country) === -1 ? country + ' ' + label : label;
    // No id column: the full name is the id. A row number would point at another bean as
    // soon as a row is added above it or the list is sorted.
    var id = (idCol >= 0 ? String(row[idCol] || '').trim() : '') || name;
    // The same bean bought twice (two rows) is one entry in the list.
    if (seen[id]) continue;
    seen[id] = true;
    list.push({ id: id, name: name, label: label, process: process, remain: remCol >= 0 ? row[remCol] : '' });
  }
  return list;
}

// Profile metrics appended after the original 16 columns (same order as the values above).
var BASE_COLUMNS = [
  'session_id', 'batch', 'roast_date', 'bean_id', 'bean_name',
  'in_g', 'out_g', 'loss_pct', 'charge_c', 'crack_s',
  'drop_s', 'drop_c', 'dtr_pct', 'cup_score', 'notes', 'drive_folder_url'
];
var METRIC_COLUMNS = [
  'tp_s', 'tp_c', 'dry_s', 'dry_src', 'fc_c', 'dev_s', 'dev_dt_c',
  'dry_pct', 'maillard_pct', 'dev_pct', 'ror_fc', 'ror_drop', 'auc', 'shape_flags',
  'amb_c', 'amb_rh', 'amb_hpa', 'sc_s', 'sc_c'
];

// Text from the phone (bean names come from another account's sheet) is written as text:
// a leading = + - @ would otherwise make Sheets run it as a formula.
function sheetSafe_(row) {
  return row.map(function (v) {
    return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v;
  });
}

// Batches of this session already in RoastLog (column A session id, column B batch).
function loggedBatches_(sheet, sessionId) {
  var seen = {};
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][0]) === sessionId) seen[String(values[i][1])] = true;
  }
  return seen;
}

function ensureLogSheet_(ss, tabName) {
  var sheet = ss.getSheetByName(tabName);
  var header = BASE_COLUMNS.concat(METRIC_COLUMNS);
  if (!sheet || sheet.getLastColumn() === 0) {
    // New tab, or an empty tab made by hand: write the header.
    if (!sheet) sheet = ss.insertSheet(tabName);
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
  } else {
    // Values are written by position, so the existing header must be a prefix of ours.
    // An older RoastLog is extended in place; any other header stops the upload with a reason.
    var have = sheet.getLastColumn();
    var current = sheet.getRange(1, 1, 1, have).getValues()[0];
    for (var i = 0; i < have; i++) {
      if (i >= header.length || String(current[i]) !== header[i]) {
        throw new Error('RoastLog 第 ' + (i + 1) + ' 欄表頭是「' + current[i] + '」，預期「' + (header[i] || '（無）') +
          '」。請把自訂欄位移到其他頁籤，或刪除 RoastLog 頁籤讓系統重建。');
      }
    }
    if (have < header.length) {
      sheet.getRange(1, have + 1, 1, header.length - have).setValues([header.slice(have)]);
    }
  }
  return sheet;
}

function findCol_(headers, keywords) {
  for (var k = 0; k < keywords.length; k++) {
    for (var i = 0; i < headers.length; i++) {
      if (headers[i].toLowerCase().indexOf(keywords[k].toLowerCase()) !== -1) return i;
    }
  }
  return -1;
}

function getOrCreateSubfolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function findFileByName_(folder, name) {
  var it = folder.getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}

function bytesToHex_(bytes) {
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
