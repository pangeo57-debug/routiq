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
  for (const f of ['0003_accounts.sql', '0004_passkeys_devices.sql', '0005_counters.sql', '0006_session_method.sql']) db.exec(fs.readFileSync(path.join(__dirname, '..', 'worker', 'migrations', f), 'utf8'));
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
  for (let i = 0; i < 300 && !b._asked; i++) await new Promise(r => setTimeout(r, 10));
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

// A phone's Face ID, as the browser hands it to the page: navigator.credentials.
function faceId(app) {
  const wc = crypto.webcrypto; const keys = [];
  const der = (raw) => { const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.slice(i); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
    const r = int(Buffer.from(raw.slice(0, 32))), s = int(Buffer.from(raw.slice(32))); return Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s]); };
  const ab = (b) => new Uint8Array(b).buffer;
  const ad = (rpId, n) => Buffer.concat([crypto.createHash('sha256').update(rpId).digest(), Buffer.from([0x05, 0, 0, 0, n])]);
  const origin = () => 'https://' + app.ctx.location.hostname;
  app.ctx.window.PublicKeyCredential = function () {};
  app.ctx.navigator.credentials = {
    async create({ publicKey: o }) {
      const kp = await wc.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const id = crypto.randomBytes(16).toString('base64url');
      keys.push({ id, kp, user: Buffer.from(o.user.id), rp: o.rp.id, n: 0 });
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: Buffer.from(o.challenge).toString('base64url'), origin: origin() }));
      const spki = await wc.subtle.exportKey('spki', kp.publicKey);
      return { id, response: { clientDataJSON: ab(cd), getAuthenticatorData: () => ab(ad(o.rp.id, 0)), getPublicKey: () => spki, getPublicKeyAlgorithm: () => -7 } };
    },
    async get({ publicKey: o }) {
      const k = keys.find(x => x.rp === o.rpId); if (!k) throw new Error('NotAllowedError');
      k.n++;
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: Buffer.from(o.challenge).toString('base64url'), origin: origin() }));
      const a = ad(o.rpId, k.n);
      const sig = await wc.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.kp.privateKey, Buffer.concat([a, crypto.createHash('sha256').update(cd).digest()]));
      return { id: k.id, response: { clientDataJSON: ab(cd), authenticatorData: ab(a), signature: ab(der(new Uint8Array(sig))), userHandle: ab(k.user) } };
    },
  };
  return { keys, moveTo(other) { other.ctx.window.PublicKeyCredential = function () {}; other.ctx.navigator.credentials = app.ctx.navigator.credentials; } };
}

test('forgot the password: Face ID gets the person in with no email, the data comes back, then a new password', async () => {
  const srv = await server();
  const a = phone(srv); const fid = faceId(a);
  a.state.students = [client('Κώστας')];
  await a.Account.signup('fid@example.com', 'abcdefgh1');
  assert.equal(a.Account.passkeysSupported(), true);
  assert.equal((await a.Account.addPasskey('iPhone')).ok, true);
  await a.Account.logout();
  // Same phone, a fresh app with nothing in it.
  const b = phone(srv); fid.moveTo(b);
  const r = await b.Account.loginPasskey();
  assert.equal(r.ok, true); assert.equal(b.Account.get().email, 'fid@example.com');
  assert.deepStrictEqual(b.state.students.map(s => s.name), ['Κώστας']);
  assert.equal((await b.Account.changePassword('new-password-9')).ok, true);
  assert.equal((await phone(srv).Account.login('fid@example.com', 'new-password-9')).ok, true);
  assert.ok(b.Account.html().includes('acctPasskeys') && b.Account.html().includes('acctLogoutAll'));
});

test('Face ID on a copy of the page at another address does not get in', async () => {
  const srv = await server();
  const a = phone(srv); const fid = faceId(a);
  await a.Account.signup('ph@example.com', 'abcdefgh1');
  await a.Account.addPasskey('');
  const fake = phone(srv); fid.moveTo(fake);
  fake.ctx.location = { hostname: 'routepal-login.example' };   // what a phishing copy would be
  const r = await fake.Account.loginPasskey();
  assert.equal(r.ok, false); assert.equal(fake.Account.get(), null);
});

test('strangers using up the email\'s tries do not lock out this phone; log out everywhere throws out the others', async () => {
  const srv = await server();
  const a = phone(srv);
  await a.Account.signup('lock@example.com', 'abcdefgh1');
  const b = phone(srv); await b.Account.login('lock@example.com', 'abcdefgh1');
  await a.Account.logout();
  for (let i = 0; i < 10; i++) await phone(srv).Account.login('lock@example.com', 'guess' + i);
  assert.equal((await phone(srv).Account.login('lock@example.com', 'abcdefgh1')).status, 429, 'a new phone waits');
  assert.equal((await a.Account.login('lock@example.com', 'abcdefgh1')).ok, true, 'this phone still gets in');
  assert.equal((await a.Account.logoutAll()).ok, true);
  assert.equal((await b.Account.call('me')).status, 401, 'the other phone is out');
  assert.equal((await a.Account.call('me')).status, 200);
});

test('an hour after logging in, deleting the account asks for the password first; a wrong one deletes nothing', async () => {
  const srv = await server();
  const a = phone(srv);
  await a.Account.signup('del@example.com', 'abcdefgh1');
  srv.env.DB._db.prepare('UPDATE sessions SET created_at = created_at - 3600000').run();
  let asked = 0, then = null;
  a.App._acctAskPw = (fn) => { asked++; then = fn; };
  await a.App._acctDeleteNow();
  assert.equal(asked, 1, 'the password is asked');
  await a.Account.confirmPassword('wrong-one'); await then();
  assert.equal(asked, 2, 'asked again after a wrong one');
  assert.equal(srv.env.DB._db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'nothing deleted');
  await a.Account.confirmPassword('abcdefgh1'); await then();
  assert.equal(asked, 2);
  assert.equal(srv.env.DB._db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'deleted with the right password');
  assert.ok(srv.calls.every(c => !String(c.body).includes('abcdefgh1')), 'only a hash of it travels');
});

test('the admin logged in with a password: the tools ask for Face ID; after it they open, and the data on the phone is untouched', async () => {
  const srv = await server(); srv.env.ADMIN_EMAILS = 'adm@example.com';
  const a = phone(srv); faceId(a);
  a.state.students = [client('Δική μου')];
  await a.Account.signup('adm@example.com', 'abcdefgh1');
  assert.equal((await a.Account.addPasskey('iPhone')).ok, true);
  const before = await a.Account.call('admin-users');
  assert.equal(before.status, 403); assert.equal(before.data.error, 'face id required');
  assert.equal(a.App._adminNeedsFaceId(before), true, 'the screen says so');
  a._asked = null;
  const r = await a.Account.reauthPasskey();
  assert.equal(r.ok, true);
  assert.equal((await a.Account.call('admin-users')).status, 200);
  assert.equal((await a.Account.call('admin-reset', { email: 'adm@example.com' })).status, 200);
  assert.equal(a._asked, null, 'no "which data to keep" question: same account');
  assert.deepStrictEqual(a.state.students.map(s => s.name), ['Δική μου']);
});

test('right after sign-up the app offers Face ID once; adding it needs no password; a login does not offer it', async () => {
  const srv = await server();
  const a = phone(srv); faceId(a);
  const box = { innerHTML: '' }, fields = { 'acct-email': { value: 'new@example.com' }, 'acct-pw': { value: 'abcdefgh1' } };
  a.ctx.document.getElementById = (id) => fields[id] || null;
  a.ctx.document.querySelector = (q) => q === '.acct-box' ? box : null;
  let profile = 0; a.App.openProfile = () => { profile++; };
  await a.App.acctSubmit('signup');
  assert.match(box.innerHTML, /App\._acctPkAdd/, 'the offer is shown');
  assert.equal(profile, 0, 'it is not skipped');
  srv.env.DB._db.prepare('UPDATE sessions SET created_at = created_at - 60000').run();
  a.App._acctAskPw = () => { throw new Error('asked for the password'); };
  a.App.acctPasskeys = () => {};
  await a.App._acctPkAdd();
  assert.equal(srv.env.DB._db.prepare('SELECT COUNT(*) AS n FROM passkeys').get().n, 1, 'added');
  box.innerHTML = ''; profile = 0;
  await a.Account.logout?.();
  await a.App.acctSubmit('login');
  assert.equal(box.innerHTML, '', 'no offer on login');
  assert.equal(profile, 1);
});

test('a password found in breaches is refused at sign-up; only 5 characters of its hash leave the phone; offline it is not refused', async () => {
  const srv = await server();
  const a = phone(srv);
  const sent = [];
  const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex').toUpperCase();
  const leaked = sha1('password123');
  let online = true;
  a.ctx.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.pwnedpasswords.com/')) {
      sent.push({ url: String(url), headers: opts && opts.headers });
      if (!online) throw new Error('offline');
      return new Response(leaked.slice(5) + ':240000\r\n' + 'A'.repeat(35) + ':0\r\n', { status: 200 });
    }
    return srv.fetch(url, opts);
  };
  const box = { innerHTML: '' }, msg = { textContent: '' };
  const fields = { 'acct-email': { value: 'leak@example.com' }, 'acct-pw': { value: 'password123' }, 'acct-msg': msg };
  a.ctx.document.getElementById = (id) => fields[id] || null;
  a.ctx.document.querySelector = (q) => q === '.acct-box' ? box : null;
  await a.App.acctSubmit('signup');
  assert.match(msg.textContent, /240/, 'the screen says how many times');
  assert.equal(srv.env.DB._db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'no account made');
  assert.equal(sent[0].url, 'https://api.pwnedpasswords.com/range/' + leaked.slice(0, 5));
  assert.equal(sent[0].headers['Add-Padding'], 'true');
  assert.ok(!sent.some(x => x.url.includes(leaked.slice(5)) || x.url.includes('password123')), 'never the password or its full hash');
  fields['acct-pw'].value = 'a-long-unusual-one-77';
  await a.App.acctSubmit('signup');
  assert.equal(srv.env.DB._db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'a clean one is accepted');
  online = false;
  assert.equal(await a.Account.leakedCount('password123'), 0, 'offline: not refused for that');
});
