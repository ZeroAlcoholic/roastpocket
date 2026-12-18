// Upload queue policy: one upload run at a time, and a bound on what the phone keeps.
// Pure of DOM and IndexedDB: the store and the upload call are passed in.

// Uploaded sessions kept on the phone (for the list in Settings and the download buttons).
// Older uploaded ones are removed from the phone; Drive holds them. A session that is not
// uploaded is never removed, whatever its age.
export const KEEP_SYNCED = 20;

// Session ids to remove: uploaded sessions beyond the newest `keep`.
export function pruneList(items, keep = KEEP_SYNCED) {
  return items
    .filter((i) => i.status === 'synced')
    .sort((a, b) => (b.closedUtc || 0) - (a.closedUtc || 0))
    .slice(keep)
    .map((i) => i.sessionId);
}

// store: { listOutbox, updateOutbox, deleteSession }; upload(item) resolves to the server reply.
// run() returns { pending, ok, pruned, failed: [message] }, or null when a run is already going
// (the 'online' event, the app start and the end of a session can all ask at once). The run
// that is going then goes round once more, so a session queued meanwhile is not left behind.
export class OutboxRunner {
  constructor({ store, upload, keep = KEEP_SYNCED }) {
    this.store = store;
    this.upload = upload;
    this.keep = keep;
    this.running = false;
    this.again = false;
  }

  async run() {
    if (this.running) {
      this.again = true;
      return null;
    }
    this.running = true;
    const total = { pending: 0, ok: 0, pruned: 0, failed: [] };
    try {
      do {
        this.again = false;
        const pending = (await this.store.listOutbox()).filter((i) => i.status !== 'synced');
        total.pending += pending.length;
        for (const item of pending) {
          try {
            const res = await this.upload(item);
            await this.store.updateOutbox(item.sessionId, { status: 'synced', driveUrl: res.folder_url || '', lastError: '' });
            total.ok += 1;
          } catch (err) {
            total.failed.push(err.message);
            await this.store.updateOutbox(item.sessionId, { status: 'error', lastError: err.message });
          }
        }
        const drop = pruneList(await this.store.listOutbox(), this.keep);
        for (const id of drop) await this.store.deleteSession(id);
        total.pruned += drop.length;
        // Asked again while going: one more round picks up what was queued meanwhile.
        // Not after a failure: the same upload would only fail again at once.
      } while (this.again && total.failed.length === 0);
      return total;
    } finally {
      this.running = false;
      this.again = false;
    }
  }
}
