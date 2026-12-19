// When a session closes by itself, so a forgotten 結束 still puts the roasts in Drive and
// RoastLog. Pure: the caller passes the marks, readings and clock, and archives the session
// when a reason comes back.
//
// Activity is a mark or a hot reading. Marks alone are not enough: a long break between
// batches with the roaster still hot (preheat, lunch) has no marks, and closing then would
// stop the readings, so the next charge would go unrecorded.
//
// Closing needs proof that the roaster is off, seen by the running page: its newest reading
// is a real one below HOT_C, or readings have failed for FAIL_GRACE_MS (unplugged, switched
// off). A stored hot reading from before a gap proves nothing about now: the page may have
// been frozen or closed while the roaster stayed hot. So a page opened again closes the
// session only when the last activity was on another day; otherwise it resumes and the
// readings decide.
//
// Wall clock (utc_ms, wallUtc), not the session's monotonic clock: the time the page was
// away exists only on the wall clock.

import { RoastStateMachine } from './roast.js';
import { localIsoDate } from './alog.js';

export const IDLE_CLOSE_MS = 60 * 60 * 1000;
// Readings failing this long count as a roaster switched off or unplugged. Shorter failures
// (an adapter coming back after the screen woke up) do not.
export const FAIL_GRACE_MS = 10 * 60 * 1000;
// Room temperature is far below, a roaster between batches far above.
export const HOT_C = 100;

const wall = (s) => Date.parse(s && s.wallUtc) || 0;
const isOk = (s) => s.status === 'ok' && typeof s.tempC === 'number';

// Wall time of the newest reading at or above HOT_C (0 when none). Searched from the end:
// while the roaster is hot that is the last row.
export function lastHotUtc(samples) {
  for (let i = (samples || []).length - 1; i >= 0; i--) {
    const s = samples[i];
    if (isOk(s) && s.tempC >= HOT_C) return wall(s);
  }
  return 0;
}

// Newest of: a mark (undo and knob changes included), a hot reading, the session start.
export function lastActivityUtc({ events, samples, startedUtc = 0 }) {
  const lastMarkUtc = (events || []).reduce((t, e) => Math.max(t, Number(e.utc_ms) || 0), 0);
  return Math.max(lastMarkUtc, lastHotUtc(samples), Number(startedUtc) || 0);
}

// Wall time since which readings have failed without a break (0 when the newest is a real
// reading). Missed slots are stored when the page wakes up, with that wall time, so a frozen
// page starts its failure time at waking, not at freezing.
function failingSinceUtc(samples) {
  let since = 0;
  for (let i = (samples || []).length - 1; i >= 0; i--) {
    if (isOk(samples[i])) break;
    since = wall(samples[i]) || since;
  }
  return since;
}

const roastState = (events) => {
  const m = new RoastStateMachine();
  m.replay(events || []);
  return m;
};

// The running page, once a second. Returns 'idle' or null.
export function autoCloseReason({ events, samples, nowUtc, startedUtc = 0 }) {
  const m = roastState(events);
  if (m.ended) return null;
  // No batch yet (preheat): stays open whatever the time, the charge to come must be caught.
  if (m.batch === 0) return null;
  if (nowUtc - lastActivityUtc({ events, samples, startedUtc }) < IDLE_CLOSE_MS) return null;
  const rows = samples || [];
  if (!rows.length) return 'idle';
  if (isOk(rows[rows.length - 1])) return 'idle';
  const since = failingSinceUtc(rows);
  return since > 0 && nowUtc - since >= FAIL_GRACE_MS ? 'idle' : null;
}

// The page opening again with this session open. Returns 'new-day' or null (resume).
export function closeOnOpenReason({ events, samples, nowUtc, startedUtc = 0 }) {
  if (roastState(events).ended) return null;
  const last = lastActivityUtc({ events, samples, startedUtc });
  if (!(last > 0) || nowUtc - last < IDLE_CLOSE_MS) return null;
  return localIsoDate(last) !== localIsoDate(nowUtc) ? 'new-day' : null;
}

export const AUTO_CLOSE_TEXT = Object.freeze({
  idle: '烘豆機已關或冷卻 60 分鐘，已自動收場',
  'new-day': '上次場次沒按結束，已自動收場'
});
