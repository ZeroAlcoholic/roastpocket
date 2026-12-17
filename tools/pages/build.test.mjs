import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite, checkSlug, precacheList } from './build.mjs';

const TMP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp');
mkdirSync(TMP, { recursive: true });
const SLUG = 'q7m2-kettle-v9x4r8';

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));

test('slug check: rejects short, guessable or malformed names; accepts a random one', () => {
  for (const bad of ['', 'abc', 'index-q7m2k9x4r8zz', 'app-q7m2k9x4r8zz01', 'Q7M2-KETTLE-V9X4R8', 'q7m2/kettle/v9x4r8', '-q7m2-kettle-v9x4r8']) {
    assert.throws(() => checkSlug(bad), `${bad} must be refused`);
  }
  assert.doesNotThrow(() => checkSlug(SLUG));
});

test('site: everything inside the secret folder, nothing outside names it, no index.html anywhere', () => {
  const out = mkdtempSync(path.join(TMP, 'pages-'));
  assert.equal(buildSite(out, SLUG, '0123456789abcdef'), `${SLUG}/app.html`);
  assert.deepEqual(readdirSync(out).sort(), ['.nojekyll', SLUG], 'site root holds no page and no app file');
  const files = walk(out).map((f) => path.relative(out, f).split(path.sep).join('/'));
  assert.ok(!files.some((f) => /(^|\/)index\.html$/.test(f)));
  assert.ok(!files.some((f) => f.includes('tests/') || f.endsWith('dev_server.py') || f.endsWith('simulate.js')), 'test and tool-only files stay out');
  for (const f of files.filter((x) => !x.startsWith(`${SLUG}/`))) {
    assert.ok(!readFileSync(path.join(out, f), 'utf8').includes(SLUG), `${f} must not name the secret folder`);
  }
  const site = path.join(out, SLUG);
  const sw = readFileSync(path.join(site, 'sw.js'), 'utf8');
  assert.ok(sw.includes("'el600-pwa-0123456789ab'") && !sw.includes("'el600-pwa-dev'"));
  for (const rel of precacheList(sw)) assert.ok(existsSync(path.join(site, rel)), `precached ${rel} is published`);
  assert.equal(JSON.parse(readFileSync(path.join(site, 'manifest.webmanifest'), 'utf8')).start_url, './app.html');
  assert.ok(readFileSync(path.join(site, 'app.html'), 'utf8').includes('noindex'));
});

test('site: refuses a bad version, a non-empty output folder, or a sw.js without its lists', () => {
  const out = mkdtempSync(path.join(TMP, 'pages-'));
  assert.throws(() => buildSite(out, SLUG, 'main'));
  buildSite(out, SLUG, 'abcdef1');
  assert.throws(() => buildSite(out, SLUG, 'abcdef1'), /must be empty/);
  assert.throws(() => precacheList('const X = 1;'), /ASSETS list not found/);
  assert.throws(() => precacheList('const ASSETS = [];'), /empty/);
});
