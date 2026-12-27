// Builds the GitHub Pages site from web/.
//   node tools/pages/build.mjs <outDir> <slug> <version>
// Address: https://<user>.github.io/<repo>/<slug>.html - one short segment, no index.html.
// - The three files that name the page carry the slug in their own names:
//   <slug>.html (the app), <slug>.webmanifest, <slug>-sw.js. The page finds its manifest and
//   its service worker through its own tags. Every other file (styles, modules) has a
//   guessable path and never mentions the slug, so a guessable path cannot lead to the page.
//   The root has no page, so it answers 404. The slug is a repository secret.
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
const RENAMED = ['app.html', 'manifest.webmanifest'];

export function checkSlug(slug) {
  if (!/^[a-z0-9]{8,32}$/.test(slug || '')) {
    throw new Error('slug must be 8-32 chars of a-z and 0-9 (set repository secret PAGE_SLUG)');
  }
  if (!/[0-9]/.test(slug) || !/[a-z]/.test(slug)) throw new Error('slug must mix letters and digits');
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

function rewrite(text, name, from, to) {
  if (!text.includes(from)) throw new Error(`${name}: expected text not found: ${from}`);
  return text.split(from).join(to);
}

export function buildSite(outDir, slug, version) {
  checkSlug(slug);
  if (!/^[0-9a-f]{7,40}$/.test(version || '')) throw new Error('version must be a commit id');
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} must be empty`);
  mkdirSync(outDir, { recursive: true });
  const page = `${slug}.html`;
  const manifest = `${slug}.webmanifest`;
  const worker = `${slug}-sw.js`;
  const read = (f) => readFileSync(path.join(WEB, f), 'utf8');

  let sw = read('sw.js');
  const files = precacheList(sw);
  for (const f of RENAMED) if (!files.includes(f)) throw new Error(`sw.js must precache ${f}`);
  for (const rel of files.filter((f) => !RENAMED.includes(f))) {
    const from = path.join(WEB, rel);
    if (!existsSync(from)) throw new Error(`sw.js precaches ${rel}, which does not exist`);
    mkdirSync(path.dirname(path.join(outDir, rel)), { recursive: true });
    cpSync(from, path.join(outDir, rel));
  }

  let html = read('app.html');
  html = rewrite(html, 'app.html', 'href="manifest.webmanifest"', `href="${manifest}"`);
  html = rewrite(html, 'app.html', '<meta name="sw" content="sw.js">', `<meta name="sw" content="${worker}">`);
  // The page names its own version: the cache list can already hold a newer one.
  html = rewrite(html, 'app.html', '<meta name="ver" content="dev">', `<meta name="ver" content="${version.slice(0, 7)}">`);
  writeFileSync(path.join(outDir, page), html);

  const mf = JSON.parse(read('manifest.webmanifest'));
  if (mf.start_url !== './app.html') throw new Error('manifest: start_url must be ./app.html');
  mf.start_url = `./${page}`;
  writeFileSync(path.join(outDir, manifest), JSON.stringify(mf, null, 2));

  sw = rewrite(sw, 'sw.js', "'./app.html'", `'./${page}'`);
  sw = rewrite(sw, 'sw.js', "'./manifest.webmanifest'", `'./${manifest}'`);
  sw = rewrite(sw, 'sw.js', "'el600-pwa-dev'", `'el600-pwa-${version.slice(0, 12)}'`);
  writeFileSync(path.join(outDir, worker), sw);

  // Pages would otherwise run Jekyll, which skips some files.
  writeFileSync(path.join(outDir, '.nojekyll'), '');
  return page;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [outDir, slug, version] = process.argv.slice(2);
  try {
    buildSite(path.resolve(outDir || ''), slug, version);
    // The page name is the secret: never print it (Actions logs of a public repo are public).
    console.log('site built');
  } catch (err) {
    console.error(`pages build failed: ${err.message}`);
    process.exit(1);
  }
}
