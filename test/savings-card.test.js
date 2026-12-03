'use strict';
// The before/after card always shows km, driving, waiting, fuel, money and CO2,
// also when the app fits more lessons than the "before".
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, settings } = require('./harness');

test('the full table also when the lesson counts differ, with a row for them', () => {
  const app = loadApp();
  app.setState({ settings: { ...settings(), fuelConsumption: 7 } });
  const html = app.App._savingsCardHtml({ kind: 'plain', before: { km: 513.9, drive: 1075, idle: 238, stops: 34 }, after: { km: 504, drive: 1077, idle: 18, stops: 35 } }, 'day');
  for (const k of ['ba_row_stops', 'ba_row_km', 'ba_row_drive', 'ba_row_idle', 'ba_row_fuel', 'ba_row_cost']) assert.ok(html.includes(app.t(k)), k);
  assert.ok(html.includes('CO₂'));
  assert.ok(html.includes('+1'), 'one more lesson');
  assert.ok(html.includes('−9.9 km'), 'the km difference of the two weeks');
});

test('same counts: no lessons row; an empty before keeps the two plain lines', () => {
  const app = loadApp();
  app.setState({ settings: settings() });
  const same = app.App._savingsCardHtml({ kind: 'own', before: { km: 100, drive: 200, idle: 30, stops: 10 }, after: { km: 90, drive: 180, idle: 10, stops: 10 } }, 'day');
  assert.ok(!same.includes(app.t('ba_row_stops')) && same.includes('ba-table'));
  const empty = app.App._savingsCardHtml({ kind: 'plain', before: { km: 0, drive: 0, idle: 0, stops: 0 }, after: { km: 90, drive: 180, idle: 10, stops: 10 } }, 'day');
  assert.ok(!empty.includes('ba-table'));
});

test('the plain placement used as "before" holds every lesson when the plan does', async () => {
  const fs = require('fs'), path = require('path');
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'demo-sets', 'volos-40.json'), 'utf8'));
  const app = loadApp();
  app.setState({ students: d.students, settings: d.settings, coords: d.coords, schedule: {} });
  const S = app.Scheduler;
  const r = await S.runMultiAttempt(d.students, d.settings, d.coords, 1, false, { backtrackMs: 800, repairMs: 400 });
  if (!S._missingLessons(r.schedule, d.students).length)
    assert.equal(S._missingLessons(r._baseline, d.students).length, 0, 'before and after compare the same lessons');
});

test('the "before" is the average of the plain placements of all parallel copies', () => {
  const src = require('./harness').appSource();
  const par = src.slice(src.indexOf('async _optimizeParallel('), src.indexOf('  _workerRun('));
  assert.match(par, /good\.map\(o => o\.result && o\.result\._baseline\)/, 'one plain placement per copy');
  assert.match(par, /_baselines: first\._plains/, 'handed on in the result');
  const run = src.slice(src.indexOf('async runAndNotify('));
  assert.match(run, /r\._baselines\.length > 1/);
  assert.match(run, /b\.km = avg\('km'\); b\.drive = avg\('drive'\); b\.idle = avg\('idle'\)/, 'averaged, not picked');
});
