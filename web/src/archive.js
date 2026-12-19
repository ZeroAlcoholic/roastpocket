// Closes a session: builds its files (.alog per batch, samples, events, session) and puts
// them in the upload queue. The queue write also marks the session closed, in one
// transaction, so a session is either still open with all its data or closed and queued.
// Throws when anything fails; the session then stays open in the store.

import { extractBatches } from './roast.js';
import { buildAlog } from './alog.js';
import { buildSessionPackage } from './sync.js';

// The time 結束 was held, also when the archive is built later (retry after a reload). A
// session that closed by itself brings its closedUtc (when activity stopped).
export function closedMeta(meta, events, nowUtc = Date.now()) {
  const endEv = events.find((e) => e.event === 'end');
  return { ...meta, closedUtc: endEv ? endEv.utc_ms : (meta.closedUtc || nowUtc), state: 'closed' };
}

export const hasEnded = (events) => events.some((e) => e.event === 'end');

// Returns the number of batches archived.
export async function archiveSession({ store, meta, samples, events }) {
  const closing = closedMeta(meta, events);
  const batches = extractBatches(events);
  const alogMap = {};
  for (const b of batches) {
    const alog = buildAlog(b, samples, closing);
    if (alog) alogMap[`roast_${String(b.batch).padStart(2, '0')}.alog`] = alog;
  }
  const pkg = await buildSessionPackage({ sessionMeta: closing, samples, events, batches, alogMap });
  await store.enqueueOutbox(pkg);
  return batches.length;
}
