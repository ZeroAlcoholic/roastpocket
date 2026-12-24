// The adapter is gone while a session runs. An adapter without a serial number loses its
// permission when it is pulled, so only a tap brings it back: the roaster has to be told
// at once and in a way that reaches someone watching the beans, not the phone.
// Pure: what to show and whether to buzz this second; app.js does both.

// While a batch is in the drum the buzz repeats: every second without a reading is a hole
// in that batch's curve. Between batches one buzz is enough.
export const LINK_REBUZZ_SEC = 15;
export const LINK_BUZZ = [200, 100, 200, 100, 200];
export const LINK_TEXT = 'EL600 斷線 · 點「重新連線」';
// A drill's virtual adapter comes back by itself and has no button to tap.
export const LINK_TEXT_DRILL = 'EL600 斷線';

// noDevSec: seconds in a row read as 'no device' before this one. Counted here, not taken
// from the count of failed readings: a link that dies mid-transfer or after a few timeouts
// reaches 'no device' with failures already counted, and its first second must still buzz.
// live: a batch is charged and not dropped; canTap: there is a connect button to point at.
// Returns { noDevSec, banner, entered, left, buzz }: entered/left mark the first second
// without the adapter and the first second with it again (the banner is written and taken
// down on those only, so it does not write over another message every second).
export function linkAlert(noDevSec, { status, live, canTap = true }) {
  const gone = status === 'no_device';
  const n = gone ? noDevSec + 1 : 0;
  return {
    noDevSec: n,
    banner: gone ? (canTap ? LINK_TEXT : LINK_TEXT_DRILL) : '',
    entered: n === 1,
    left: !gone && noDevSec > 0,
    buzz: n === 1 || (gone && !!live && n % LINK_REBUZZ_SEC === 0)
  };
}

// The connect button on a link that is reading does nothing: opening again closes it first
// and costs a reading. "Reading" is a good reading in the last seconds, not the connected
// flag: an adapter that answers nothing, or a transfer that hangs, still counts as
// connected, and there the tap must reopen it (that is the only way back without a replug).
export const LINK_HEALTHY_MS = 2500;
export function linkHealthy({ connected, sinceOkMs }) {
  return !!connected && typeof sinceOkMs === 'number' && sinceOkMs >= 0 && sinceOkMs <= LINK_HEALTHY_MS;
}
