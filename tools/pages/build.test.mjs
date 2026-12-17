import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite, checkSlug, precacheList } from './build.mjs';

const TMP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp');
mkdirSync(TMP, { recursive: true });
const SLUG = 'q7m2k9x4';

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));

test('slug check: rejects short, guessable, single-class or malformed names; accepts a random one', () => {
  for (const bad of ['', 'abc1234', 'abcdefgh', '12345678', 'index9x4', 'app7k2m9', 'Q7M2K9X4', 'q7m2-k9x4', 'q7m2/k9x4']) {
    assert.throws(() => checkSlug(bad), `${bad} must be refused`);
  }
  assert.doesNotThrow(() => checkSlug(SLUG));
});

test('site: one-segment address, no index.html, only slug-named files mention the slug', () => {
  const out = mkdtempSync(path.join(TMP, 'pages-'));
  assert.equal(buildSite(out, SLUG, '0123456789abcdef'), `${SLUG}.html`);
  const files = walk(out).map((f) => path.relative(out, f).split(path.sep).join('/'));
  for (const f of [`${SLUG}.html`, `${SLUG}.webmanifest`, `${SLUG}-sw.js`]) assert.ok(files.includes(f), `${f} published`);
  for (const f of ['index.html', 'app.html', 'manifest.webmanifest', 'sw.js']) assert.ok(!files.includes(f), `${f} must not exist`);
  assert.ok(!files.some((f) => f.includes('tests/') || f.endsWith('dev_server.py') || f.endsWith('simulate.js')), 'test and tool-only files stay out');
  for (const f of files.filter((x) => !x.startsWith(SLUG))) {
    assert.ok(!readFileSync(path.join(out, f), 'utf8').includes(SLUG), `${f} has a guessable path and must not name the page`);
  }
  const html = readFileSync(path.join(out, `${SLUG}.html`), 'utf8');
  assert.ok(html.includes(`href="${SLUG}.webmanifest"`) && html.includes(`<meta name="sw" content="${SLUG}-sw.js">`));
  assert.ok(html.includes('noindex'));
  const sw = readFileSync(path.join(out, `${SLUG}-sw.js`), 'utf8');
  assert.ok(sw.includes("'el600-pwa-0123456789ab'") && !sw.includes("'el600-pwa-dev'"));
  for (const rel of precacheList(sw)) assert.ok(existsSync(path.join(out, rel)), `precached ${rel} is published`);
  assert.equal(JSON.parse(readFileSync(path.join(out, `${SLUG}.webmanifest`), 'utf8')).start_url, `./${SLUG}.html`);
});

test('site: refuses a bad version, a non-empty output folder, or a sw.js without its lists', () => {
  const out = mkdtempSync(path.join(TMP, 'pages-'));
  assert.throws(() => buildSite(out, SLUG, 'main'));
  buildSite(out, SLUG, 'abcdef1');
  assert.throws(() => buildSite(out, SLUG, 'abcdef1'), /must be empty/);
  assert.throws(() => precacheList('const X = 1;'), /ASSETS list not found/);
  assert.throws(() => precacheList('const ASSETS = [];'), /empty/);
});
