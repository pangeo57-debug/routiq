'use strict';
/**
 * Accounts against real SQL: node's own SQLite runs the real migration, behind
 * the few D1 calls the module uses. Every endpoint is called through the
 * Worker's own handler, the way the app calls it.
 */
const { test, before } = require('node:test');
const assert = require('node:assert');
const path = require('path'), fs = require('fs'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

let W, A;
before(async () => {
  W = await import(path.join(__dirname, '..', 'src', 'index.js'));
  A = await import(path.join(__dirname, '..', 'src', 'account.js'));
});

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0003_accounts.sql'), 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { _db: db, prepare: (sql) => stmt(sql), batch: async (list) => { db.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
const ORIGIN = 'https://pangeo57-debug.github.io';
const env = () => ({ ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), DB: d1(), DATA_KEY: crypto.randomBytes(32).toString('base64'), ADMIN_EMAILS: 'owner@example.com' });
const pw = (s) => crypto.createHash('sha256').update('pw:' + s).digest('hex');
let ip = 0;
async function call(e, action, body, token) {
  const h = { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.' + (++ip % 250) };
  if (token) h.Authorization = 'Bearer ' + token;
  const res = await W.handle(new Request('https://api.example/account/' + action, { method: 'POST', headers: h, body: JSON.stringify(body || {}) }), e);
  return { status: res.status, body: await res.json() };
}

test('sign up, save, log in from another device, load the same data', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: ' Maria@Example.com ', pw: pw('a') });
  assert.equal(s.status, 200); assert.equal(s.body.email, 'maria@example.com');
  const data = JSON.stringify({ students: [{ id: 's1', name: 'Κώστας', address: 'Αράτου 55' }] });
  const sv = await call(e, 'save', { data, baseVersion: 0 }, s.body.token);
  assert.equal(sv.status, 200); assert.equal(sv.body.version, 1);
  const l = await call(e, 'login', { email: 'maria@example.com', pw: pw('a') });
  assert.equal(l.status, 200); assert.equal(l.body.version, 1);
  const ld = await call(e, 'load', {}, l.body.token);
  assert.equal(ld.body.data, data);
});

test('stored data is ciphertext: no name or address in the database, and another key cannot open it', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'a@example.com', pw: pw('a') });
  await call(e, 'save', { data: JSON.stringify({ name: 'Κώστας Βαλουξής', address: 'Αράτου 55' }), baseVersion: 0 }, s.body.token);
  const row = e.DB._db.prepare('SELECT * FROM users').get();
  const all = JSON.stringify(row);
  assert.ok(!/Κώστας|Αράτου|Valou/.test(all), 'nothing readable stored');
  assert.ok(!all.includes(pw('a')), 'the password hash from the device is not stored as is');
  await assert.rejects(A.openData({ DATA_KEY: crypto.randomBytes(32).toString('base64') }, row.id, row.data, row.data_iv));
  await assert.rejects(A.openData(e, 'u-someone-else', row.data, row.data_iv), 'bound to its owner');
});

test('wrong password and unknown email get the same answer; tries per email are limited', async () => {
  const e = env();
  await call(e, 'signup', { email: 'b@example.com', pw: pw('right') });
  const a = await call(e, 'login', { email: 'b@example.com', pw: pw('wrong') });
  const b = await call(e, 'login', { email: 'nobody@example.com', pw: pw('wrong') });
  assert.equal(a.status, 401); assert.deepStrictEqual(a.body, b.body);
  let last; for (let i = 0; i < 9; i++) last = await call(e, 'login', { email: 'b@example.com', pw: pw('wrong') });
  assert.equal(last.status, 429);
  assert.equal((await call(e, 'signup', { email: 'b@example.com', pw: pw('x') })).status, 409);
});

test('A cannot read or change B: the data follows the token, never an id in the request', async () => {
  const e = env();
  const a = (await call(e, 'signup', { email: 'a@example.com', pw: pw('a') })).body.token;
  const b = (await call(e, 'signup', { email: 'b@example.com', pw: pw('b') })).body.token;
  await call(e, 'save', { data: '{"who":"B"}', baseVersion: 0 }, b);
  const bId = e.DB._db.prepare("SELECT id FROM users WHERE email='b@example.com'").get().id;
  const r = await call(e, 'load', { id: bId, email: 'b@example.com' }, a);
  assert.equal(r.body.data, null, 'A sees only A');
  assert.equal((await call(e, 'load', {}, 'f'.repeat(64))).status, 401);
  assert.equal((await call(e, 'load', {})).status, 401);
  assert.equal((await call(e, 'admin-users', {}, a)).status, 404, 'not an admin: the route does not exist');
});

test('two devices: a save on an old version is refused, and says so', async () => {
  const e = env();
  const t = (await call(e, 'signup', { email: 'c@example.com', pw: pw('c') })).body.token;
  assert.equal((await call(e, 'save', { data: '{"n":1}', baseVersion: 0 }, t)).status, 200);
  const old = await call(e, 'save', { data: '{"n":2}', baseVersion: 0 }, t);
  assert.equal(old.status, 409); assert.equal(old.body.version, 1);
  assert.equal((await call(e, 'save', { data: '{"n":2}', baseVersion: 0, force: true }, t)).status, 200, 'unless the person chooses to keep this device’s');
  assert.equal((await call(e, 'load', {}, t)).body.data, '{"n":2}');
});

test('a forgotten password: the owner makes a one-time code, the person sets a new one, data kept, old sessions out', async () => {
  const e = env();
  const own = (await call(e, 'signup', { email: 'owner@example.com', pw: pw('o') })).body.token;
  const t = (await call(e, 'signup', { email: 'd@example.com', pw: pw('old') })).body.token;
  await call(e, 'save', { data: '{"keep":true}', baseVersion: 0 }, t);
  const c = await call(e, 'admin-reset', { email: 'd@example.com' }, own);
  assert.equal(c.status, 200); assert.match(c.body.code, /^[A-Z0-9]{8}$/);
  assert.equal((await call(e, 'reset', { email: 'd@example.com', code: 'AAAAAAAA', pw: pw('new') })).status, 401);
  const r = await call(e, 'reset', { email: 'd@example.com', code: c.body.code.toLowerCase(), pw: pw('new') });
  assert.equal(r.status, 200);
  assert.equal((await call(e, 'load', {}, t)).status, 401, 'old sessions are out');
  assert.equal((await call(e, 'load', {}, r.body.token)).body.data, '{"keep":true}', 'the data is still there');
  assert.equal((await call(e, 'reset', { email: 'd@example.com', code: c.body.code, pw: pw('x') })).status, 401, 'one use');
  assert.equal((await call(e, 'login', { email: 'd@example.com', pw: pw('new') })).status, 200);
  const list = await call(e, 'admin-users', {}, own);
  assert.equal(list.body.users.length, 2); assert.ok(!JSON.stringify(list.body).includes('keep'), 'the list shows no data');
});

test('delete removes the account and its data; retention removes a year-old one', async () => {
  const e = env();
  const t = (await call(e, 'signup', { email: 'e@example.com', pw: pw('e') })).body.token;
  assert.equal((await call(e, 'delete', {}, t)).status, 200);
  assert.equal(e.DB._db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
  assert.equal(e.DB._db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);
  await call(e, 'signup', { email: 'f@example.com', pw: pw('f') });
  assert.equal((await A.purgeStale(e.DB, Date.now() + 366 * 86400000)).deleted, 1);
});

test('without the data key the accounts are off, not half on; bad input and injection are refused', async () => {
  const e = env(); delete e.DATA_KEY;
  assert.equal((await call(e, 'signup', { email: 'g@example.com', pw: pw('g') })).status, 503);
  const f = env();
  assert.equal((await call(f, 'signup', { email: "x');DROP/**/TABLE/**/users;--@a.b", pw: pw('g') })).status, 200, 'a strange email is just text');
  assert.equal(f.DB._db.prepare('SELECT COUNT(*) n FROM users').get().n, 1);
  assert.equal((await call(f, 'signup', { email: 'h@example.com', pw: 'plain password' })).status, 400, 'only the device hash travels');
  assert.equal((await call(f, 'signup', { email: 'not-an-email', pw: pw('g') })).status, 400);
});
