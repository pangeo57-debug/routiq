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
  for (const f of ['0003_accounts.sql', '0004_passkeys_devices.sql', '0005_counters.sql', '0006_session_method.sql']) db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8'));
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
async function call(e, action, body, token, origin = ORIGIN) {
  const h = { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.' + (++ip % 250) };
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
  const own = await adminFaceId(e);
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

// ---- Stolen addresses, lost phones, Face ID ----------------------------------

test('someone hammering the email from many addresses cannot lock out a phone that logged in before', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'n@example.com', pw: pw('n') });
  const device = s.body.device; assert.match(device, /^[a-f0-9]{64}$/);
  // Every call in call() comes from a different address, as from a botnet.
  for (let i = 0; i < 12; i++) await call(e, 'login', { email: 'n@example.com', pw: pw('guess' + i) });
  assert.equal((await call(e, 'login', { email: 'n@example.com', pw: pw('n') })).status, 429, 'a new device is locked out');
  const mine = await call(e, 'login', { email: 'n@example.com', pw: pw('n'), device });
  assert.equal(mine.status, 200, 'the owner\'s phone still gets in'); assert.equal(mine.body.device, device);
  // A device token for another account is no help.
  const o = await call(e, 'signup', { email: 'o@example.com', pw: pw('o') });
  assert.equal((await call(e, 'login', { email: 'n@example.com', pw: pw('n'), device: o.body.device })).status, 429);
  // Guessing with a stolen trusted device is still limited.
  const codes = []; for (let i = 0; i < 10; i++) codes.push((await call(e, 'login', { email: 'n@example.com', pw: pw('x' + i), device })).status);
  assert.ok(codes.includes(429), codes.join(','));
});

test('sign-ups from many addresses together stop at the daily cap', async () => {
  const e = env();
  const saved = A.LIMITS.signupsPerDay; A.LIMITS.signupsPerDay = 3;
  try {
    const st = []; for (let i = 0; i < 5; i++) st.push((await call(e, 'signup', { email: `s${i}@example.com`, pw: pw('s') })).status);
    assert.deepEqual(st, [200, 200, 200, 429, 429]);
  } finally { A.LIMITS.signupsPerDay = saved; }
});

test('log out everywhere: other phones are out and no longer trusted; this one stays', async () => {
  const e = env();
  const a = await call(e, 'signup', { email: 'l@example.com', pw: pw('l') });
  const b = await call(e, 'login', { email: 'l@example.com', pw: pw('l') });
  assert.notEqual(a.body.device, b.body.device);
  assert.equal((await call(e, 'logout-all', { device: a.body.device }, a.body.token)).status, 200);
  assert.equal((await call(e, 'me', {}, b.body.token)).status, 401, 'the other phone is out');
  assert.equal((await call(e, 'me', {}, a.body.token)).status, 200, 'this one stays');
  const left = e.DB._db.prepare('SELECT COUNT(*) AS n FROM devices').get().n;
  assert.equal(left, 1);
});

// A phone's authenticator, in a few lines: a P-256 key, and what it signs.
const wc = crypto.webcrypto;
const b64u = (b) => Buffer.from(b).toString('base64url');
function rawToDer(raw) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.slice(i); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
  const r = int(Buffer.from(raw.slice(0, 32))), s = int(Buffer.from(raw.slice(32)));
  return Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s]);
}
// The owner's admin session: signed up, Face ID added, then logged in with it.
async function adminFaceId(e, email = 'owner@example.com') {
  const s = await call(e, 'signup', { email, pw: pw('own') });
  const p = await phone();
  const o = await call(e, 'passkey-options', {}, s.body.token);
  await call(e, 'passkey-add', await p.create(o.body), s.body.token);
  const lo = await call(e, 'passkey-login-options', {});
  return (await call(e, 'passkey-login', await p.get(lo.body, { userHandle: o.body.userId }))).body.token;
}
async function phone() {
  const kp = await wc.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const id = b64u(crypto.randomBytes(20));
  let count = 0;
  const authData = (rpId, flags = 0x05, c = count) => Buffer.concat([crypto.createHash('sha256').update(rpId).digest(), Buffer.from([flags]), Buffer.from([c >>> 24, (c >> 16) & 255, (c >> 8) & 255, c & 255])]);
  return {
    id, kp,
    async create(opts, origin = ORIGIN) {
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: opts.challenge, origin }));
      return { id, challenge: opts.challenge, clientDataJSON: b64u(cd), authenticatorData: b64u(authData(new URL(origin).hostname)), publicKey: b64u(await wc.subtle.exportKey('spki', kp.publicKey)), alg: -7 };
    },
    async get(opts, { origin = ORIGIN, flags = 0x05, userHandle, counter } = {}) {
      count = counter ?? count + 1;
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: opts.challenge, origin }));
      const ad = authData(new URL(origin).hostname, flags, count);
      const signed = Buffer.concat([ad, crypto.createHash('sha256').update(cd).digest()]);
      const raw = new Uint8Array(await wc.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, signed));
      return { id, challenge: opts.challenge, clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(rawToDer(raw)), userHandle: userHandle ? b64u(Buffer.from(userHandle)) : undefined };
    },
  };
}

test('Face ID: add it once logged in, then log in with it alone (no email, no password)', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'f@example.com', pw: pw('f') });
  await call(e, 'save', { data: '{"students":[{"name":"Κ"}]}', baseVersion: 0 }, s.body.token);
  const p = await phone();
  const o = await call(e, 'passkey-options', {}, s.body.token);
  assert.equal(o.status, 200); assert.equal(o.body.email, 'f@example.com');
  assert.equal((await call(e, 'passkey-add', { ...(await p.create(o.body)), label: 'iPhone' }, s.body.token)).status, 200);
  const list = await call(e, 'passkeys', {}, s.body.token);
  assert.equal(list.body.passkeys.length, 1); assert.equal(list.body.passkeys[0].site, 'pangeo57-debug.github.io');

  const lo = await call(e, 'passkey-login-options', {});
  const ok = await call(e, 'passkey-login', await p.get(lo.body, { userHandle: o.body.userId }));
  assert.equal(ok.status, 200); assert.equal(ok.body.email, 'f@example.com'); assert.equal(ok.body.version, 1);
  const ld = await call(e, 'load', {}, ok.body.token);
  assert.match(ld.body.data, /Κ/);
  // Then a new password, which is how a forgotten one is recovered.
  assert.equal((await call(e, 'password', { pw: pw('new') }, ok.body.token)).status, 200);
  assert.equal((await call(e, 'login', { email: 'f@example.com', pw: pw('new') })).status, 200);
});

test('Face ID is refused when it is not the real thing', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'g@example.com', pw: pw('g') });
  const p = await phone();
  const o = await call(e, 'passkey-options', {}, s.body.token);
  await call(e, 'passkey-add', await p.create(o.body), s.body.token);
  const login = async (resp, origin) => (await call(e, 'passkey-login', resp, undefined, origin)).status;
  const opts = async () => (await call(e, 'passkey-login-options', {})).body;

  // A copy of the page on another address (phishing).
  assert.equal(await login(await p.get(await opts(), { origin: 'https://evil.example' }), 'https://evil.example'), 403);
  assert.equal(await login(await p.get(await opts(), { origin: 'https://evil.example' })), 401, 'claimed by our page, signed for another site');
  // The same answer twice (replay).
  const once = await p.get(await opts());
  assert.equal(await login(once), 200); assert.equal(await login(once), 401);
  // A made-up challenge.
  assert.equal(await login(await p.get({ challenge: b64u(crypto.randomBytes(32)) })), 401);
  // The person was not verified (no face, no finger, no PIN).
  assert.equal(await login(await p.get(await opts(), { flags: 0x01 })), 401);
  // A changed signature.
  const bad = await p.get(await opts()); const sig = Buffer.from(bad.signature, 'base64url'); sig[sig.length - 1] ^= 1; bad.signature = b64u(sig);
  assert.equal(await login(bad), 401);
  // Another key claiming this passkey's id.
  const thief = await phone(); const t = await thief.get(await opts()); t.id = p.id;
  assert.equal(await login(t), 401);
  // A counter that went backwards: a copied key.
  assert.equal(await login(await p.get(await opts(), { counter: 1 })), 401);
  // Wrong person in the user handle.
  assert.equal(await login(await p.get(await opts(), { userHandle: 'u000' })), 401);
  // Junk.
  assert.equal(await login({ challenge: 'x', id: "'; DROP TABLE passkeys;--", clientDataJSON: '!!', authenticatorData: '', signature: '' }), 401);
  assert.equal(e.DB._db.prepare('SELECT COUNT(*) AS n FROM passkeys').get().n, 1);
});

test('Face ID: a challenge is for one person and one purpose; a key for another site is refused', async () => {
  const e = env();
  const a = await call(e, 'signup', { email: 'h@example.com', pw: pw('h') });
  const b = await call(e, 'signup', { email: 'i@example.com', pw: pw('i') });
  const p = await phone();
  const oa = await call(e, 'passkey-options', {}, a.body.token);
  assert.equal((await call(e, 'passkey-add', await p.create(oa.body), b.body.token)).status, 400, 'B cannot use A\'s challenge');
  const lo = await call(e, 'passkey-login-options', {});
  assert.equal((await call(e, 'passkey-add', await p.create(lo.body), a.body.token)).status, 400, 'a log-in challenge cannot add a key');
  const ob = await call(e, 'passkey-options', {}, b.body.token);
  assert.equal((await call(e, 'passkey-add', await p.create(ob.body, 'https://evil.example'), b.body.token)).status, 400);
  assert.equal((await call(e, 'passkey-options', {})).status, 401, 'adding needs a log-in');
  // Removing someone else's key does nothing.
  const oa2 = await call(e, 'passkey-options', {}, a.body.token);
  await call(e, 'passkey-add', await p.create(oa2.body), a.body.token);
  await call(e, 'passkey-remove', { id: p.id }, b.body.token);
  assert.equal((await call(e, 'passkeys', {}, a.body.token)).body.passkeys.length, 1);
  await call(e, 'passkey-remove', { id: p.id }, a.body.token);
  assert.equal((await call(e, 'passkeys', {}, a.body.token)).body.passkeys.length, 0);
});

test('deleting the account removes its passkeys and trusted devices too', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'j@example.com', pw: pw('j') });
  const p = await phone(); const o = await call(e, 'passkey-options', {}, s.body.token);
  await call(e, 'passkey-add', await p.create(o.body), s.body.token);
  await call(e, 'delete', {}, s.body.token);
  for (const t of ['users', 'sessions', 'devices', 'passkeys']) assert.equal(e.DB._db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
});

test('a stolen session token alone cannot add Face ID, change the password, delete, or make reset codes', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'victim@example.com', pw: pw('right') });
  const adm = { body: { token: await adminFaceId(e) } };
  // Both logins are an hour old: the token is all a thief would have.
  e.DB._db.prepare('UPDATE sessions SET created_at = created_at - 3600000').run();
  for (const [action, body] of [['passkey-options', {}], ['passkey-add', {}], ['password', { pw: pw('thief') }], ['passkey-remove', { id: 'x'.repeat(20) }], ['delete', {}]]) {
    const r = await call(e, action, body, s.body.token);
    assert.equal(r.status, 403, action); assert.equal(r.body.error, 'confirm password');
  }
  assert.equal((await call(e, 'admin-reset', { email: 'victim@example.com' }, adm.body.token)).status, 403);
  // A non-admin still sees no admin route at all.
  assert.equal((await call(e, 'admin-reset', { email: 'x@example.com' }, s.body.token)).status, 404);
  // A wrong current password does not help; the right one does.
  assert.equal((await call(e, 'password', { pw: pw('thief'), current: pw('wrong') }, s.body.token)).status, 403);
  assert.equal((await call(e, 'login', { email: 'victim@example.com', pw: pw('right') })).status, 200, 'nothing changed');
  assert.equal((await call(e, 'password', { pw: pw('new'), current: pw('right') }, s.body.token)).status, 200);
  // An hour-old admin session makes no reset code, even with the password: only a fresh Face ID login.
  assert.equal((await call(e, 'admin-reset', { email: 'victim@example.com', current: pw('own') }, adm.body.token)).status, 403);
  // Guessing the current password through these actions uses the same tries as logging in.
  let last; for (let i = 0; i < 9; i++) last = await call(e, 'delete', { current: pw('guess' + i) }, s.body.token);
  assert.equal(last.status, 403);
  assert.equal((await call(e, 'login', { email: 'victim@example.com', pw: pw('new') })).status, 429, 'the email is out of tries');
  // A fresh login is proof enough (also how Face ID recovers a forgotten password).
  const again = await call(e, 'login', { email: 'owner@example.com', pw: pw('own') });
  assert.equal((await call(e, 'passkey-options', {}, again.body.token)).status, 200);
});

test('a reset code is a clean start: Face ID keys added before are removed', async () => {
  const e = env();
  const s = await call(e, 'signup', { email: 'r@example.com', pw: pw('a') });
  const uid = e.DB._db.prepare('SELECT id FROM users').get().id;
  e.DB._db.prepare("INSERT INTO passkeys (id, user_id, public_key, alg, rp_id, created_at) VALUES ('thiefkeythiefkey00', ?, 'x', -7, 'pangeo57-debug.github.io', 1)").run(uid);
  const code = (await call(e, 'admin-reset', { email: 'r@example.com' }, await adminFaceId(e))).body.code;
  assert.equal((await call(e, 'reset', { email: 'r@example.com', code, pw: pw('b') })).status, 200);
  assert.equal(e.DB._db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(uid).n, 0);
  void s;
});

test('with KV out of its daily writes, accounts and lookups still work, and the limits still hold (counted in D1)', async () => {
  const e = env();
  const full = { async get() { return null; }, async put() { throw new Error('KV put() limit exceeded for the day.'); } };
  e.RATE = full; e.CACHE = full;
  global.fetch = async () => new Response('[]', { status: 200 });
  for (let i = 0; i < 30; i++) {
    const r = await W.handle(new Request('https://api.example/osm/search?q=' + i, { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '10.1.1.1' } }), e);
    assert.equal(r.status, 200, 'a lookup ' + i);
  }
  assert.equal((await call(e, 'signup', { email: 'k@example.com', pw: pw('a') })).status, 200);
  let last; for (let i = 0; i < 9; i++) last = await call(e, 'login', { email: 'k@example.com', pw: pw('wrong') });
  assert.equal(last.status, 429, 'the tries per email are still limited');
  assert.ok(e.DB._db.prepare('SELECT COUNT(*) AS n FROM counters').get().n > 0, 'counted in D1');
});

test('counters: one atomic step each, a new window starts again, the daily run removes old ones', async () => {
  const C = await import(path.join(__dirname, '..', 'src', 'counter.js'));
  const e = env(), now = Date.now();
  const got = await Promise.all(Array.from({ length: 20 }, () => C.hit(e, 'k1', 60, now)));
  assert.deepStrictEqual([...got].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(await C.hit(e, 'k1', 60, now + 61000), 1, 'past its window it starts from one');
  assert.equal(await C.purge(e.DB, now + 10 * 60000), 1);
  assert.equal(e.DB._db.prepare('SELECT COUNT(*) AS n FROM counters').get().n, 0);
});

test('the admin tools open only from a Face ID login: the admin password alone gets nothing', async () => {
  const e = env();
  const faceId = await adminFaceId(e);
  await call(e, 'signup', { email: 'p@example.com', pw: pw('p') });
  const byPassword = (await call(e, 'login', { email: 'owner@example.com', pw: pw('own') })).body.token;
  for (const [a, b] of [['admin-users', {}], ['admin-reset', { email: 'p@example.com' }], ['admin-reset', { email: 'p@example.com', current: pw('own') }]]) {
    const r = await call(e, a, b, byPassword);
    assert.equal(r.status, 403, a); assert.equal(r.body.error, 'face id required');
  }
  assert.equal((await call(e, 'admin-users', {}, faceId)).status, 200);
  assert.equal((await call(e, 'admin-reset', { email: 'p@example.com' }, faceId)).status, 200);
  // A reset session (someone who just used a code) is not a Face ID session either.
  const nonAdmin = (await call(e, 'login', { email: 'p@example.com', pw: pw('p') })).body.token;
  assert.equal((await call(e, 'admin-users', {}, nonAdmin)).status, 404, 'others still see no admin route');
});
