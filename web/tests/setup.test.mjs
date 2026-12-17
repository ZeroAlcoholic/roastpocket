import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, makeSecret, encodeSetup, parseSetup } from '../src/setup.js';
import { setupQrSvg } from '../src/pairing.js';

const URL_OK = 'https://script.google.com/macros/s/AKfycbx1234567890abcdefghij_KLMN-op/exec';
const KEY = 'a'.repeat(16) + '0123456789abcdef0123456789abcdef';

test('config check: accepts an Apps Script /exec address and a 32+ character key, refuses the rest', () => {
  assert.deepEqual(validateConfig({ url: ` ${URL_OK} `, secret: ` ${KEY} ` }), { url: URL_OK, secret: KEY });
  for (const url of ['http://script.google.com/macros/s/AKfycbx1234567890abcdefghij/exec', 'https://script.google.com/macros/s/AKfycbx1234567890abcdefghij/dev', 'https://evil.example/macros/s/AKfycbx1234567890abcdefghij/exec', '']) {
    assert.throws(() => validateConfig({ url, secret: KEY }), /Apps Script/, url);
  }
  for (const secret of ['short', 'x'.repeat(31), `${'x'.repeat(40)} y`, 'ä'.repeat(40)]) {
    assert.throws(() => validateConfig({ url: URL_OK, secret }), /金鑰/, secret);
  }
});

test('key: 64 hex characters, different each time', () => {
  const a = makeSecret();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, makeSecret());
  assert.doesNotThrow(() => validateConfig({ url: URL_OK, secret: a }));
});

test('setup link: round trip from the whole link or the bare hash; an old hash is replaced', () => {
  const link = encodeSetup('https://x.github.io/r/abc12345.html#setup=old', { url: URL_OK, secret: KEY });
  assert.ok(link.startsWith('https://x.github.io/r/abc12345.html#setup='));
  assert.equal(link.split('#').length, 2);
  assert.deepEqual(parseSetup(link), { url: URL_OK, secret: KEY });
  assert.deepEqual(parseSetup(`#${link.split('#')[1]}`), { url: URL_OK, secret: KEY });
});

test('setup link: no setup -> null; damaged or invalid setup -> a reason, never a partial config', () => {
  const id = URL_OK.split('/')[5];
  assert.equal(parseSetup('https://example.com/page.html'), null);
  assert.equal(parseSetup(''), null);
  assert.throws(() => parseSetup(`#setup=2.${id}.${KEY}`), /版本/);
  assert.throws(() => parseSetup(`#setup=1.${id}`), /損壞/);
  assert.throws(() => parseSetup(`#setup=1.${id}.${KEY}.x`), /損壞/);
  assert.throws(() => parseSetup(`#setup=1.short.${KEY}`), /Apps Script/);
  assert.throws(() => parseSetup(`#setup=1.${id}/x.${KEY}`), /Apps Script/);
  assert.throws(() => parseSetup(`#setup=1.${id}/../x.${KEY}`), /損壞/, "a path cannot slip in");
  assert.throws(() => parseSetup(`#setup=1.${id}.short`), /金鑰/);
  assert.deepEqual(parseSetup(`#setup=1.${id}.${KEY}`), { url: URL_OK, secret: KEY });
});

test('setup QR: a square SVG with a quiet zone, sized for the link it carries', () => {
  const link = encodeSetup('https://zeroalcoholic.github.io/roastpocket/q7m2k9x4.html', { url: URL_OK, secret: makeSecret() });
  const svg = setupQrSvg(link);
  const m = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(m && m[1] === m[2]);
  const modules = Number(m[1]) - 8;
  assert.ok(modules >= 21 && (modules - 17) % 4 === 0, `valid QR size (${modules})`);
  assert.ok(modules <= 61, `coarse enough for an old phone camera (${modules})`);
});
