'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');

test('final order check starts the day later when that removes a wait in the middle', () => {
  const app = loadApp();
  const cfg = settings({ workDays: [1] });
  const a = student('a', { days: [1], window: { start: '15:00', end: '16:30' } });
  const b = student('b', { days: [1], lessonDuration: 90 });
  const c = student('c', { days: [1], window: { start: '18:00', end: '22:00' } });
  const p = { lat: 38.246, lon: 21.735 };
  app.setState({ settings: cfg, students: [a, b, c], schedule: {}, jobs: [], coords: { home: p, a: p, b: p, c: p } });
  const S = app.Scheduler;
  const sl = (st, s, e) => ({ studentId: st.id, studentName: st.name, address: st.address, start: s, end: e, duration: S.toMin(e) - S.toMin(s) });
  const sch = { 1: [sl(a, '15:00', '16:00'), sl(b, '16:02', '17:32'), sl(c, '18:00', '19:00')] };
  const idle0 = S.dayIdle(sch[1], 1, cfg);
  assert.ok(idle0 >= 20, 'the hand-made day has a wait: ' + idle0);
  assert.strictEqual(S.orderCheck(sch, [a, b, c], cfg), 1);
  assert.ok(S.dayIdle(sch[1], 1, cfg) < idle0 - 15, 'wait cut: ' + S.dayIdle(sch[1], 1, cfg));
  assert.strictEqual(S.verifySchedule(sch, [a, b, c], cfg).length, 0);
  assert.strictEqual(sch[1][2].start, '18:00');
});
