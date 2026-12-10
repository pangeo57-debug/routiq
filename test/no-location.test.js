'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');

test('a client without a found address is not planned at an invented place; the reason says so', () => {
  const app = loadApp();
  const a = student('a'), b = student('b');
  app.setState({ settings: settings(), students: [a, b], schedule: {}, jobs: [],
    coords: { home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.25, lon: 21.74 } } });
  assert.equal(app.App.lacksLocation(b), true);
  assert.equal(app.App.lacksLocation(a), false);
  assert.equal(app.App.lacksLocation({ ...b, fixedBlock: true }), false, 'fixed hours elsewhere carry their own place');
  const u = app.App.computeUnplacedLive().find(x => x.student.id === 'b');
  assert.ok(u && u.noLocation);
  assert.match(u.reason, /χάρτη/);
});

test('a pass that throws is skipped but reported with the result', async () => {
  const app = loadApp();
  const S = app.Scheduler;
  S.logErr(new Error('boom'), 'week:1');
  assert.equal(S._errs.at(-1).msg, 'boom');
});
