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

test('the week has a savings strip: only measured gains, still for reduced motion', () => {
  assert.match(src, /_savingsStripHtml\(rec\)\{/);
  assert.match(src, /this\._savingsStripHtml\(state\.savings\.week\) : ''/);
  assert.ok(!/_savingsCardHtml\(state\.savings\.week, 'week'\)/.test(src), 'the table is gone from the week');
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'css', 'app.css'), 'utf8');
  assert.match(css, /prefers-reduced-motion: reduce\)\{ \.strip-track\{animation:none\}/);
});
