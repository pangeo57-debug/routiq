'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');

test('"hours start and end at home" narrows each client by the drive from and to home; off changes nothing', () => {
  const app = loadApp();
  const cfg = settings();
  const st = student('a', { address: 'A' });
  app.setState({ settings: cfg, students: [st], schedule: {}, jobs: [],
    coords: { home: { lat: 38.24, lon: 21.73 }, a: { lat: 38.30, lon: 21.80 } } });
  const S = app.Scheduler;
  assert.strictEqual(S.homeHoursSplit([st], cfg)[0], st, 'off: the same object');
  const on = { ...cfg, hoursFromHome: true };
  const d = on.workDays[0], dh = on.dayHours[d];
  const out = S.homeHoursSplit([st], on)[0];
  const legIn = S.legMin(on.travelMargin ?? 2, 'home', on.homeAddress || '', 'a', 'A', d, S.toMin(dh.start));
  assert.ok(legIn > 0);
  const w = out.availability[d].windows;
  assert.ok(w[0][0] >= S.toMin(dh.start) + legIn, 'no visit before start + the drive there');
  assert.ok(w[w.length - 1][1] < S.toMin(dh.end), 'time left to drive home');
  assert.notStrictEqual(out, st); assert.ok(st.availability[d].windows === undefined || st.availability[d].windows[0][0] < w[0][0], 'the original is untouched');
});
