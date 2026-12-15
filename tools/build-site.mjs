// Builds what a browser gets, into dist/: only the files the app needs, with
// the JavaScript and CSS minified and the HTML comments removed. Notes, tests,
// measurements and the worker's source stay out.
// Minifying slows copying; it does not stop it. Code sent to a browser can
// always be read. Real protection of the planner = running it on a server.
//   node tools/build-site.mjs           (needs esbuild: npx downloads it)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);

const copy = (rel) => fs.cpSync(path.join(root, rel), path.join(out, rel), { recursive: true });
['fonts', 'vendor', 'demo-sets', 'manifest.json', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'].forEach(copy);

// Search engines: stay out while this is a Beta. robots.txt is a polite
// request, not a lock — nothing secret is ever served, so nothing relies on it.
// Until the own domain exists the site stays out of search (and of AI
// crawlers, which read robots.txt too); ROUTEPAL_INDEX=1 opens both.
const OPEN = process.env.ROUTEPAL_INDEX === '1';
const SITE_URL = (process.env.ROUTEPAL_SITE || 'https://routepal-app.gmjvbyb6wp-e72.workers.dev').replace(/\/$/, '');
fs.writeFileSync(path.join(out, 'robots.txt'), OPEN ? `User-agent: *\nAllow: /\nDisallow: /routiq.html\nDisallow: /demo-sets/\n` : 'User-agent: *\nDisallow: /\n');
// llms.txt: a plain summary for AI assistants (llmstxt.org), at the site root.
fs.writeFileSync(path.join(out, 'llms.txt'), fs.readFileSync(path.join(root, 'landing/llms.txt'), 'utf8').replace(/\{\{SITE\}\}/g, SITE_URL));

const API_HOST = (process.env.ROUTEPAL_API || 'https://routepal-api.gmjvbyb6wp-e72.workers.dev').replace(/\/$/, '');
// The page's own CSP names the one API it may talk to; a build for another API names that one.
const html = fs.readFileSync(path.join(root, 'routiq.html'), 'utf8').replace(/<!--[\s\S]*?-->\n?/g, '')
  .replace('https://routepal-api.gmjvbyb6wp-e72.workers.dev', API_HOST);
fs.writeFileSync(path.join(out, 'routiq.html'), html);
// The root address is the presentation page; the app lives at /routiq.html
// (installed apps start there) and /app.
// Presentation pages: English at /, Greek at /el/, from one template and
// landing/copy.json. Reviews marked "placeholder" are left out until real ones
// are filled in. SITE = the final address (for canonical / hreflang links).
// Until the own domain exists, pages say noindex: indexing a temporary
// address and then moving costs the ranking.
{
  const SITE = (process.env.ROUTEPAL_SITE || 'https://routepal-app.gmjvbyb6wp-e72.workers.dev').replace(/\/$/, '');
  const INDEX = process.env.ROUTEPAL_INDEX === '1';
  const tpl = fs.readFileSync(path.join(root, 'landing/template.html'), 'utf8');
  const copy = JSON.parse(fs.readFileSync(path.join(root, 'landing/copy.json'), 'utf8'));
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  for (const L of ['en', 'el']) {
    const c = copy[L];
    const stores = `<div class="stores" aria-label="${esc(c.storeSoon)}"><span class="store"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.4 12.6c0-2.5 2-3.6 2.1-3.7-1.2-1.7-3-1.9-3.6-2-1.5-.2-3 .9-3.8.9s-2-.9-3.3-.9c-1.7 0-3.3 1-4.1 2.5-1.8 3.1-.5 7.6 1.3 10.1.8 1.2 1.8 2.6 3.1 2.5 1.2 0 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.4.9-1.4 1.3-2.7 1.3-2.8 0 0-2.5-1-2.4-4.2zM14 5.3c.7-.8 1.1-1.9 1-3-1 0-2.1.7-2.8 1.5-.6.7-1.2 1.8-1 2.9 1 .1 2.1-.6 2.8-1.4z"/></svg><span><small>${esc(c.storeSoon)}</small><b>App Store</b></span></span><span class="store"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.6 2.3 13.5 12l-9.9 9.7c-.4-.2-.6-.6-.6-1.1V3.4c0-.5.2-.9.6-1.1zm11 10.8 2.7 2.7-11.6 6.6 8.9-9.3zm3.9-4.1 2.6 1.5c.8.5.8 1.7 0 2.2l-2.6 1.5-3-3 3-2.2zM5.7 1.6l11.6 6.6-2.7 2.7-8.9-9.3z"/></svg><span><small>${esc(c.storeSoon)}</small><b>Google Play</b></span></span></div>`;
    const revs = copy.reviews.filter(r => !r.placeholder);
    const reviews = revs.length ? `<section id="reviews"><div class="w"><div class="center"><h2>${esc(c.revH)}</h2></div><div class="revs">` +
      revs.map(r => `<figure class="rvw rv" style="margin:0"><div class="st" aria-hidden="true">★★★★★</div><p>“${esc(r[L])}”</p><footer><b>${esc(r.name)}</b>${esc(r['role_' + L])}</footer></figure>`).join('') +
      '</div></div></section>' : '';
    const vars = { ...c, SITE, APP: '/app', STORES: stores, REVIEWS: reviews,
      ROBOTS: INDEX ? '' : '<meta name="robots" content="noindex, nofollow">' };
    const raw = new Set(['h1', 'STORES', 'REVIEWS', 'ROBOTS']);
    const page = tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => {
      if (!(k in vars)) { console.error('landing: missing', k, L); process.exit(1); }
      return raw.has(k) ? vars[k] : esc(vars[k]);
    });
    const dest = L === 'en' ? out : path.join(out, 'el');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'index.html'), page);
  }
}
fs.cpSync(path.join(root, 'landing/img'), path.join(out, 'landing'), { recursive: true });

const js = ['sw.js', ...fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js')).map(f => 'js/' + f)];
const css = ['css/app.css'];
for (const f of [...js, ...css]) fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
// Plain scripts, not modules: top-level names (App, Scheduler, …) stay as they
// are, because the pages and the planner's worker call them by name.
// The server the built app talks to (sync, address lookups). The source keeps
// it empty, so tests and local runs use the free services.
const API = process.env.ROUTEPAL_API || 'https://routepal-api.gmjvbyb6wp-e72.workers.dev';
const sch = fs.readFileSync(path.join(root, 'js/scheduler.js'), 'utf8');
if (!sch.includes("const API_BASE = '';")) { console.error('API_BASE line not found in js/scheduler.js'); process.exit(1); }
fs.mkdirSync(path.join(out, 'tmp-src/js'), { recursive: true });
let BUILD = '';
try { BUILD = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim(); } catch (e) {}
fs.writeFileSync(path.join(out, 'tmp-src/js/scheduler.js'), sch.replace("const API_BASE = '';", `const API_BASE = ${JSON.stringify(API)};`).replace("const APP_BUILD = '';", `const APP_BUILD = ${JSON.stringify(BUILD)};`));
fs.writeFileSync(path.join(out, 'version.json'), JSON.stringify({ build: BUILD }));
execFileSync('npx', ['--yes', 'esbuild@0.24.0', ...js, ...css, '--minify', '--legal-comments=none',
  '--target=es2019', '--outdir=' + out, '--outbase=' + root], { cwd: root, stdio: 'inherit' });
execFileSync('npx', ['--yes', 'esbuild@0.24.0', path.join(out, 'tmp-src/js/scheduler.js'), '--minify', '--legal-comments=none',
  '--target=es2019', '--outfile=' + path.join(out, 'js/scheduler.js'), '--allow-overwrite'], { cwd: root, stdio: 'inherit' });
fs.rmSync(path.join(out, 'tmp-src'), { recursive: true, force: true });

// Nothing that looks like a key may leave in what browsers receive.
const keyLike = /AIza[0-9A-Za-z_-]{35}|sk-ant-|\bsk-[A-Za-z0-9]{32,}|\b(sk|rk)_(live|test)_|-----BEGIN [A-Z ]*PRIVATE KEY|[?&](apiKey|api_key)=[A-Za-z0-9_-]{30,}/;
const scan = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, e.name);
  if (e.isDirectory()) scan(p);
  else if (/\.(html|js|css|json|txt)$/.test(p) && keyLike.test(fs.readFileSync(p, 'utf8'))) { console.error('key-like text in', p); process.exit(1); }
} };
scan(out);

const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((a, e) =>
  a + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
console.log('dist/', Math.round(size(out) / 1024), 'KB');

// The same files packed into one Worker script (dist-worker/index.js). From
// a cloud session the static-asset upload is refused; a Worker script uploads
// with the account's token like any other. Served with the right type, cached
// briefly, and with the security headers a static host could not send.
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json', png: 'image/png', txt: 'text/plain; charset=utf-8', woff2: 'font/woff2', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' };
const files = {};
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, e.name);
  if (e.isDirectory()) walk(p);
  else files['/' + path.relative(out, p).split(path.sep).join('/')] = [types[p.split('.').pop()] || 'application/octet-stream', fs.readFileSync(p).toString('base64')];
} };
walk(out);
const wdir = path.join(root, 'dist-worker');
fs.rmSync(wdir, { recursive: true, force: true }); fs.mkdirSync(wdir);
fs.writeFileSync(path.join(wdir, 'index.js'), `const F = ${JSON.stringify(files)};
const bin = (b) => Uint8Array.from(atob(b), c => c.charCodeAt(0));
export default { fetch(req, env) {
  const u = new URL(req.url); let p;
  try { p = decodeURIComponent(u.pathname); } catch (e) { return new Response('Bad request', { status: 400 }); }
  // The Google Maps browser key: set as the secret GOOGLE_MAPS_API_KEY on this
  // Worker in the Cloudflare dashboard, never in the repository. It is visible
  // to browsers by design; Google restricts it to this site's address.
  if (p === '/google-maps-config.js') return new Response('window.ROUTEPAL_GOOGLE_MAPS_API_KEY=' + JSON.stringify(String((env && env.GOOGLE_MAPS_API_KEY) || '').trim()) + ';\\n',
    { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
  if (p === '/') p = '/index.html';
  if (p === '/el' || p === '/el/') p = '/el/index.html';
  if (p === '/app' || p === '/app/') p = '/routiq.html';
  const f = F[p];
  if (!f) return new Response('Not found', { status: 404 });
  const h = { 'content-type': f[0], 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    'strict-transport-security': 'max-age=31536000',
    'permissions-policy': 'camera=(self), microphone=(self), geolocation=(self), payment=(), usb=(), serial=(), bluetooth=()',
    // The page carries its CSP in a meta tag (so GitHub Pages has it too); a
    // header adds what a meta tag cannot: no other site may frame the app.
    ...(f[0].startsWith('text/html') ? { 'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'" } : {}),
    'x-robots-tag': 'noindex, nofollow', 'cache-control': /\\.(woff2|png)$/.test(p) ? 'public, max-age=604800' : 'no-cache' };
  return new Response(bin(f[1]), { headers: h });
} };
`);
console.log('dist-worker/index.js', Math.round(fs.statSync(path.join(wdir, 'index.js')).size / 1024), 'KB');
