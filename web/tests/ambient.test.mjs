// Outdoor conditions (Open-Meteo) and the Artisan export of knob values / ambient fields.
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAmbient, parseLocation, roundCoord, ambientUrl, fetchAmbient, AmbientCache, AMBIENT_MAX_AGE_MS, formatAmbient } from '../src/weather.js';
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
  assert.match(withAmb, /'specialeventsvalue': \[9, 5\]/);
  assert.match(withAmb, /'ambientTemp': 19/);
  assert.match(withAmb, /'ambient_humidity': 94/);
  assert.match(withAmb, /'ambient_pressure': 1019\.2/);
  const without = buildAlog(b, samples, { sessionId: 'S' });
  assert.doesNotMatch(without, /ambientTemp/);
});
