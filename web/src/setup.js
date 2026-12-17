// Google link setup as one link, so the phone never has to type the Apps Script address
// or the key:  <page>#setup=1.<Apps Script deployment id>.<key>
// Only the id travels (the rest of the address is fixed) and nothing is wrapped in
// base64/JSON: every character saved makes the QR coarser for an old phone camera.
// The computer shows the link as a QR; the phone scans it in Settings (or opens it).
// The part after '#' never leaves the phone: browsers do not send it to any server.
// Pure functions only; the camera and QR drawing live in pairing.js.

const PREFIX = 'https://script.google.com/macros/s/';
const SUFFIX = '/exec';
const APPS_SCRIPT = /^https:\/\/script\.google\.com\/macros\/s\/([A-Za-z0-9_-]{20,})\/exec$/;

// A random key of 32-128 characters: letters, digits, '_' and '-'.
export function validateConfig({ url, secret }) {
  const u = String(url || '').trim();
  const s = String(secret || '').trim();
  if (!APPS_SCRIPT.test(u)) throw new Error('Apps Script 網址要是 https://script.google.com/macros/s/…/exec');
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(s)) throw new Error('金鑰要 32–128 個英數字');
  return { url: u, secret: s };
}

// 64 hex characters from the platform's secure random source.
export function makeSecret(rand = (a) => crypto.getRandomValues(a)) {
  return Array.from(rand(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function encodeSetup(pageUrl, cfg) {
  const c = validateConfig(cfg);
  const id = c.url.match(APPS_SCRIPT)[1];
  return `${String(pageUrl).split('#')[0]}#setup=1.${id}.${c.secret}`;
}

// Accepts the whole link, a bare '#setup=…' or 'setup=…'. Returns null when the text
// carries no setup at all (an ordinary QR, a plain page link), and throws when it does
// carry one that is damaged or invalid, so a bad code is reported, never half-applied.
export function parseSetup(text) {
  const m = String(text || '').match(/(?:^|[#&])setup=([^&#\s]*)/);
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts[0] !== '1') throw new Error('設定碼版本不符，請重新產生');
  if (parts.length !== 3) throw new Error('設定碼損壞，請重新產生');
  return validateConfig({ url: `${PREFIX}${parts[1]}${SUFFIX}`, secret: parts[2] });
}
