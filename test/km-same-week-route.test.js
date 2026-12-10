'use strict';
const test = require('node:test'), assert = require('node:assert');
const { loadApp, student, settings } = require('./harness');
test('Route screen shows the same km as the week row (one calculation)', () => {
  const { App, Scheduler, state } = loadApp();
  Object.assign(state.settings, settings());
  const a = student({ id:'a', name:'A', address:'Ermou 45, Patra' });
  const b = student({ id:'b', name:'B', address:'Korinthou 300, Patra' });
  state.students = [a, b];
  const slots = [
    { studentId:'a', studentName:'A', address:a.address, start:'09:00', end:'10:00', duration:60 },
    { studentId:'b', studentName:'B', address:b.address, start:'15:00', end:'16:00', duration:60 },
  ];
  state.schedule = { 4: slots }; state.routeDay = 4;
  const week = Scheduler.dayKm(slots, 4, state.settings).toFixed(1);
  const html = App.buildRouteContent(slots, null);
  assert.ok(html.includes(week + '<span'), 'route shows ' + week);
});
