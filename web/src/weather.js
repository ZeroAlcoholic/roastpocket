// Outdoor conditions at CHARGE (temperature, humidity, pressure) from Open-Meteo.
// No API key; the request carries only the saved coordinates, rounded to 0.01° (~1 km):
// finer adds nothing, the weather model grid is a few km, and a whole city ("新北") is too
// coarse (it spans coast and mountains). This is outdoor air, not the roasting room.
//
// fetchAmbient throws on any malformed or out-of-range reply; callers store nothing then
// (an absent reading is shown as "—", never a guessed value).

const API = 'https://api.open-meteo.com/v1/forecast';
const LOC_KEY = 'el600.ambient.loc';
export const AMBIENT_MAX_AGE_MS = 15 * 60 * 1000; // the model updates every 15 min

export function roundCoord(v) {
  return Math.round(Number(v) * 100) / 100;
}

export function parseLocation(text) {
  const m = String(text || '').trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = roundCoord(m[1]);
  const lon = roundCoord(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

export function loadLocation(storage = globalThis.localStorage) {
  try {
    const v = JSON.parse(storage.getItem(LOC_KEY) || 'null');
    return v && Number.isFinite(v.lat) && Number.isFinite(v.lon) ? v : null;
  } catch (_e) {
    return null; // corrupt entry = no location set; the settings card shows it as unset
  }
}

export function saveLocation(loc, storage = globalThis.localStorage) {
  if (loc === null) storage.removeItem(LOC_KEY);
  else storage.setItem(LOC_KEY, JSON.stringify({ lat: roundCoord(loc.lat), lon: roundCoord(loc.lon) }));
}

export function ambientUrl(loc) {
  return `${API}?latitude=${roundCoord(loc.lat)}&longitude=${roundCoord(loc.lon)}` +
    '&current=temperature_2m,relative_humidity_2m,surface_pressure&timezone=UTC';
}

function num(v, lo, hi, name) {
  const n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n) || n < lo || n > hi) {
    throw new Error(`天氣資料欄位 ${name} 不合理：${v}`);
  }
  return n;
}

export function parseAmbient(json) {
  const c = json && json.current;
  if (!c) throw new Error('天氣資料缺少 current');
  return {
    tempC: num(c.temperature_2m, -40, 60, 'temperature_2m'),
    rhPct: num(c.relative_humidity_2m, 0, 100, 'relative_humidity_2m'),
    hPa: num(c.surface_pressure, 500, 1100, 'surface_pressure'),
    obsUtc: typeof c.time === 'string' ? `${c.time}Z` : null,
    source: 'open-meteo'
  };
}

export async function fetchAmbient(loc, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (!loc) throw new Error('未設定地點');
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(ambientUrl(loc), ctrl ? { signal: ctrl.signal } : {});
    if (!res.ok) throw new Error(`天氣服務回應 ${res.status}`);
    return parseAmbient(await res.json());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// One reading reused for 15 minutes (several batches share it; the source does not change
// faster). get() resolves to a reading or null with lastError set.
export class AmbientCache {
  constructor({ fetcher = fetchAmbient, now = () => Date.now() } = {}) {
    this.fetcher = fetcher;
    this.now = now;
    this.last = null;
    this.lastError = '';
  }

  async get(loc) {
    if (!loc) { this.lastError = '未設定地點'; return null; }
    const key = `${roundCoord(loc.lat)},${roundCoord(loc.lon)}`;
    if (this.last && this.last.key === key && this.now() - this.last.atMs < AMBIENT_MAX_AGE_MS) return this.last.reading;
    try {
      const reading = await this.fetcher(loc);
      this.last = { key, atMs: this.now(), reading };
      this.lastError = '';
      return reading;
    } catch (err) {
      this.lastError = err && err.name === 'AbortError' ? '逾時' : (err && err.message) || String(err);
      return null;
    }
  }
}

export function formatAmbient(a) {
  return a ? `${Math.round(a.tempC)}° ${Math.round(a.rhPct)}%` : '—';
}
