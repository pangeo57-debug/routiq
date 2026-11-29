'use strict';
// Test sets: each file in demo-sets/ is a valid backup with a full rough week
// in it, nobody real in it, and loading one puts the person's data aside.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { loadApp, student, settings } = require('./harness');

const dir = path.join(__dirname, '..', 'demo-sets');

test('every set listed exists, passes the backup check, and has no keys or phones', () => {
  const app = loadApp();
  for (const s of app.App.DEMO_SETS) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, s.id + '.json'), 'utf8'));
    assert.deepEqual([...app.App.validateBackup(data)], [], s.id);
    const lessons = Object.values(data.schedule).reduce((a, d) => a + d.length, 0);
    const wanted = data.students.reduce((a, st) => a + st.lessonsPerWeek, 0);
    assert.equal(lessons, wanted, `${s.id}: the rough week holds everyone`);
    const txt = JSON.stringify(data);
    assert.ok(!/hereApiKey":"[^"]|apiKey":"[^"]|syncCode":"[^"]/.test(txt), `${s.id}: no keys`);
    assert.ok(data.students.every(st => !st.phone), `${s.id}: no phone numbers`);
    for (const k of [s.label]) assert.ok(app.t(k) !== k, `${k} translated`);
  }
});

test('loading a set keeps the person\'s data aside, and it comes back', async () => {
  const app = loadApp();
  const mine = student('me1', { name: 'Δικός μου' });
  app.setState({ students: [mine], settings: { ...settings(), language: 'el' }, schedule: { 1: [] }, coords: { home: { lat: 38, lon: 21 } } });
  app.ctx.fetch = async (u) => ({ ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(dir, path.basename(u)), 'utf8')) });
  let pending = null; app.App.confirm = (a, b, cb) => { pending = cb(); };
  for (const f of ['nav', 'renderSettings', 'renderHome', 'updateNavLabels']) app.App[f] = () => {};
  app.Toast.show = () => {};
  app.App.loadDemoSet('volos-40'); await pending;
  assert.equal(app.state.students.length, 20);
  assert.equal(app.state.settings.demoSet, 'volos-40');
  assert.equal(app.state.settings.language, 'el', 'the person\'s language stays');
  assert.ok(!/^Student /.test(app.state.students[0].name), 'names in the app\'s language');
  // a second set does not overwrite what was put aside
  app.App.loadDemoSet('athens-35h'); await pending;
  assert.equal(app.state.students.length, 16);
  app.App.restoreFromDemoSet();
  assert.deepEqual(app.state.students.map(s => s.name), ['Δικός μου']);
  assert.ok(!app.state.settings.demoSet);
  assert.equal(app.App.demoSetStash(), null);
});
