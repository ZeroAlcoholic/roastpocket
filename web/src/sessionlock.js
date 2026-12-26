// One page records a session. The installed app and a browser tab share the same store: two
// pages on one session overwrite each other's readings (keyed by second) and upload it twice.
// The browser frees the lock when the page closes or crashes, so it can never be left behind.

const NAME = 'el600-session';

export class SessionLock {
  constructor(locks = globalThis.navigator && navigator.locks) {
    this.locks = locks;
    this.release = null;
    this.asking = null;
  }

  // Resolves to true once held, false when another page still holds it after waitMs. The wait
  // matters on a reload: the page before may not have let go yet.
  acquire(waitMs) {
    if (this.release || !this.locks) return Promise.resolve(true);
    // Asked twice (開場 tapped twice): one request, or this page would wait behind itself.
    if (!this.asking) this.asking = this._request(waitMs).finally(() => { this.asking = null; });
    return this.asking;
  }

  _request(waitMs) {
    return new Promise((resolve) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), waitMs);
      this.locks.request(NAME, { signal: ctl.signal }, () => {
        clearTimeout(timer);
        return new Promise((free) => {
          this.release = free;
          resolve(true);
        });
      }).catch((err) => {
        clearTimeout(timer);
        // A browser that refuses the lock itself: recording matters more than this guard.
        resolve(!ctl.signal.aborted);
        if (!ctl.signal.aborted) console.warn('session lock', err);
      });
    });
  }

  free() {
    if (this.release) this.release();
    this.release = null;
  }
}
