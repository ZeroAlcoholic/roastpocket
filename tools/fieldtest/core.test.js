import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc16, READ_TEMP, parseReply } from './modbus.js';
import { baudRegs } from './ch340.js';
import { Stats, slotAt, summarize } from './stats.js';
import { withTimeout, isCh340, awaitReply } from './usb.js';

const row = (slot, t_ms, status, extra = {}) => ({
  slot, t_ms, status, temp_c: extra.temp ?? '', note: extra.note ?? '', battery_pct: extra.batt ?? 84,
});

test('摘要：斷線被記錄，並算出斷線前 30 秒升溫率', () => {
  const rows = [];
  for (let s = 0; s < 40; s++) rows.push(row(s, s * 1000, 'ok', { temp: 26 + s * 0.1 })); // 6°C/分
  rows.push(row('', 39500, 'note', { note: '斷線：Android 回報 USB 裝置消失' }));
  for (let s = 40; s < 120; s++) rows.push(row(s, s * 1000, 'no_device'));
  const s = summarize(rows);
  assert.equal(s.disconnects.length, 1);
  assert.equal(s.disconnects[0].rate_c_per_min_before, 6);
  assert.equal(s.verdict, '不合格');
  assert.equal(s.maxGapSeconds, 80);
});

test('摘要：120 秒全有效且無斷線才合格', () => {
  const rows = [];
  for (let s = 0; s < 120; s++) rows.push(row(s, s * 1000, 'ok', { temp: 30 }));
  const s = summarize(rows);
  assert.equal(s.verdict, '合格');
  assert.equal(s.disconnects.length, 0);
  rows[50].status = 'timeout';
  assert.equal(summarize(rows).verdict, '不合格'); // 2 分鐘內一秒都不能缺
});

test('withTimeout：卡住的 USB 送出會在時限內報錯，正常的照常回傳', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20, '送出'), /送出 逾時 20 ms/);
  assert.equal(await withTimeout(Promise.resolve('ok'), 20, '送出'), 'ok');
});

test('只接受 CH340 1a86:7523', () => {
  assert.equal(isCh340({ vendorId: 0x1a86, productId: 0x7523 }), true);
  assert.equal(isCh340({ vendorId: 0x1a86, productId: 0x5523 }), false);
});

test('計時器提早不到 1 ms 觸發時不重記同一槽（實測 CSV 曾出現重複槽 62、87、94、96）', () => {
  assert.equal(slotAt(62999.6, 0, 62), null);
  assert.equal(slotAt(63000.4, 0, 62), 63);
  assert.equal(slotAt(65000, 0, 62), 65); // 跳過的 63、64 由呼叫端記為 missed
  assert.equal(slotAt(0, 0, -1), 0);
});

const withCrc = (bytes) => {
  const c = crc16(bytes);
  return [...bytes, c & 0xff, c >> 8];
};

test('固定讀取指令的 CRC 與規格一致（D4 36）', () => {
  assert.deepEqual([...READ_TEMP], withCrc([1, 3, 1, 1, 0, 1]));
});

test('規格範例 01 03 02 00 E0 B9 CC 解為 22.4°C', () => {
  assert.deepEqual(parseReply([1, 3, 2, 0, 0xe0, 0xb9, 0xcc]), { status: 'ok', raw: 224, tempC: 22.4 });
});

test('分段到達時回報 incomplete，不誤判', () => {
  const full = [1, 3, 2, 0, 0xe0, 0xb9, 0xcc];
  for (let n = 0; n < 7; n++) assert.equal(parseReply(full.slice(0, n)).status, 'incomplete');
});

test('CRC 錯、站號錯、功能碼錯、位元組數錯、多出殘包都擋下', () => {
  assert.deepEqual(parseReply([1, 3, 2, 0, 0xe0, 0xb9, 0xcd]), { status: 'bad', reason: 'crc' });
  assert.deepEqual(parseReply(withCrc([2, 3, 2, 0, 0xe0])), { status: 'bad', reason: 'station' });
  assert.deepEqual(parseReply(withCrc([1, 4, 2, 0, 0xe0])), { status: 'bad', reason: 'function' });
  assert.deepEqual(parseReply(withCrc([1, 3, 4, 0, 0xe0])), { status: 'bad', reason: 'bytecount' });
  assert.deepEqual(parseReply([1, 3, 2, 0, 0xe0, 0xb9, 0xcc, 1]), { status: 'bad', reason: 'length' });
});

test('Modbus 例外回應 01 83 02 C0 F1', () => {
  assert.deepEqual(parseReply([1, 0x83, 2, 0xc0, 0xf1]), { status: 'exception', code: 2 });
  assert.deepEqual(parseReply([1, 0x83, 2, 0xc0, 0xf0]), { status: 'bad', reason: 'crc' });
});

test('負值依有號 16 位元解讀', () => {
  assert.equal(parseReply(withCrc([1, 3, 2, 0xff, 0xf6])).tempC, -1);
});

test('19200 鮑率暫存器值與 Ch34xSerialDriver 換算一致', () => {
  // 1532620800/19200=79824 → >>3=9978，除數 2；0x10000-9978=0xD906；除數|0x80=0x82
  assert.deepEqual(baudRegs(19200), [0xd982, 0x06]);
  assert.throws(() => baudRegs(1));
});

test('統計：最長缺口與合格判定（雙側）', () => {
  const pass = new Stats();
  for (let i = 0; i < 600; i++) pass.add(i === 300 ? 'timeout' : 'ok');
  assert.equal(pass.maxGap, 1);
  assert.equal(pass.verdict(), '合格');

  const gap3 = new Stats();
  for (let i = 0; i < 600; i++) gap3.add(i >= 100 && i < 103 ? 'timeout' : 'ok');
  assert.equal(gap3.maxGap, 3);
  assert.equal(gap3.verdict(), '不合格');

  const twoGaps = new Stats();
  for (let i = 0; i < 600; i++) twoGaps.add(i === 10 || i === 20 ? 'missed' : 'ok');
  assert.equal(twoGaps.verdict(), '不合格'); // 598/600 < 599/600
});

test('背景節流：sleep 被拉長到 1 秒時，已到的回應仍判為 ok（審查發現 A）', async () => {
  let clock = 0;
  const buf = [];
  const sleep = async () => { clock += 1000; buf.push(1, 3, 2, 0, 0xe0, 0xb9, 0xcc); };
  const res = await awaitReply(() => buf, 0, 400, () => clock, sleep);
  assert.equal(res.status, 'ok');
});

test('背景節流：真的沒有回應時仍判逾時（反例）', async () => {
  let clock = 0;
  const res = await awaitReply(() => [], 0, 400, () => clock, async () => { clock += 1000; });
  assert.equal(res.status, 'incomplete');
});
