const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, appSource } = require('./harness');

test('the month line is this week times 4.2', () => {
  const app = loadApp();
  assert.equal(app.App.WEEKS_PER_MONTH, 4.2);
  assert.match(appSource(), /km: Math\.round\(s\.km \* this\.WEEKS_PER_MONTH\)/);
});
