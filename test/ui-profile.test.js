const test = require('node:test');
const assert = require('node:assert');
const { loadApp, appSource } = require('./harness.js');

test('default hours: Monday to Friday, 15:00–22:00', () => {
  const app = loadApp();
  const d = app.ctx.defaultSettings();
  assert.deepEqual(d.workDays, [1, 2, 3, 4, 5]);
  for (const k of [1, 2, 3, 4, 5]) assert.deepEqual({ ...d.dayHours[k] }, { start: '15:00', end: '22:00' });
});

test('initials take letters only: "Άννα (παράδειγμα)" → ΆΠ', () => {
  const app = loadApp();
  assert.equal(app.App._initials('Άννα (παράδειγμα)'), 'ΆΠ');
  assert.equal(app.App._initials('  '), '?');
});

test('the profile button is on Home only and opens the account card', () => {
  const src = appSource();
  assert.equal((src.match(/\$\{this\._profileBtn\(\)\}/g) || []).length, 1);
  assert.match(src, /\$\{this\._profileBtn\(\)\}<div class="home-datepill">/);
  assert.match(src, /onclick="App\.openProfile\(\)"/);
});
