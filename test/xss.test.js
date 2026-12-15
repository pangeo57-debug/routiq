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
