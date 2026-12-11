const test = require('node:test');
const assert = require('node:assert');
const { loadApp } = require('./harness.js');

// Runs at once: one per spare core, at most 3 on a phone and 6 on a computer.
test('parallel runs: up to 6 on a computer, 3 on a phone', () => {
  const app = loadApp();
  const runs = (cores, ua) => {
    app.ctx.navigator.hardwareConcurrency = cores; app.ctx.navigator.userAgent = ua;
    return app.App._parallelRuns();
  };
  assert.strictEqual(runs(8, 'Mozilla/5.0 (X11; Linux x86_64)'), 6);
  assert.strictEqual(runs(16, 'Mozilla/5.0 (Windows NT 10.0)'), 6);
  assert.strictEqual(runs(4, 'Mozilla/5.0 (X11; Linux x86_64)'), 3);
  assert.strictEqual(runs(8, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)'), 3);
  assert.strictEqual(runs(8, 'Mozilla/5.0 (Linux; Android 14) Mobile'), 3);
  assert.strictEqual(runs(1, 'x'), 1);
});
