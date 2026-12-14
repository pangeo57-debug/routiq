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
