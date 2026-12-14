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

test('the week has a savings strip: all the figures, swipeable, only measured gains', () => {
  assert.match(src, /_savingsStripHtml\(rec\)\{/);
  assert.match(src, /this\._savingsStripHtml\(state\.savings\.week\) : ''/);
  assert.ok(!/_savingsCardHtml\(state\.savings\.week, 'week'\)/.test(src), 'the table is gone from the week');
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'css', 'app.css'), 'utf8');
  assert.match(css, /\.strip\{[^}]*overflow-x:auto/);
  assert.match(src, /_stripRoll\(\)\{/);
  assert.match(src, /strip_wait/); assert.match(src, /strip_co2/); assert.match(src, /strip_year/);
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

test('the strip has three copies and wraps by one copy, so a fast swipe never runs out of content', () => {
  const src = appSource();
  assert.ok((src.match(/<div aria-hidden="true">\$\{items\}<\/div>/g) || []).length === 2);
  assert.match(src, /el\.addEventListener\('scroll', wrap/);
  assert.match(src, /el\.scrollLeft < w\) el\.scrollLeft \+= w/);
});
