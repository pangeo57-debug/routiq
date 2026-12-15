'use strict';
/**
 * Values from the person's data (ids, times, names) must not become code.
 * Imported files, calendar files and the account copy can carry anything, so
 * an id like  ');doEvil();('  must stay a string.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { loadApp } = require('./harness');

const files = fs.readdirSync(path.join(__dirname, '..', 'js')).filter(f => f.endsWith('.js')).map(f => [f, fs.readFileSync(path.join(__dirname, '..', 'js', f), 'utf8')]);

test('no inline handler puts a value inside quotes by hand (esc() is undone by the browser there)', () => {
  const bad = [];
  for (const [f, s] of files) s.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/on[a-z]+="[^"]*'\$\{[^}]*\}'[^"]*"/g)) bad.push(`${f}:${i + 1} ${m[0].slice(0, 80)}`);
  });
  assert.deepStrictEqual(bad, []);
});

test('no id or setting goes into an attribute unescaped', () => {
  const bad = [];
  for (const [f, s] of files) s.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/[a-z-]+="[^"$]*\$\{(st|s|x|j|job|slot)\.(id|studentId|fuelConsumption|travelMargin|homeGapMin)\b[^}]*\}/g)) bad.push(`${f}:${i + 1} ${m[0].slice(0, 80)}`);
  });
  assert.deepStrictEqual(bad, []);
});

test('jsq: whatever the value, the handler receives exactly that string', () => {
  const { ctx } = loadApp();
  const jsq = ctx.jsq || require('vm').runInContext('jsq', ctx);
  const unhtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const p of [`');alert(1);('`, `\\');alert(1);//`, `"><svg onload=alert(1)>`, `</script><script>alert(1)</script>`, ` x`, 'Κώστας', '', null]) {
    const attr = `f(${jsq(p)})`;
    assert.ok(!/["'<>]/.test(attr.replace(/f\(|\)$/g, '').replace(/&[a-z#0-9]+;/g, '')), 'nothing raw that could close the attribute');
    let got; new Function('f', unhtml(attr))((v) => { got = v; });
    assert.strictEqual(got, p == null ? '' : String(p));
  }
});

// ---- No code in the page: buttons carry data, one listener calls ------------

test('no inline event handler is left in the page or in the markup the code builds', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'routiq.html'), 'utf8');
  const bad = [];
  for (const [f, s] of files.concat([['routiq.html', html]])) s.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;
    for (const m of line.matchAll(/\son[a-z]+=["'`$]/g)) bad.push(`${f}:${i + 1} ${line.trim().slice(0, 90)}`);
    if (/setAttribute\(\s*['"]on[a-z]+['"]/.test(line)) bad.push(`${f}:${i + 1} setAttribute on…`);
  });
  assert.deepStrictEqual(bad, []);
});

test('every data-click / data-change … names a method that exists, on an object the listener allows', () => {
  const app = loadApp();
  const html = fs.readFileSync(path.join(__dirname, '..', 'routiq.html'), 'utf8');
  const all = (files.map(x => x[1]).join('\n') + html).split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  const names = new Set();
  for (const m of all.matchAll(/data-(click|change|input|keydown|focus|blur|pointerdown|pointerup|pointerleave|contextmenu|toggle|drop|dragover|dragleave|dragstart|error)="([A-Za-z_.|]+)"/g)) m[2].split('|').forEach(n => names.add(n));
  for (const m of all.matchAll(/setAttribute\('data-click', '([A-Za-z_.]+)'\)/g)) names.add(m[1]);
  const vm = require('vm');
  const missing = [...names].filter(n => !vm.runInContext(`UIEvents._resolve(${JSON.stringify(n)})`, app.ctx));
  assert.deepStrictEqual(missing, []);
  assert.ok(names.size > 150, 'found ' + names.size);
});

test('the listener calls only listed objects, and arguments are data, never run', () => {
  const app = loadApp(); const vm = require('vm');
  const R = (n) => vm.runInContext(`!!UIEvents._resolve(${JSON.stringify(n)})`, app.ctx);
  for (const n of ['window.alert', 'eval', 'Function.constructor', 'App.constructor', 'App.__proto__', 'App.toString', 'App.nav.call', 'document.write', 'Storage.saveStudents', 'App.nav']) assert.equal(R(n), n === 'App.nav', n);
  // A fake element and event: what a tap passes, and that a stop stops.
  let got = null;
  app.App.zzProbe = function (...a) { got = { a, self: this === app.App }; };
  vm.runInContext('UI_OBJECTS', app.ctx);
  const el = (attrs) => ({ attrs, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }, hasAttribute(k) { return k in this.attrs; }, value: 'typed', checked: true, dataset: { id: 'x1' } });
  const ev = { target: null, key: 'Enter', shiftKey: false, preventDefault() {}, stopPropagation() {} };
  const run = (e, type) => vm.runInContext('UIEvents', app.ctx).run(e, type, ev);
  const evil = '["\');window.pwned=1;(\'", {"$":"value"}, {"$":"data","k":"id"}, 3]';
  const b = el({ 'data-click': 'App.zzProbe', 'data-args': evil, 'data-stop': '' });
  assert.equal(run(b, 'click'), true, 'data-stop stops');
  assert.deepStrictEqual(got.a, ["');window.pwned=1;('", 'typed', 'x1', 3]); assert.equal(got.self, true);
  assert.equal(vm.runInContext('typeof pwned', app.ctx), 'undefined');
  got = null; run(el({ 'data-click': 'App.zzProbe', 'data-args': 'not json' }), 'click'); assert.deepStrictEqual(got.a, []);
  got = null; run(el({ 'data-keydown': 'App.zzProbe', 'data-keys': 'Escape' }), 'keydown'); assert.equal(got, null, 'other keys do nothing');
  got = null; run(el({ 'data-keydown': 'App.zzProbe', 'data-keys': 'Enter!shift' }), 'keydown'); assert.ok(got);
  got = null; run(el({ 'data-click': 'App.zzProbe', 'data-self': '' }), 'click'); assert.equal(got, null, 'data-self: only a tap on the element itself');
});

test('the page CSP runs no inline script and no eval, and talks to one API only', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'routiq.html'), 'utf8');
  const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1];
  assert.ok(csp, 'a CSP meta tag');
  const script = csp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src'));
  assert.ok(script && !/unsafe-inline|unsafe-eval|\*/.test(script), script);
  assert.ok(!/\*\.workers\.dev/.test(csp), 'not every workers.dev site');
  assert.ok(/object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp));
  // No inline <script> blocks: under this CSP they would not run.
  assert.deepStrictEqual(html.match(/<script(?![^>]*\bsrc=)[^>]*>/g) || [], []);
});
