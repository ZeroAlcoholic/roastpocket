// A forgotten 結束 still closes the session (and a session that is in use never does).
import test from 'node:test';
import assert from 'node:assert/strict';

import { autoCloseReason, closeOnOpenReason, lastActivityUtc, lastHotUtc, IDLE_CLOSE_MS, FAIL_GRACE_MS, AUTO_CLOSE_TEXT } from '../src/autoclose.js';
import { RoastStateMachine, HOLD_MS } from '../src/roast.js';
import { buildSessionPackage } from '../src/sync.js';
import { closedMeta } from '../src/archive.js';

const T0 = Date.UTC(2026, 11, 19, 1, 0, 0);
const MIN = 60000;

// Marks at wall times T0 + minutes; the session clock runs with the wall clock.
function session(marks) {
  const m = new RoastStateMachine();
  for (const [type, min, value] of marks) {
    const ms = min * MIN;
    const ev = m.record(type, { pressMs: ms, confirmMs: ms + HOLD_MS + 50, utcMs: T0 + ms, value });
    assert.ok(ev, `${type} at ${min} min refused`);
  }
  return m.events;
}

// Readings every 5 s from 0 to `toMin` minutes, wall time T0 + t; tempAt(min) gives °C or
// null for a failed read.
function readings(toMin, tempAt, fromMin = 0) {
  const out = [];
  for (let sec = fromMin * 60; sec <= toMin * 60; sec += 5) {
    const c = tempAt(sec / 60);
    out.push({ slot: sec, tMs: sec * 1000, wallUtc: new Date(T0 + sec * 1000).toISOString(), status: c === null ? 'no_device' : 'ok', tempC: c });
  }
  return out;
}
const at = (min) => T0 + min * MIN;
const run = (events, samples, nowMin) => autoCloseReason({ events, samples, nowUtc: at(nowMin), startedUtc: T0 });

test('roaster switched off after the last batch: closes 60 min after the last hot reading, once a cold reading is seen', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  const s = readings(80, (min) => (min <= 20 ? 190 : 60));
  assert.equal(lastHotUtc(s), at(20));
  assert.equal(run(ev, s.filter((r) => r.tMs <= 79.9 * MIN), 79.99), null);
  assert.equal(run(ev, s, 80), 'idle');
});

test('a long break with the roaster still hot never closes: the next charge must still be detected', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  assert.equal(run(ev, readings(180, () => 200), 180), null);
});

test('readings failing (unplugged, switched off): closes only after they have failed for the grace time', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  // Hot to minute 20, then no adapter.
  const s = readings(95, (min) => (min <= 20 ? 200 : null));
  assert.equal(run(ev, s.filter((r) => r.tMs <= 80 * MIN), 80), 'idle', 'failing since minute 20, idle since minute 20');
  // Failing only for the last 5 minutes (the page was frozen and the adapter is coming back).
  const frozen = readings(20, () => 200).concat(readings(95, () => null, 90));
  assert.equal(run(ev, frozen, 95), null, 'a wake-up failure is not proof the roaster is off');
  assert.equal(FAIL_GRACE_MS, 10 * MIN);
  const longer = readings(20, () => 200).concat(readings(100, () => null, 90));
  assert.equal(run(ev, longer, 100), 'idle');
});

test('after a frozen page, a hot reading on waking keeps the session open', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  const s = readings(20, () => 200).concat(readings(90, () => 200, 90));
  assert.equal(run(ev, s, 90), null);
});

test('a missed drop with the roaster still in use never closes; switched off, it does', () => {
  const ev = session([['charge', 0]]);
  assert.equal(run(ev, readings(150, () => 205), 150), null);
  assert.equal(run(ev, readings(95, (min) => (min <= 30 ? 205 : 40)), 89.9), null);
  assert.equal(run(ev, readings(95, (min) => (min <= 30 ? 205 : 40)), 90), 'idle');
});

test('a knob change between batches is activity', () => {
  const ev = session([['charge', 0], ['drop', 12], ['heat', 50, 70]]);
  const cold = readings(120, () => 40);
  assert.equal(run(ev, cold, 109.9), null);
  assert.equal(run(ev, cold, 110), 'idle');
});

test('an ended session is not closed again', () => {
  const ev = session([['charge', 0], ['drop', 12], ['end', 13]]);
  assert.equal(run(ev, readings(300, () => 30), 300), null);
  assert.equal(closeOnOpenReason({ events: ev, samples: [], nowUtc: at(3000), startedUtc: T0 }), null);
});

test('preheat with no batch: the running page never closes it', () => {
  const ev = session([['heat', 1, 80]]);
  assert.equal(run(ev, readings(300, () => 30), 300), null);
  assert.equal(run(session([['charge', 0], ['undo', 0.1]]), readings(300, () => 30), 300), null, 'an undone charge leaves no batch');
});

test('page opened again: same day resumes (the readings decide); another day closes', () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'Asia/Taipei';
  try {
    // T0 = 09:00 Taiwan. Last activity: hot reading at minute 20 (09:20).
    const ev = session([['charge', 0], ['drop', 12]]);
    const s = readings(20, () => 200);
    const open = (nowUtc) => closeOnOpenReason({ events: ev, samples: s, nowUtc, startedUtc: T0 });
    assert.equal(open(at(20) + 3 * 3600000), null, 'lunch the same day: resume');
    assert.equal(open(at(20) + 30 * MIN), null);
    assert.equal(open(Date.UTC(2026, 11, 19, 16, 0, 0)), 'new-day', '00:00 Taiwan next day');
    assert.equal(open(Date.UTC(2026, 11, 19, 15, 59, 0)), null, '23:59 the same day');
    // Preheat only, never roasted: closed on another day too.
    assert.equal(closeOnOpenReason({ events: [], samples: [], nowUtc: T0 + 24 * 3600000, startedUtc: T0 }), 'new-day');
    // Activity close to midnight: another day, but not yet idle → resume.
    const late = Date.UTC(2026, 11, 19, 15, 50, 0);
    assert.equal(closeOnOpenReason({ events: [], samples: [], nowUtc: late + 20 * MIN, startedUtc: late }), null);
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
});

test('last activity is the newest mark, hot reading or start', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  assert.equal(lastActivityUtc({ events: ev, samples: readings(30, (m) => (m <= 25 ? 200 : 50)), startedUtc: T0 }), at(25));
  assert.equal(lastActivityUtc({ events: [], samples: [], startedUtc: T0 }), T0);
});

test('an auto-closed session keeps the time activity stopped; a 結束 mark wins', () => {
  const ev = session([['charge', 0], ['drop', 12]]);
  assert.equal(closedMeta({ closedUtc: at(20) }, ev, at(200)).closedUtc, at(20));
  assert.equal(closedMeta({}, ev, at(200)).closedUtc, at(200));
  const ended = session([['charge', 0], ['drop', 12], ['end', 13]]);
  assert.equal(closedMeta({ closedUtc: at(20) }, ended, at(200)).closedUtc, ended[2].utc_ms);
});

test('every reason has its on-screen text', () => {
  for (const why of ['idle', 'new-day']) assert.ok(AUTO_CLOSE_TEXT[why]);
});

test('session.json says how the session closed; RoastLog gets the local roast date', async () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'Asia/Taipei';
  try {
    // Charged 07:30 in Taiwan = 23:30 UTC the day before.
    const chargeUtc = Date.UTC(2026, 11, 18, 23, 30, 0);
    const m = new RoastStateMachine();
    m.record('charge', { pressMs: 60000, confirmMs: 61000, utcMs: chargeUtc });
    m.record('drop', { pressMs: 660000, confirmMs: 661000, utcMs: chargeUtc + 600000 });
    const samples = [];
    for (let s = 0; s <= 700; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', tempC: 150 + s * 0.1, raw257: 1500 + s });
    const meta = closedMeta({ sessionId: 'S', startedUtc: chargeUtc - 60000, closedBy: 'idle' }, m.events, chargeUtc + IDLE_CLOSE_MS);
    const { extractBatches } = await import('../src/roast.js');
    const pkg = await buildSessionPackage({ sessionMeta: meta, samples, events: m.events, batches: extractBatches(m.events), alogMap: {} });
    assert.equal(pkg.payload.summary_rows[0].roast_date, '2026-12-19');
    assert.equal(JSON.parse(pkg.payload.files['session.json']).closed_by, 'idle');
    const tapped = await buildSessionPackage({ sessionMeta: { ...meta, closedBy: undefined }, samples, events: m.events, batches: extractBatches(m.events), alogMap: {} });
    assert.equal(JSON.parse(tapped.payload.files['session.json']).closed_by, 'end');
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
});

test('a batch closed with no drop says so in RoastLog (shape_flags no_drop); a dropped batch does not', async () => {
  const { extractBatches } = await import('../src/roast.js');
  const samples = [];
  for (let s = 0; s <= 900; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', tempC: 150 + s * 0.08, raw257: 1500 + s });
  const pkg = async (marks) => {
    const ev = session(marks);
    const meta = closedMeta({ sessionId: 'S', startedUtc: T0, closedBy: 'idle', closedUtc: at(20) }, ev);
    return (await buildSessionPackage({ sessionMeta: meta, samples, events: ev, batches: extractBatches(ev), alogMap: {} })).payload.summary_rows[0];
  };
  const open = await pkg([['charge', 1]]);
  assert.equal(open.shape_flags, 'no_drop');
  assert.equal(open.drop_s, '');
  const done = await pkg([['charge', 1], ['drop', 13]]);
  assert.ok(!String(done.shape_flags).includes('no_drop'));
});
