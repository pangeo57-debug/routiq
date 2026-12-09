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
fs.writeFileSync(path.join(out, 'robots.txt'), 'User-agent: *\nDisallow: /\n');

const html = fs.readFileSync(path.join(root, 'routiq.html'), 'utf8').replace(/<!--[\s\S]*?-->\n?/g, '');
fs.writeFileSync(path.join(out, 'routiq.html'), html);
// The root address is the presentation page; the app lives at /routiq.html
// (installed apps start there) and /app.
fs.writeFileSync(path.join(out, 'index.html'), fs.readFileSync(path.join(root, 'landing/index.html'), 'utf8').replace(/<!--[\s\S]*?-->\n?/g, ''));
fs.mkdirSync(path.join(out, 'landing'));
fs.copyFileSync(path.join(root, 'landing/img/day.png'), path.join(out, 'landing/day.png'));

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
fs.writeFileSync(path.join(out, 'tmp-src/js/scheduler.js'), sch.replace("const API_BASE = '';", `const API_BASE = ${JSON.stringify(API)};`));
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
  const u = new URL(req.url); let p = decodeURIComponent(u.pathname);
  // The Google Maps browser key: set as the secret GOOGLE_MAPS_API_KEY on this
  // Worker in the Cloudflare dashboard, never in the repository. It is visible
  // to browsers by design; Google restricts it to this site's address.
  if (p === '/google-maps-config.js') return new Response('window.ROUTEPAL_GOOGLE_MAPS_API_KEY=' + JSON.stringify(String((env && env.GOOGLE_MAPS_API_KEY) || '').trim()) + ';\\n',
    { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
  if (p === '/') p = '/index.html';
  if (p === '/app' || p === '/app/') p = '/routiq.html';
  const f = F[p];
  if (!f) return new Response('Not found', { status: 404 });
  const h = { 'content-type': f[0], 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY', 'x-robots-tag': 'noindex, nofollow', 'cache-control': /\\.(woff2|png)$/.test(p) ? 'public, max-age=604800' : 'no-cache' };
  return new Response(bin(f[1]), { headers: h });
} };
`);
console.log('dist-worker/index.js', Math.round(fs.statSync(path.join(wdir, 'index.js')).size / 1024), 'KB');
