// Where a session continues after the page was reloaded mid-session.
// The monotonic clock restarts with the page, so the time the page was away is measured with
// the wall clock: the session keeps its real timeline and the missing seconds show as a gap.
// (Continuing right after the last stored reading would move every later mark earlier by the
// time away, and shorten the roast time and the development ratio by the same amount.)
// Pure functions only.

// Away longer than this: no roast is still running. The timeline still jumps to real time,
// but the gap is not filled with one 'missed' row per second.
export const MAX_FILL_SEC = 900;

// The monotonic clock stands still while the phone sleeps (screen off, deep sleep), so the time
// asleep would vanish from the roast. Returns how far the session clock is behind since the last
// tick. Only for a page that was hidden meanwhile: with the page in view, a jump of the wall
// clock is the phone setting its time, not sleep.
export const SLEEP_MIN_MS = 2000;
export function sleptMs({ wallMs, monoMs, wasHidden }) {
  const behind = wallMs - monoMs;
  return wasHidden && Number.isFinite(behind) && behind >= SLEEP_MIN_MS ? behind : 0;
}

// lastSlot / lastTMs: the last stored reading (-1 / 0 when none was stored yet).
// Returns { elapsedMs, nextSlot, gapSec }:
//   elapsedMs  session time now; the caller sets originMono = performance.now() - elapsedMs
//   nextSlot   first slot the sampling loop writes (it fills earlier free slots as 'missed')
//   gapSec     whole seconds without a reading
export function resumePoint({ startedUtc, lastSlot, lastTMs, nowUtc }) {
  // Never at or before a stored slot: a wall clock set back while the page was away must not
  // overwrite stored readings (they are keyed by slot).
  const floorMs = lastSlot >= 0 ? Math.max(lastTMs, lastSlot * 1000) + 1000 : 0;
  const wallMs = Number.isFinite(nowUtc - startedUtc) ? nowUtc - startedUtc : 0;
  const elapsedMs = Math.max(floorMs, wallMs);
  const curSlot = Math.floor(elapsedMs / 1000);
  const gapSec = Math.max(0, curSlot - (lastSlot + 1));
  return { elapsedMs, nextSlot: gapSec > MAX_FILL_SEC ? curSlot : lastSlot + 1, gapSec };
}
