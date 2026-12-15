'use strict';
/**
 * The app's account code against the real Worker and real SQL: every fetch the
 * app makes goes through the Worker's own handler, with node's SQLite behind
 * it running the real migration. Two "phones" share one server.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path'), fs = require('fs'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadApp } = require('./harness');

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'migrations', '0003_accounts.sql'), 'utf8'));
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }) });
  return { _db: db, prepare: (sql) => stmt(sql), batch: async (l) => { for (const s of l) await s.run(); } };
}
const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
async function server() {
  const W = await import(path.join(__dirname, '..', 'worker', 'src', 'index.js'));
  const env = { ALLOWED_ORIGINS: 'https://pangeo57-debug.github.io', RATE: kv(), CACHE: kv(), DB: d1(), DATA_KEY: crypto.randomBytes(32).toString('base64') };
  const calls = [];
  const fetch = async (url, opts = {}) => {
    calls.push({ url, body: opts.body });
    const req = new Request(url, { ...opts, headers: { ...(opts.headers || {}), Origin: 'https://pangeo57-debug.github.io', 'CF-Connecting-IP': '1.2.3.' + calls.length } });
    return W.handle(req, env);
  };
  return { env, fetch, calls };
}
function phone(srv) {
  const app = loadApp({ fetch: srv.fetch });
  app.ctx.location = { hostname: 'pangeo57-debug.github.io' };
  app.App.confirm = (title, text, ok) => { app._asked = title; app._ok = ok; };
  app.App.openProfile = () => {}; app.Toast.show = () => {};
  return app;
}
const client = (name) => ({ id: 's' + name, name, address: 'Αράτου 55', lessonDuration: 60, lessonsPerWeek: 1, hoursPerWeek: 1, availability: {}, availabilityMode: 'exceptions', availabilityExceptions: [] });

test('sign up on one phone, log in on another: the same clients arrive; the password never travels as typed', async () => {
  const srv = await server();
  const a = phone(srv);
  a.state.students = [client('Κώστας'), client('Μαρία')];
  const r = await a.Account.signup('me@example.com', 'σωστός-κωδικός');
  assert.equal(r.ok, true);
  assert.equal(a.Account.get().version, 1, 'what was on the phone went up');
  assert.ok(srv.calls.every(c => !String(c.body).includes('σωστός-κωδικός')), 'only a hash of the password is sent');
  assert.ok(!JSON.stringify(srv.env.DB._db.prepare('SELECT * FROM users').all()).includes('Κώστας'), 'stored encrypted');
  const b = phone(srv);
  assert.equal((await b.Account.login('ME@example.com', 'σωστός-κωδικός')).ok, true);
  assert.deepStrictEqual(b.state.students.map(s => s.name), ['Κώστας', 'Μαρία']);
  assert.equal((await phone(srv).Account.login('me@example.com', 'λάθος')).status, 401);
});

test('a change saves itself; the other phone picks it up when it comes back; keys stay on the device', async () => {
  const srv = await server();
  const a = phone(srv), b = phone(srv);
  a.state.settings.hereApiKey = 'device-only-key';
  await a.Account.signup('x@example.com', 'abcdefgh1');
  await b.Account.login('x@example.com', 'abcdefgh1');
  a.Account.start(); b.Account.start();
  a.state.students.push(client('Νίκος')); a.Storage.saveStudents(a.state.students);
  assert.equal(a.Account._dirty, true);
  await a.Account.save();
  assert.ok(!srv.calls.some(c => String(c.body).includes('device-only-key')), 'the map key is not uploaded');
  await b.Account.checkRemote();
  assert.deepStrictEqual(b.state.students.map(s => s.name), ['Νίκος']);
});

test('both phones changed: the second save is not lost or forced; the person chooses', async () => {
  const srv = await server();
  const a = phone(srv), b = phone(srv);
  await a.Account.signup('y@example.com', 'abcdefgh1');
  await b.Account.login('y@example.com', 'abcdefgh1');
  a.state.students = [client('Α')]; await a.Account.save();
  b.state.students = [client('Β')];
  assert.equal(await b.Account.save(), false);
  assert.equal(b._asked, b.ctx.t('acct_conflict_title'));
  await b._ok();                                   // "the account's"
  assert.deepStrictEqual(b.state.students.map(s => s.name), ['Α']);
});

test('logging in where there is data on both sides asks which to keep', async () => {
  const srv = await server();
  const a = phone(srv);
  a.state.students = [client('Παλιός')];
  await a.Account.signup('z@example.com', 'abcdefgh1');
  const b = phone(srv); b.state.students = [client('Νέος')];
  const p = b.Account.login('z@example.com', 'abcdefgh1');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(b._asked, b.ctx.t('acct_both_title'));
  b.state.confirmCancel();                         // "this device's"
  await p;
  const c = phone(srv); await c.Account.login('z@example.com', 'abcdefgh1');
  assert.deepStrictEqual(c.state.students.map(s => s.name), ['Νέος']);
});

test('test sets are never uploaded', async () => {
  const srv = await server();
  const a = phone(srv);
  await a.Account.signup('d@example.com', 'abcdefgh1');
  a.state.settings.demoSet = 'athens-35h'; a.state.students = [client('Demo')];
  a.Account.touch();
  assert.equal(await a.Account.save(), false);
  assert.equal(a.Account.statusText(), a.ctx.t('acct_st_demo'));
});

test('the profile sheet has the account block, in all four languages', () => {
  const app = loadApp(); app.ctx.location = { hostname: 'pangeo57-debug.github.io' };
  assert.equal(app.Account.html(), '', 'hidden until the server says accounts are on');
  app.Account._enabled = true;
  assert.match(app.Account.html(), /id="acct-email"/);
  for (const k of ['acct_title', 'acct_hint', 'acct_both_text', 'acct_conflict_text', 'acct_st_saved', 'acct_admin_code'])
    for (const l of ['el', 'en', 'fr', 'de']) { app.state.settings.language = l; assert.notEqual(app.ctx.t(k), k, k + ' ' + l); }
  assert.match(require('./harness').appSource(), /\$\{Account\.html\(\)\}/);
});
