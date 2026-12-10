'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');

function app(plan, n) {
  const a = loadApp();
  a.setState({ settings: settings({ plan }), students: Array.from({ length: n || 0 }, (_, i) => student('s' + i)), coords: {}, jobs: [], schedule: {} });
  a.Plans.show = (f) => { a._shown = f; };
  return a;
}
test('Beta (the default while there are no payments) opens everything', () => {
  const a = app(undefined, 50);
  assert.equal(a.Plans.current(), 'beta');
  for (const f of ['week', 'payments', 'pdf', 'groups', 'voice', 'testSets', 'client']) assert.ok(a.Plans.need(f), f);
});
test('Free: 10 clients, no week; Basic: 30 + week, payments, PDF; Pro: the rest', () => {
  const f = app('free', 10);
  assert.equal(f.Plans.need('client'), false); assert.equal(f._shown, 'client');
  assert.equal(f.Plans.need('week'), false);
  const b = app('basic', 10);
  assert.ok(b.Plans.need('client')); assert.ok(b.Plans.need('week')); assert.ok(b.Plans.need('payments'));
  assert.equal(b.Plans.need('groups'), false); assert.equal(b.Plans.planFor('voice'), 'pro');
  assert.equal(app('basic', 30).Plans.need('client'), false);
  const p = app('pro', 500);
  for (const x of ['client', 'groups', 'voice', 'testSets']) assert.ok(p.Plans.need(x), x);
});
test('a locked plan stops the week run before anything starts', async () => {
  const a = app('free', 2);
  await a.App.runAndNotify();
  assert.equal(a._shown, 'week');
  assert.ok(!a.state._schedulingInProgress);
});
