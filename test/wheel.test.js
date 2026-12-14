const { test } = require('node:test');
const assert = require('node:assert');
const { appSource } = require('./harness');
const src = appSource();
test('time fields open a wheel, and home has no big next card', () => {
  assert.match(src, /timeWheel\(input\)\{/);
  assert.match(src, /hasAttribute\('data-t24'\) && !el\.disabled\)\{ el\.blur\(\); this\.timeWheel\(el\)/);
  assert.ok(!/<div class="home-cards">/.test(src));
});

test('home shows three days side by side as tiles, with the route list folded below', () => {
  assert.match(src, /class="tiles"/);
  assert.match(src, /<details class="fold home-route">/);
});
