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
  assert.match(h, /Μαρία/); assert.match(h, /13:00–20:00/); assert.doesNotMatch(h, /25 €/, 'price is not on the card');
  assert.equal((h.match(/heard-row assumed/g) || []).length, 5, 'phone, what, length, "can" and "cannot" were not said');
});

test('the worker keeps price in cents and a valid window only', async () => {
  const { clean } = await import('../worker/src/ai.js');
  const r = clean({ intent: 'new_client', name: 'Μ', price_cents: 2250, window_start: '17:00', window_end: '20:00', cannot: [] });
  assert.equal(r.price_cents, 2250); assert.equal(r.window_start, '17:00');
  const bad = clean({ intent: 'new_client', name: 'Μ', price_cents: 12.5, window_start: '20:00', window_end: '17:00', cannot: [] });
  assert.equal(bad.price_cents, 0); assert.equal(bad.window_start, '');
});

test('Workers AI: chosen when there is no Claude key, its answer is cleaned like the others', async () => {
  const AI = await import('../worker/src/ai.js');
  assert.equal(AI.provider({ AI: {} }), 'workers-ai');
  assert.equal(AI.provider({ AI: {}, ANTHROPIC_API_KEY: 'x' }), 'claude');
  assert.equal(AI.provider({}), null);
  const fake = { run: async (model, p) => { assert.equal(p.response_format.type, 'json_schema'); return { response: { intent: 'new_client', name: 'Μαρία', address: 'Ερμού 45', phone: '', minutes_per_lesson: 60, lessons_per_week: 2, flexible_total_minutes: 0, subject: '', cannot: [], price_cents: 2500, window_start: '13:00', window_end: '20:00' } }; } };
  const r = await AI.understandWorkersAi(fake, {}, { text: 'Μαρία Ερμού 45 δύο φορές 25 ευρώ μόνο απογεύματα' });
  assert.equal(r.status, 200); assert.equal(r.body.price_cents, 2500); assert.equal(r.body.window_start, '13:00');
  const bad = await AI.understandWorkersAi({ run: async () => { throw new Error('x'); } }, {}, { text: 'α' });
  assert.equal(bad.status, 502);
});

test('the days actually said win over a model that is one day off', async () => {
  const app = loadApp();
  app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
  const A = app.AiAssist;
  assert.deepStrictEqual([...A._daysSaid('Πέμπτη δεν μπορεί καθόλου')], [4]);
  assert.deepStrictEqual([...A._daysSaid('όχι Δευτέρα και Παρασκευή')], [1, 5]);
  app.ctx.aiBase = () => 'x';
  app.ctx.fetch = async () => ({ ok: true, json: async () => ({ intent: 'new_client', name: 'Ρένα', address: '', phone: '', minutes_per_lesson: 60, lessons_per_week: 0, flexible_total_minutes: 0, subject: '', cannot: [{ days: [5], start: '', end: '' }] }) });
  const d = await A.draft('Ρένα, Πέμπτη δεν μπορεί καθόλου');
  assert.ok(d, 'a draft came back'); assert.deepStrictEqual([...d.cannot[0].days], [4]);
});

test('days the client CAN do: the worker keeps them, the other working days become whole-day "cannot"', async () => {
  const { clean, SCHEMA } = await import('../worker/src/ai.js');
  assert.ok(SCHEMA.required.includes('can_days'));
  assert.deepStrictEqual([...clean({ intent: 'new_client', name: 'Μ', can_days: [4, 1, 1, 9], cannot: [] }).can_days], [1, 4]);
  const app = loadApp();
  app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
  const d = { name: 'Νίκος', address: 'Ερμού 45', phone: '6912345678', subject: null, minutes: 90, perWeek: 2, cannot: [], canDays: [1, 4], viaAi: true };
  const st = app.App.clientFromDraft(d, null);
  for (const day of [1, 4]) assert.ok(st.availability[day] && st.availability[day].on, 'can on ' + day);
  for (const day of [2, 3, 5]) assert.ok(!(st.availability[day] && st.availability[day].on), 'cannot on ' + day);
  const h = app.App._heardCardHtml(d, st);
  assert.match(h, /6912345678/); assert.match(h, /Δευτέρα, Πέμπτη/);
});

test('the days said also win for "can" days when the model is one day off', async () => {
  const app = loadApp();
  app.setState({ students: [], settings: settings({}), coords: {}, schedule: {} });
  app.ctx.aiBase = () => 'x';
  app.ctx.fetch = async () => ({ ok: true, json: async () => ({ intent: 'new_client', name: 'Νίκος', address: 'Α 1', phone: '', minutes_per_lesson: 90, lessons_per_week: 2, flexible_total_minutes: 0, subject: '', can_days: [1, 5], cannot: [] }) });
  const d = await app.AiAssist.draft('Νίκος, μπορεί Δευτέρα και Πέμπτη');
  assert.deepStrictEqual([...d.canDays], [1, 4]);
});
