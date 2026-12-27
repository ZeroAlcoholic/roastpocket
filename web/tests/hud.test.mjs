import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtClock, saveState, heroSubline, timerState, coachText } from '../src/hud.js';

test('clock: mm:ss, never negative', () => {
  assert.equal(fmtClock(0), '00:00');
  assert.equal(fmtClock(605.9), '10:05');
  assert.equal(fmtClock(-3), '00:00');
});

test('save indicator: quiet while saving keeps up, words only when it falls behind', () => {
  assert.deepEqual(saveState({ active: false, savedSlot: -1, nextSlot: 0 }), { text: '', level: 'idle' });
  assert.deepEqual(saveState({ active: true, savedSlot: 99, nextSlot: 100 }), { text: '', level: 'ok' });
  assert.deepEqual(saveState({ active: true, savedSlot: 96, nextSlot: 100 }), { text: '', level: 'ok' }, '3 s behind is normal');
  assert.deepEqual(saveState({ active: true, savedSlot: 95, nextSlot: 100 }), { text: '存檔落後 4 秒', level: 'warn' });
  assert.equal(saveState({ active: true, savedSlot: -1, nextSlot: 2 }).level, 'ok', 'first writes in flight');
  assert.deepEqual(saveState({ active: true, savedSlot: -1, nextSlot: 5 }), { text: '存檔落後 5 秒', level: 'warn' }, 'nothing stored after 5 s says so');
});

test('subline: outdoor air when the reading is live, missing-age when stale, no link timing', () => {
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0 }), '');
  assert.equal(heroSubline({ latestOk: false, lastOk: { tSec: 100, tempC: 201.26 }, nowSec: 104.4 }), '缺測 4 秒 · 上次 201.3°');
  assert.equal(heroSubline({ latestOk: false, lastOk: null, nowSec: 9 }), '等待讀值');
  // After first crack the line counts from it; a missing reading still wins (it needs action).
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, sinceFcSec: 75.6 }), '一爆後 01:15');
  assert.equal(heroSubline({ latestOk: false, lastOk: { tSec: 100, tempC: 201.26 }, nowSec: 104.4, sinceFcSec: 75 }), '缺測 4 秒 · 上次 201.3°');
  // With the first-crack temperature known, the rise since it follows the time; unknown, it is left out.
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, sinceFcSec: 75, riseC: 8.44 }), '一爆後 01:15 +8.4°');
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, sinceFcSec: 75, fcApprox: true, riseC: -0.3 }), '一爆後≈ 01:15 −0.3°');
  assert.equal(heroSubline({ latestOk: true, lastOk: null, nowSec: 0, sinceFcSec: 75, riseC: null }), '一爆後 01:15');
});

test('timer: counts from charge in a batch, from drop between batches, from start before the first', () => {
  const base = { active: true, nowMs: 700000, chargeMs: 100000, lastDropMs: 640000 };
  assert.deepEqual(timerState({ ...base, live: true, batch: 2 }), { label: '第 2 鍋', value: '10:00' });
  assert.deepEqual(timerState({ ...base, live: false, batch: 2 }), { label: '下豆後', value: '01:00' });
  assert.deepEqual(timerState({ ...base, live: false, batch: 0, lastDropMs: null }), { label: '預熱', value: '11:40' });
  assert.deepEqual(timerState({ active: false }), { label: '時間', value: '00:00' });
});

test('coach: development first, then turning point, then waiting', () => {
  const dev = { devSec: 75, dtrPct: 12.34, eta18Sec: 120, eta20Sec: 140 };
  const base = { active: true, live: true, batch: 1, chargeMs: 0, yellowMs: null };
  assert.equal(coachText({ ...base, dev, tp: { tempC: 90, tMs: 60000 } }), '一爆後 01:15 · 12.3% · 20%→02:20');
  assert.equal(coachText({ ...base, dev: null, tp: { tempC: 90.04, tMs: 72000 }, yellowMs: 1 }), '回溫點 90.0° @ 01:12 · 已轉黃');
  assert.equal(coachText({ ...base, dev: null, tp: null }), '第 1 鍋 · 等回溫點');
  assert.equal(coachText({ ...base, live: false, batch: 3 }), '第 3 鍋完成 · 點此看摘要');
  assert.equal(coachText({ active: false }), '連 EL600 後開場');
});

test('top-bar clock: 24-hour HH:MM, zero padded', async () => {
  const { clockText } = await import('../src/hud.js');
  assert.equal(clockText(new Date(2026, 0, 2, 7, 5)), '07:05');
  assert.equal(clockText(new Date(2026, 0, 2, 23, 59)), '23:59');
  assert.equal(clockText(new Date(2026, 0, 2, 0, 0)), '00:00');
});
