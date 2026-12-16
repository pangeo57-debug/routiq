// Fails if anything that looks like a real key is in a file git tracks.
// Keys live only as Worker secrets (Cloudflare), never in the repository.
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const PATTERNS = [
  ['Google key', /AIza[0-9A-Za-z_-]{35}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}/],
  ['Stripe secret key', /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['key in a URL', /[?&](apiKey|api_key|key)=[A-Za-z0-9_-]{30,}/],
  ['key assigned in code', /(api[_-]?key|apikey|secret|token|password)['"]?\s*[:=]\s*['"][A-Za-z0-9_\-]{30,}['"]/i],
];

// The one token that is public by design: Cloudflare Web Analytics' site
// token is sent to every visitor's browser in the page itself, and can do
// nothing but count page views. Exactly that, and only that, is allowed.
const PUBLIC = [/const ANALYTICS_TOKEN = '[0-9a-f]{32}';/g, /data-cf-beacon='\{"token": "[0-9a-f]{32}"\}'/g];

test('no key, token or password in any tracked file', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
    .filter(f => !/\.(png|jpg|woff2|ico)$/.test(f) && f !== 'test/no-secrets.test.js');
  const found = [];
  for (const f of files) {
    let text; try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch (e) { continue; }
    for (const re of PUBLIC) text = text.replace(re, '');
    for (const [name, re] of PATTERNS) if (re.test(text)) found.push(`${f}: ${name}`);
  }
  assert.deepEqual(found, [], 'remove these and put the key in the Worker secrets instead');
});

test('files that hold secrets are ignored by git', () => {
  const out = execFileSync('git', ['check-ignore', '.env', '.env.local', 'worker/.dev.vars', 'google-maps-config.js', 'x.pem'], { cwd: root, encoding: 'utf8' });
  assert.equal(out.trim().split('\n').length, 5);
});
