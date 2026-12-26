// Fills in the outdoor conditions a batch is missing, just before its session is uploaded.
// At charge the phone may be offline or the request may fail; the upload runs only when there
// is a network, and the weather service answers for past times too.

import { extractBatches } from './roast.js';
import { archiveSession } from './archive.js';

// Charged batches without a reading: [{ batch, utcMs }].
export function missingAmbient(events, ambient) {
  return extractBatches(events)
    .filter((b) => b.charge && Number.isFinite(b.charge.utc_ms) && !(ambient && ambient[b.batch]))
    .map((b) => ({ batch: b.batch, utcMs: b.charge.utc_ms }));
}

// item: a queued session. fetchAt(utcMsList) resolves to one reading (or null) per time.
// Returns { item, error }: the item to upload, rebuilt when a reading was added.
// Never after an upload was sent: the bridge recognises a repeated upload by its content, so a
// package changed after an upload that did arrive would add its rows twice. ambientChecked is
// that mark. An 'error' item without `unsent` may have been sent too.
// When the weather fails, reachBridge() tells a dead network from a weather fault. It throws
// when the bridge is out of reach too: nothing is sent then, and the next run may still fill.
// With the bridge in reach the item goes as it was, so the weather never holds an upload back.
export async function fillAmbient(item, { store, fetchAt, reachBridge }) {
  if (item.ambientChecked || (item.status === 'error' && !item.unsent)) return { item, error: '' };
  let error = '';
  try {
    // The package's own events: it was built from memory, and the store may lack a row whose
    // write failed. Readings are too big to parse back; a store with fewer is not used.
    const events = JSON.parse(item.payload.files['events.json']);
    const meta = item.sessionMeta || {};
    const missing = missingAmbient(events, meta.ambient);
    if (missing.length) {
      const readings = await fetchAt(missing.map((m) => m.utcMs));
      const found = {};
      missing.forEach((m, i) => { if (readings[i]) found[m.batch] = readings[i]; });
      const n = Object.keys(found).length;
      if (n < missing.length) error = `${missing.length - n} 鍋沒有資料`;
      if (n) {
        const samples = await store.getSessionSamples(item.sessionId);
        if (samples.length !== JSON.parse(item.payload.files['session.json']).slots) throw new Error('本機讀值不完整');
        await archiveSession({ store, meta: { ...meta, ambient: { ...(meta.ambient || {}), ...found } }, samples, events });
      }
    }
  } catch (err) {
    error = err && err.name === 'AbortError' ? '逾時' : (err && err.message) || String(err);
    try {
      await reachBridge();
    } catch (down) {
      // An answer that is an error (the bean list cannot be read) is still an answer.
      if (!down.answered) {
        await store.updateOutbox(item.sessionId, { unsent: true });
        throw down;
      }
    }
  }
  // Stored before the upload starts, so a page closed half way cannot change the package
  // later. The reply is the stored package: the rebuilt one when there is one.
  const ready = await store.updateOutbox(item.sessionId, { ambientChecked: true });
  return { item: ready || item, error };
}
