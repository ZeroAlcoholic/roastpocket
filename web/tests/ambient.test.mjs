// Outdoor conditions (Open-Meteo) and the Artisan export of knob values / ambient fields.
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAmbient, parseLocation, roundCoord, ambientUrl, fetchAmbient, AmbientCache, AMBIENT_MAX_AGE_MS, formatAmbient,
  ambientLocation, saveLocation, DEFAULT_LOCATION, ambientAtUrl, fetchAmbientAt } from '../src/weather.js';
import { fillAmbient, missingAmbient } from '../src/ambientfill.js';
import { archiveSession } from '../src/archive.js';
import { OutboxRunner } from '../src/outbox.js';
import { artisanEventValue, buildAlog } from '../src/alog.js';
import { RoastStateMachine, extractBatches } from '../src/roast.js';

// Shape of a real reply (probed 2026-12-17, lat 25.01 lon 121.46).
const REPLY = { current: { time: '2026-12-17T13:30', interval: 900, temperature_2m: 19.0, relative_humidity_2m: 94, surface_pressure: 1019.2 } };

test('location: "lat, lon" parsed and rounded to 0.01°; junk and out-of-range refused', () => {
  assert.deepEqual(parseLocation('25.0123, 121.4567'), { lat: 25.01, lon: 121.46 });
  assert.deepEqual(parseLocation('25.01 121.46'), { lat: 25.01, lon: 121.46 });
  assert.equal(parseLocation('新北'), null);
  assert.equal(parseLocation('95, 121'), null);
  assert.equal(parseLocation(''), null);
  assert.equal(roundCoord(121.4549), 121.45);
  assert.match(ambientUrl({ lat: 25.0123, lon: 121.4567 }), /latitude=25\.01&longitude=121\.46&current=temperature_2m,relative_humidity_2m,surface_pressure/);
});

test('reply parsing: real shape accepted; missing or impossible values rejected (no guessed data)', () => {
  assert.deepEqual(parseAmbient(REPLY), { tempC: 19, rhPct: 94, hPa: 1019.2, obsUtc: '2026-12-17T13:30Z', source: 'open-meteo' });
  assert.throws(() => parseAmbient({}), /current/);
  assert.throws(() => parseAmbient({ current: { ...REPLY.current, relative_humidity_2m: 140 } }), /relative_humidity_2m/);
  assert.throws(() => parseAmbient({ current: { ...REPLY.current, temperature_2m: null } }), /temperature_2m/);
});

test('fetch: HTTP error and no location fail with a reason; cache reuses one reading for 15 min', async () => {
  const okFetch = async () => ({ ok: true, json: async () => REPLY });
  assert.equal((await fetchAmbient({ lat: 25, lon: 121 }, { fetchImpl: okFetch })).tempC, 19);
  await assert.rejects(() => fetchAmbient({ lat: 25, lon: 121 }, { fetchImpl: async () => ({ ok: false, status: 503 }) }), /503/);
  await assert.rejects(() => fetchAmbient(null), /未設定地點/);

  let calls = 0;
  let t = 0;
  const cache = new AmbientCache({ fetcher: async () => { calls++; return parseAmbient(REPLY); }, now: () => t });
  await cache.get({ lat: 25, lon: 121 });
  t = AMBIENT_MAX_AGE_MS - 1;
  await cache.get({ lat: 25, lon: 121 });
  assert.equal(calls, 1, 'same place within 15 min: no new request');
  await cache.get({ lat: 24, lon: 121 });
  assert.equal(calls, 2, 'other place: new request');
  t = 3 * AMBIENT_MAX_AGE_MS;
  await cache.get({ lat: 24, lon: 121 });
  assert.equal(calls, 3, 'stale: new request');

  const failing = new AmbientCache({ fetcher: async () => { throw new Error('offline'); } });
  assert.equal(await failing.get({ lat: 25, lon: 121 }), null);
  assert.equal(failing.lastError, 'offline');
  assert.equal(await failing.get(null), null);
  assert.equal(failing.lastError, '未設定地點');
  assert.equal(formatAmbient(null), '—');
  assert.equal(formatAmbient(parseAmbient(REPLY)), '19° 94%');
});

test('Artisan event value: 0..100 knob value is stored as v/10 + 1 (Artisan internal scale)', () => {
  assert.equal(artisanEventValue(0), 0);
  assert.equal(artisanEventValue(80), 9);
  assert.equal(artisanEventValue(100), 11);
  assert.equal(artisanEventValue(5), 1.5);
  assert.throws(() => artisanEventValue('x'), /not a number/);
});

test('.alog: knob values on the Artisan scale and ambient fields only when a reading exists', () => {
  const r = new RoastStateMachine();
  r.record('charge', { pressMs: 9000, confirmMs: 10000, utcMs: 0 });
  r.record('heat', { pressMs: 60000, confirmMs: 60000, utcMs: 0, value: 80 });
  r.record('air', { pressMs: 90000, confirmMs: 90000, utcMs: 0, value: 40 });
  r.record('drop', { pressMs: 299000, confirmMs: 300000, utcMs: 0 });
  const samples = [];
  for (let s = 0; s <= 320; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', raw257: 1500, tempC: 150 });
  const [b] = extractBatches(r.events);
  const withAmb = buildAlog(b, samples, { sessionId: 'S', ambient: { 1: parseAmbient(REPLY) } });
  // Damper 0 and burner 70 come with the charge; then the two noted changes.
  assert.match(withAmb, /'specialeventsvalue': \[0, 8, 9, 5\]/);
  assert.match(withAmb, /'ambientTemp': 19/);
  assert.match(withAmb, /'ambient_humidity': 94/);
  assert.match(withAmb, /'ambient_pressure': 1019\.2/);
  const without = buildAlog(b, samples, { sessionId: 'S' });
  assert.doesNotMatch(without, /ambientTemp/);
});

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};

test('location: none saved -> the default one, and the reading says so; a saved one wins', async () => {
  const s = memStorage();
  const fetchImpl = async () => ({ ok: true, json: async () => REPLY });
  assert.deepEqual(ambientLocation(s), DEFAULT_LOCATION);
  assert.equal((await fetchAmbient(ambientLocation(s), { fetchImpl })).place, 'default');
  saveLocation({ lat: 24.5, lon: 120.9 }, s);
  assert.deepEqual(ambientLocation(s), { lat: 24.5, lon: 120.9 });
  assert.equal('place' in (await fetchAmbient(ambientLocation(s), { fetchImpl })), false);
});

const T = Date.parse('2026-12-19T06:20:00Z');
const PAST = { minutely_15: {
  time: ['2026-12-19T06:15', '2026-12-19T06:30', '2026-12-19T06:45'],
  temperature_2m: [22.3, 21.8, null], relative_humidity_2m: [79, 84, 89], surface_pressure: [1014, 1014.1, 1014.1]
} };

test('past conditions: one request covers all times; nearest slot; empty or uncovered -> null', async () => {
  const times = [T, T + 8 * 60000, T + 25 * 60000, T + 90 * 60000];
  const url = ambientAtUrl(DEFAULT_LOCATION, times);
  assert.match(url, /start_minutely_15=2026-12-19T06:15&end_minutely_15=2026-12-19T08:00/);
  const got = await fetchAmbientAt({ lat: 25, lon: 121 }, times, { fetchImpl: async () => ({ ok: true, json: async () => PAST }) });
  assert.deepEqual(got.map((r) => r && r.tempC), [22.3, 21.8, null, null]);
  await assert.rejects(() => fetchAmbientAt({ lat: 25, lon: 121 }, times, { fetchImpl: async () => ({ ok: true, json: async () => REPLY }) }), /minutely_15/);
});

// A queued two-batch session in an in-memory store with the LocalStore calls the queue uses.
async function queued(ambient) {
  const r = new RoastStateMachine();
  const samples = [];
  for (let s = 0; s <= 1400; s++) samples.push({ slot: s, tMs: s * 1000, status: 'ok', raw257: 1500, tempC: 150 });
  for (const c of [10000, 700000]) {
    r.record('charge', { pressMs: c, confirmMs: c + 1000, utcMs: T + c });
    r.record('drop', { pressMs: c + 600000, confirmMs: c + 601000, utcMs: T + c + 600000 });
  }
  const box = new Map();
  const store = {
    getSessionSamples: async () => samples,
    getSessionEvents: async () => r.events,
    enqueueOutbox: async (p) => { box.set(p.sessionId, p); },
    listOutbox: async () => [...box.values()],
    deleteSession: async (id) => { box.delete(id); },
    updateOutbox: async (id, patch) => { box.set(id, { ...box.get(id), ...patch }); return box.get(id); }
  };
  await archiveSession({ store, meta: { sessionId: 'S1', startedUtc: T, closedUtc: T + 1400000, ...(ambient ? { ambient } : {}) }, samples, events: r.events });
  return { store, events: r.events, item: box.get('S1') };
}
const reading = (tempC) => ({ tempC, rhPct: 80, hPa: 1014, obsUtc: null, source: 'open-meteo' });

test('fill: missing batches get the conditions of their own charge time, in every file; kept ones stay', async () => {
  const { store, events, item } = await queued({ 1: reading(11) });
  assert.deepEqual(missingAmbient(events, { 1: reading(11) }).map((m) => m.batch), [2]);
  let asked = null;
  const out = await fillAmbient(item, { store, fetchAt: async (ts) => { asked = ts; return ts.map(() => reading(22)); } });
  assert.deepEqual(asked, [T + 700000]);
  assert.equal(out.error, '');
  assert.deepEqual(out.item.payload.summary_rows.map((x) => x.amb_c), [11, 22]);
  assert.equal(JSON.parse(out.item.payload.files['session.json']).ambient[2].tempC, 22);
  assert.match(out.item.payload.files['roast_02.alog'], /'ambientTemp': 22/);
  assert.equal(JSON.parse(out.item.payload.files['session.json']).closed_utc, new Date(T + 1400000).toISOString());
  assert.notEqual(out.item.payloadSha, item.payloadSha);
});

test('fill: a weather failure does not hold the upload, and a retried upload is byte for byte the same', async () => {
  const { store, item } = await queued();
  let calls = 0;
  const sent = [];
  let serverDown = true;
  const run = new OutboxRunner({ store, upload: async (q) => {
    const f = await fillAmbient(q, { store, fetchAt: async () => { calls++; throw new Error('offline'); }, reachBridge: async () => {} });
    if (calls === 1 && serverDown) assert.equal(f.error, 'offline');
    sent.push(JSON.stringify(f.item.payload));
    if (serverDown) throw new Error('no answer');
    return {};
  } });
  assert.equal((await run.run()).ok, 0);
  serverDown = false;
  assert.equal((await run.run()).ok, 1);
  assert.equal(calls, 1);
  assert.equal(sent[0], sent[1]);
  assert.equal(sent[0], JSON.stringify(item.payload));
  // An upload that failed under a page version without this step may have arrived too.
  const old = await fillAmbient({ ...item, status: 'error' }, { store, fetchAt: async () => { throw new Error('must not be asked'); } });
  assert.equal(old.error, '');
});

test('fill: no way out at all -> nothing is sent, and the next run still fills', async () => {
  const { store } = await queued();
  let up = false;
  let sent = 0;
  const run = new OutboxRunner({ store, upload: async (q) => {
    const f = await fillAmbient(q, {
      store,
      fetchAt: async (ts) => { if (!up) throw new Error('Failed to fetch'); return ts.map(() => reading(22)); },
      reachBridge: async () => { if (!up) throw new Error('Failed to fetch'); }
    });
    sent++;
    assert.deepEqual(f.item.payload.summary_rows.map((x) => x.amb_c), [22, 22]);
    return {};
  } });
  assert.deepEqual((await run.run()).failed, ['Failed to fetch']);
  assert.equal(sent, 0);
  up = true;
  assert.equal((await run.run()).ok, 1);
  assert.equal(sent, 1);
});

test('fill: a store that lost readings or marks never replaces the fuller package', async () => {
  const { store, item } = await queued();
  const all = await store.getSessionSamples();
  const deps = { fetchAt: async (ts) => ts.map(() => reading(22)), reachBridge: async () => {} };
  const out = await fillAmbient(item, { ...deps, store: { ...store, getSessionSamples: async () => all.slice(0, -5) } });
  assert.match(out.error, /不完整/);
  assert.equal(JSON.stringify(out.item.payload), JSON.stringify(item.payload));
  const b = await queued();
  const out2 = await fillAmbient(b.item, { ...deps, store: { ...b.store, getSessionEvents: async () => [] } });
  assert.deepEqual(out2.item.payload.summary_rows.map((x) => x.amb_c), [22, 22]);
});

test('fill: a bridge that answers with an error is still reached, so the session is sent', async () => {
  const { store, item } = await queued();
  const out = await fillAmbient(item, {
    store,
    fetchAt: async () => { throw new Error('weather down'); },
    reachBridge: async () => { throw Object.assign(new Error('豆單找不到'), { answered: true }); }
  });
  assert.equal(out.error, 'weather down');
  assert.equal(out.item.ambientChecked, true);
});
