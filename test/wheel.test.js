const { test } = require('node:test');
const assert = require('node:assert');
const { appSource } = require('./harness');
const src = appSource();
test('time fields open a wheel, and home has no big next card', () => {
  assert.match(src, /timeWheel\(input\)\{/);
  assert.match(src, /hasAttribute\('data-t24'\) && !el\.disabled\)\{ el\.blur\(\); this\.timeWheel\(el\)/);
  assert.ok(!/<div class="home-cards">/.test(src));
});

test('home shows the day as one column of tiles, with the route list folded below', () => {
  assert.match(src, /class="tiles"/);
  assert.match(src, /class="tile-time"/);
  assert.ok(!/\[0, 1, 2\]\.map/.test(src));
  assert.match(src, /<details class="fold home-route">/);
});

test('the week shows every gain at once in one card (the rolling strip showed one at a time)', () => {
  assert.match(src, /this\._weekSavingsHtml\(state\.savings\.week\) : ''/);
  const { loadApp } = require('./harness');
  const app = loadApp();
  app.setState({ settings: { ...app.state.settings, language: 'el' } });
  const rec = { kind: 'plain', before: { stops: 34, km: 166.8, drive: 360, idle: 39 }, after: { stops: 35, km: 126.2, drive: 267, idle: 4 } };
  const html = app.App._weekSavingsHtml(rec);
  for (const x of [/class="sv-card"/, /−40,6 km/, /\+1/, /−24%/, /kg/, /−€/, /sv-bar before/, /sv-bar after/]) assert.match(html, x);
  assert.equal((html.match(/class="sv-cell"/g) || []).length, 6, 'more, driving, waiting, fuel, cost, CO₂ together');
  assert.equal(app.App._weekSavingsHtml({ ...rec, after: { ...rec.after, stops: 33 } }), '', 'fewer appointments: no claim');
});

test('the plain placement is a range: the saving is given from–to, and an own week stays a single figure', () => {
  const { loadApp } = require('./harness');
  const app = loadApp();
  app.setState({ settings: { ...app.state.settings, language: 'el' } });
  const before = { stops: 35, km: 187, drive: 400, idle: 100, range: { km: [170, 201], drive: [380, 420], idle: [80, 120], n: 6 } };
  const rec = { kind: 'plain', before, after: { stops: 35, km: 121, drive: 300, idle: 40 } };
  const html = app.App._weekSavingsHtml(rec);
  assert.match(html, /−49–80 km/, 'from 170−121 to 201−121');
  assert.match(html, /170–201 km/);
  assert.match(html, /sv-note/);
  const own = app.App._weekSavingsHtml({ ...rec, kind: 'own' });
  assert.ok(!/sv-note/.test(own) && /−66,0 km/.test(own), 'a person\u2019s own week has no range');
  const a = app.App._planInputKey(app.state.students), b = app.App._planInputKey(app.state.students);
  assert.equal(a, b, 'same clients and settings, same key');
});

test('the strip also shows when more appointments fit (34 to 35), with km per appointment', () => {
  const { loadApp } = require('./harness');
  const app = loadApp();
  app.setState({ settings: { ...app.state.settings, language: 'el' } });
  const rec = { kind: 'own', before: { stops: 34, km: 166.8, drive: 360, idle: 39 }, after: { stops: 35, km: 126.2, drive: 267, idle: 4 } };
  const html = app.App._savingsStripHtml(rec);
  assert.match(html, /class="strip"/);
  assert.match(html, /\+1/);
  assert.match(html, /−1,3 km/);
  assert.match(html, /−40,6 km/, 'the km saved are shown, as in the table');
  assert.match(html, /kg/, 'and the CO₂');
  assert.match(html, /−€/, 'and the euros');
  assert.equal(app.App._savingsStripHtml({ ...rec, after: { ...rec.after, stops: 33 } }), '', 'fewer appointments: no claim');
});

test('the wheel is small and inside the card, not a layer that can open behind the form', () => {
  const src = appSource();
  assert.match(src, /ov\.className = 'tw-inline'/);
  assert.match(src, /anchor\.insertAdjacentElement\('afterend', ov\)/);
  assert.ok(!/\.tw-overlay\{/.test(src), 'no fixed full-screen wheel layer left');
});

test('the strip has a start and an end: one copy, no wrapping', () => {
  const src = appSource();
  assert.ok(!/aria-hidden="true">\$\{items\}/.test(src), 'no duplicated copy');
  assert.ok(!/el\.addEventListener\('scroll', wrap/.test(src));
  assert.match(src, /dir = -1; rest = now \+ 2500/);
});
