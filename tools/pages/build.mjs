// Builds the GitHub Pages site from web/.
//   node tools/pages/build.mjs <outDir> <slug> <version>
// - The whole app goes into <outDir>/<slug>/ and the site root stays empty, so the root
//   and every guessable path answer 404. The manifest, the service worker and the cache
//   list all live inside the secret folder too: a file at a guessable address that named
//   the page would give the address away. The slug comes from a repository secret, so the
//   public repo never shows it.
// - The app keeps its entry name app.html: the folder is the secret, not the file name.
// - The service-worker cache name gets <version> (the commit id), so an installed phone
//   drops the old cache and loads the new build.
// - Exactly the files the service worker precaches are copied (sw.js ASSETS is the single
//   list), so tests, the dev server and tool-only modules stay out.
// Fails (exit 1) on a weak slug, a bad version, a non-empty output folder or a source that
// no longer has the text it rewrites, instead of publishing a half-built site.
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web');

export function checkSlug(slug) {
  if (!/^[a-z0-9][a-z0-9-]{14,62}[a-z0-9]$/.test(slug || '')) {
    throw new Error('slug must be 16-64 chars of a-z, 0-9 and inner dashes (set repository secret PAGE_SLUG)');
  }
  if (/^(index|app|home|main|roast|el600)/.test(slug)) throw new Error('slug must not start with a guessable word');
}

// The precache list in sw.js, as relative paths.
export function precacheList(swSource) {
  const m = swSource.match(/const ASSETS = \[([\s\S]*?)\];/);
  if (!m) throw new Error('sw.js: ASSETS list not found');
  const list = [...m[1].matchAll(/'\.\/([^']+)'/g)].map((x) => x[1]);
  if (!list.length) throw new Error('sw.js: ASSETS list is empty');
  return list;
}

export function buildSite(outDir, slug, version) {
  checkSlug(slug);
  if (!/^[0-9a-f]{7,40}$/.test(version || '')) throw new Error('version must be a commit id');
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} must be empty`);
  const site = path.join(outDir, slug);
  mkdirSync(site, { recursive: true });
  const sw = readFileSync(path.join(WEB, 'sw.js'), 'utf8');
  const files = precacheList(sw);
  for (const rel of files) {
    const from = path.join(WEB, rel);
    if (!existsSync(from)) throw new Error(`sw.js precaches ${rel}, which does not exist`);
    mkdirSync(path.dirname(path.join(site, rel)), { recursive: true });
    cpSync(from, path.join(site, rel));
  }
  const cacheFrom = "'el600-pwa-dev'";
  if (!sw.includes(cacheFrom)) throw new Error(`sw.js: expected text not found: ${cacheFrom}`);
  writeFileSync(path.join(site, 'sw.js'), sw.split(cacheFrom).join(`'el600-pwa-${version.slice(0, 12)}'`));
  // Pages would otherwise run Jekyll, which skips some files.
  writeFileSync(path.join(outDir, '.nojekyll'), '');
  return `${slug}/app.html`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [outDir, slug, version] = process.argv.slice(2);
  try {
    buildSite(path.resolve(outDir || ''), slug, version);
    // The page path holds the secret: never print it (Actions logs of a public repo are public).
    console.log('site built');
  } catch (err) {
    console.error(`pages build failed: ${err.message}`);
    process.exit(1);
  }
}
