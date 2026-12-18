// IndexedDB persistence with durability: 'strict' for active roasting sessions
// and an offline outbox queue for automatic Drive upload & recovery.

const DB_NAME = 'el600_pwa_v1';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains('samples')) {
        const s = db.createObjectStore('samples', { keyPath: ['sessionId', 'slot'] });
        s.createIndex('bySession', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains('events')) {
        const e = db.createObjectStore('events', { keyPath: ['sessionId', 'id'] });
        e.createIndex('bySession', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'sessionId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 開啟失敗'));
  });
}

function txRun(db, storeNames, mode, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeNames, mode, { durability: 'strict' });
    } catch (_e) {
      tx = db.transaction(storeNames, mode);
    }
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 寫入失敗'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 交易中止'));
    try {
      result = fn(tx);
    } catch (err) {
      tx.abort();
      reject(err);
    }
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class LocalStore {
  constructor() {
    this.db = null;
    this.persisted = false;
  }

  async init() {
    this.db = await openDb();
    if (navigator.storage && navigator.storage.persist) {
      try {
        this.persisted = await navigator.storage.persist();
      } catch (_e) {
        this.persisted = false;
      }
    }
    return this.persisted;
  }

  async saveSessionMeta(meta) {
    return txRun(this.db, ['sessions'], 'readwrite', (tx) => {
      tx.objectStore('sessions').put(meta);
    });
  }

  // Sessions not yet closed, newest first.
  async listActiveSessions() {
    const all = await reqPromise(
      this.db.transaction(['sessions'], 'readonly').objectStore('sessions').getAll()
    );
    return all.filter((s) => s.state === 'active').sort((a, b) => b.startedUtc - a.startedUtc);
  }

  async putSample(sample) {
    return txRun(this.db, ['samples'], 'readwrite', (tx) => {
      tx.objectStore('samples').put(sample);
    });
  }

  async putSamples(rows) {
    return txRun(this.db, ['samples'], 'readwrite', (tx) => {
      for (const row of rows) tx.objectStore('samples').put(row);
    });
  }

  async putEvent(sessionId, ev) {
    return txRun(this.db, ['events'], 'readwrite', (tx) => {
      tx.objectStore('events').put({ ...ev, sessionId });
    });
  }

  async getSessionSamples(sessionId) {
    const idx = this.db.transaction(['samples'], 'readonly').objectStore('samples').index('bySession');
    const rows = await reqPromise(idx.getAll(sessionId));
    return rows.sort((a, b) => a.slot - b.slot);
  }

  async getSessionEvents(sessionId) {
    const idx = this.db.transaction(['events'], 'readonly').objectStore('events').index('bySession');
    const rows = await reqPromise(idx.getAll(sessionId));
    return rows.sort((a, b) => a.id - b.id);
  }

  async enqueueOutbox(pkg) {
    return txRun(this.db, ['outbox', 'sessions'], 'readwrite', (tx) => {
      tx.objectStore('outbox').put(pkg);
      if (pkg.sessionMeta) {
        tx.objectStore('sessions').put({ ...pkg.sessionMeta, state: 'closed' });
      }
    });
  }

  async listOutbox() {
    const rows = await reqPromise(
      this.db.transaction(['outbox'], 'readonly').objectStore('outbox').getAll()
    );
    return rows.sort((a, b) => (b.closedUtc || 0) - (a.closedUtc || 0));
  }

  // Everything the phone holds for one session, in one transaction (all of it or none).
  async deleteSession(sessionId) {
    const rows = IDBKeyRange.bound([sessionId, -Infinity], [sessionId, Infinity]);
    return txRun(this.db, ['outbox', 'sessions', 'samples', 'events'], 'readwrite', (tx) => {
      tx.objectStore('outbox').delete(sessionId);
      tx.objectStore('sessions').delete(sessionId);
      tx.objectStore('samples').delete(rows);
      tx.objectStore('events').delete(rows);
    });
  }

  async updateOutbox(sessionId, patch) {
    const store = this.db.transaction(['outbox'], 'readonly').objectStore('outbox');
    const cur = await reqPromise(store.get(sessionId));
    if (!cur) return null;
    const updated = { ...cur, ...patch };
    await txRun(this.db, ['outbox'], 'readwrite', (tx) => {
      tx.objectStore('outbox').put(updated);
    });
    return updated;
  }
}
