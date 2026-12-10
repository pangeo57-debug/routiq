'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, settings } = require('./harness');

test('"I understood" card: what was said in bold, what was not said marked', () => {
  const app = loadApp();
  app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
  const d = { name: 'Μαρία', address: 'Ερμού 45', minutes: null, perWeek: 2, cannot: [], price: 25, window: { start: '13:00', end: '20:00' }, viaAi: true };
  const st = app.App.clientFromDraft(d, null);
  assert.equal(st.price, 25);
  assert.deepStrictEqual({ ...st.availWindow }, { start: '13:00', end: '20:00' });
  const h = app.App._heardCardHtml(d, st);
  assert.match(h, /Μαρία/); assert.match(h, /13:00–20:00/); assert.match(h, /25 €/);
  assert.equal((h.match(/heard-row assumed/g) || []).length, 2, 'length and "cannot" were not said');
});

test('the worker keeps price in cents and a valid window only', async () => {
  const { clean } = await import('../worker/src/ai.js');
  const r = clean({ intent: 'new_client', name: 'Μ', price_cents: 2250, window_start: '17:00', window_end: '20:00', cannot: [] });
  assert.equal(r.price_cents, 2250); assert.equal(r.window_start, '17:00');
  const bad = clean({ intent: 'new_client', name: 'Μ', price_cents: 12.5, window_start: '20:00', window_end: '17:00', cannot: [] });
  assert.equal(bad.price_cents, 0); assert.equal(bad.window_start, '');
});
