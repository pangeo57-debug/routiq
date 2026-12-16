/**
 * Accounts: sign up with email and password, log in from any device, and the
 * person's data kept on the server, encrypted.
 *
 * Passwords: the device turns the password into a 256-bit hash (PBKDF2, 200k
 * rounds, salted with the email) and only that hash travels. Here it is HMACed
 * again with a per-person salt and a key from the Worker's secrets, so the
 * stored value is no use on its own if the database leaks.
 *
 * Data: gzipped, then AES-256-GCM with a key derived per person (HKDF) from
 * DATA_KEY, a Worker secret. The database alone reads nothing; the Worker can
 * decrypt, which is what lets the owner reset a forgotten password without the
 * data being lost (the owner's choice: recovery over "nobody but you").
 *
 * Forgotten password: an admin (ADMIN_EMAILS) makes a one-time code that is
 * valid for 24 hours and gives it to the person (by phone, in person); the
 * person sets a new password with it. Email links come once there is a domain.
 */

export const LIMITS = {
  dataCharsMax: 4_000_000,     // the JSON the device sends
  storedCharsMax: 1_900_000,   // base64 ciphertext; D1 holds up to 2 MB a row
  sessionDays: 180,
  loginPerEmailPer15Min: 8,    // from a device that never logged in to this account
  loginPerDevicePer15Min: 8,   // a trusted device has its own allowance
  signupsPerDay: 300,          // everyone together: many addresses cannot fill the database
  challengeMinutes: 5,
  passkeysPerUser: 10,
  freshMinutes: 10,            // a login this recent counts as proof for the actions that can lock someone out
  resetHours: 24,
  retentionMonths: 12,
};

import * as Passkey from './passkey.js';
import * as Counter from './counter.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const b64 = (buf) => { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const b64url = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return b; };
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
}
export const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
export const validEmail = (e) => e.length >= 5 && e.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const validPw = (p) => typeof p === 'string' && /^[a-f0-9]{64}$/.test(p);

async function masterKey(env) {
  if (!env.DATA_KEY) return null;
  let raw; try { raw = unb64(env.DATA_KEY); } catch { return null; }
  if (raw.length < 32) return null;
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
}
async function hmacKey(env) {
  const m = await masterKey(env); if (!m) return null;
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('routepal-pw'), info: enc.encode('pw-v1') }, m, 256);
  return crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function pwHash(env, salt, pw) {
  const k = await hmacKey(env);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(salt + ':' + pw)));
}
async function dataKey(env, userId) {
  const m = await masterKey(env);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(userId), info: enc.encode('routepal-data-v1') },
    m, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function gzip(text) { return new Response(new Blob([enc.encode(text)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(); }
async function gunzip(buf) { return dec.decode(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); }

export async function sealData(env, userId, text) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(userId) }, await dataKey(env, userId), await gzip(text));
  return { data: b64(ct), iv: b64(iv) };
}
export async function openData(env, userId, data, iv) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(userId) }, await dataKey(env, userId), unb64(data));
  return gunzip(pt);
}

async function newSession(db, userId, now, method = 'password') {
  const token = hex(rand(32));
  await db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, method) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256(token), userId, now, now + LIMITS.sessionDays * 86400000, method).run();
  return token;
}
/** The person behind a Bearer token, or null. Same answer for "no such token" and "expired". */
export async function who(db, request, now) {
  const tok = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!/^[a-f0-9]{64}$/.test(tok)) return null;
  const row = await db.prepare('SELECT u.*, s.token_hash AS th, s.expires_at AS exp, s.created_at AS sc, s.method AS sm FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?')
    .bind(await sha256(tok)).first();
  if (!row || row.exp < now) return null;
  return row;
}
const isAdmin = (env, email) => (env.ADMIN_EMAILS || '').split(',').map(normEmail).filter(Boolean).includes(email);

async function budget(env, key, max, now, windowMs, ttl) {
  if (!Counter.store(env)) return true;
  return (await Counter.hit(env, `${key}:${Math.floor(now / windowMs)}`, ttl, now)) <= max;
}
// Tries at a password or a reset code. A device this account trusts (it logged
// in before) counts on its own: someone hammering the email from other
// addresses — even thousands of stolen ones — locks out only new devices,
// never the owner's phone.
async function loginBudget(env, db, email, deviceToken, now) {
  if (typeof deviceToken === 'string' && /^[a-f0-9]{64}$/.test(deviceToken)) {
    const th = await sha256(deviceToken);
    const d = await db.prepare('SELECT d.user_id FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ? AND u.email = ?').bind(th, email).first();
    if (d) return budget(env, `acct:login:dev:${th}`, LIMITS.loginPerDevicePer15Min, now, 900000, 1000);
  }
  return budget(env, `acct:login:${await sha256(email)}`, LIMITS.loginPerEmailPer15Min, now, 900000, 1000);
}
async function newDevice(db, userId, now) {
  const token = hex(rand(32));
  await db.prepare('INSERT INTO devices (token_hash, user_id, created_at) VALUES (?, ?, ?)').bind(await sha256(token), userId, now).run();
  return token;
}
// A device that already has a token for this person keeps it; otherwise a new one.
async function deviceFor(db, userId, given, now) {
  if (typeof given === 'string' && /^[a-f0-9]{64}$/.test(given)) {
    if (await db.prepare('SELECT 1 FROM devices WHERE token_hash = ? AND user_id = ?').bind(await sha256(given), userId).first()) return given;
  }
  return newDevice(db, userId, now);
}

async function newChallenge(db, userId, purpose, now) {
  await db.prepare('DELETE FROM challenges WHERE expires_at < ?').bind(now).run();
  const id = b64url(rand(32));
  await db.prepare('INSERT INTO challenges (id, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)').bind(id, userId, purpose, now + LIMITS.challengeMinutes * 60000).run();
  return id;
}

// Changing the password, adding or removing Face ID, deleting the account and
// the owner's reset codes need more than a session token: a login in the last
// few minutes (password, Face ID or reset code), or the current password now.
// A token taken from an unlocked phone or a copied browser profile could
// otherwise add the thief's own Face ID and keep the account for good.
async function proven(env, db, u, body, now) {
  if (u.sc && now - u.sc <= LIMITS.freshMinutes * 60000) return true;
  if (!validPw(body.current)) return false;
  if (!(await loginBudget(env, db, u.email, body.device, now))) return false;
  return safeEqual(await pwHash(env, u.salt, body.current), u.pw_hash);
}
const needProof = () => out(403, { error: 'confirm password' });

const out = (status, body) => ({ status, body });
const meBody = (u, env) => ({ email: u.email, version: u.data_version, updatedAt: u.data_updated || null, bytes: u.bytes, admin: isAdmin(env, u.email) || undefined });

export async function handle(action, request, env, now) {
  const db = env.DB;
  if (!db || !(await masterKey(env))) return out(503, { error: 'accounts not configured' });
  if (request.method !== 'POST') return out(405, { error: 'POST only' });
  const raw = await request.text();
  if (raw.length > LIMITS.dataCharsMax + 4096) return out(413, { error: 'too large' });
  let body; try { body = raw ? JSON.parse(raw) : {}; } catch { return out(400, { error: 'body is not JSON' }); }
  if (!body || typeof body !== 'object') return out(400, { error: 'bad body' });

  if (action === 'signup') {
    const email = normEmail(body.email);
    if (!validEmail(email) || !validPw(body.pw)) return out(400, { error: 'email and password required' });
    if (await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()) return out(409, { error: 'exists' });
    if (!(await budget(env, 'acct:signups', LIMITS.signupsPerDay, now, 86400000, 90000))) return out(429, { error: 'too many sign-ups today' });
    const id = 'u' + hex(rand(12)), salt = hex(rand(16));
    await db.prepare('INSERT INTO users (id, email, salt, pw_hash, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, email, salt, await pwHash(env, salt, body.pw), now, now).run();
    return out(200, { token: await newSession(db, id, now), device: await newDevice(db, id, now), email, version: 0 });
  }

  if (action === 'login') {
    const email = normEmail(body.email);
    if (!validEmail(email) || !validPw(body.pw)) return out(400, { error: 'email and password required' });
    if (!(await loginBudget(env, db, email, body.device, now))) return out(429, { error: 'too many tries' });
    const u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    // The same work and the same answer whether or not the email exists.
    const h = await pwHash(env, u ? u.salt : '0'.repeat(32), body.pw);
    if (!u || !safeEqual(h, u.pw_hash)) return out(401, { error: 'wrong email or password' });
    await db.prepare('UPDATE users SET seen_at = ? WHERE id = ?').bind(now, u.id).run();
    return out(200, { token: await newSession(db, u.id, now), device: await deviceFor(db, u.id, body.device, now), ...meBody(u, env) });
  }

  if (action === 'reset') {
    // With the one-time code the owner gave: a new password, every old session out.
    const email = normEmail(body.email), code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    if (!validEmail(email) || !validPw(body.pw) || !/^[A-Z0-9]{8}$/.test(code)) return out(400, { error: 'email, code and password required' });
    if (!(await loginBudget(env, db, email, body.device, now))) return out(429, { error: 'too many tries' });
    const u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    const ok = u && u.reset_hash && u.reset_expires > now && safeEqual(await sha256(u.id + ':' + code), u.reset_hash);
    if (!ok) return out(401, { error: 'wrong or expired code' });
    const salt = hex(rand(16));
    await db.batch([
      db.prepare('UPDATE users SET salt = ?, pw_hash = ?, reset_hash = NULL, reset_expires = NULL, seen_at = ? WHERE id = ?').bind(salt, await pwHash(env, salt, body.pw), now, u.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
      db.prepare('DELETE FROM devices WHERE user_id = ?').bind(u.id),
      // A reset is a clean start: a Face ID someone else added goes too.
      db.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(u.id),
    ]);
    return out(200, { token: await newSession(db, u.id, now, 'reset'), device: await newDevice(db, u.id, now), ...meBody(u, env) });
  }

  // ---- Face ID / fingerprint (passkeys) ---------------------------------------
  if (action === 'passkey-login-options') {
    return out(200, { challenge: await newChallenge(db, null, 'login', now) });
  }
  if (action === 'passkey-login') {
    const v = await Passkey.verifyGet(env, db, request, body, now);
    if (!v.ok) return out(401, { error: 'passkey not accepted' });
    const pu = await db.prepare('SELECT * FROM users WHERE id = ?').bind(v.userId).first();
    if (!pu) return out(401, { error: 'passkey not accepted' });
    await db.prepare('UPDATE users SET seen_at = ? WHERE id = ?').bind(now, pu.id).run();
    return out(200, { token: await newSession(db, pu.id, now, 'passkey'), device: await deviceFor(db, pu.id, body.device, now), ...meBody(pu, env) });
  }

  // Everything below needs a logged-in person.
  const u = await who(db, request, now);
  if (!u) return out(401, { error: 'not logged in' });

  if (action === 'me') return out(200, meBody(u, env));

  if (action === 'logout') {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(u.th).run();
    return out(200, { ok: true });
  }

  if (action === 'save') {
    if (typeof body.data !== 'string' || !body.data || body.data.length > LIMITS.dataCharsMax) return out(400, { error: 'data required' });
    try { JSON.parse(body.data); } catch { return out(400, { error: 'data is not JSON' }); }
    const base = Number.isInteger(body.baseVersion) ? body.baseVersion : null;
    if (!body.force && base !== null && base !== u.data_version)
      return out(409, { error: 'changed elsewhere', version: u.data_version, updatedAt: u.data_updated });
    const sealed = await sealData(env, u.id, body.data);
    if (sealed.data.length > LIMITS.storedCharsMax) return out(413, { error: 'too large' });
    const device = typeof body.device === 'string' ? body.device.slice(0, 64) : null;
    // Only if nobody saved in between (two devices at the same moment).
    const r = await db.prepare('UPDATE users SET data = ?, data_iv = ?, data_key_v = 1, data_version = data_version + 1, data_updated = ?, data_device = ?, bytes = ?, seen_at = ? WHERE id = ? AND data_version = ?')
      .bind(sealed.data, sealed.iv, now, device, body.data.length, now, u.id, u.data_version).run();
    if (!r.meta || !r.meta.changes) return out(409, { error: 'changed elsewhere' });
    return out(200, { version: u.data_version + 1, updatedAt: now });
  }

  if (action === 'load') {
    if (!u.data) return out(200, { data: null, version: u.data_version, updatedAt: null });
    let text; try { text = await openData(env, u.id, u.data, u.data_iv); } catch { return out(500, { error: 'could not read' }); }
    return out(200, { data: text, version: u.data_version, updatedAt: u.data_updated });
  }

  if (['password', 'passkey-options', 'passkey-add', 'passkey-remove', 'delete'].includes(action)
      && !(await proven(env, db, u, body, now))) return needProof();

  if (action === 'password') {
    if (!validPw(body.pw)) return out(400, { error: 'password required' });
    const salt = hex(rand(16));
    await db.batch([
      db.prepare('UPDATE users SET salt = ?, pw_hash = ? WHERE id = ?').bind(salt, await pwHash(env, salt, body.pw), u.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(u.id, u.th),
    ]);
    return out(200, { ok: true });
  }

  // A lost or stolen phone: every other device is logged out and forgets
  // this account's trust; this one stays in.
  if (action === 'logout-all') {
    const keep = typeof body.device === 'string' && /^[a-f0-9]{64}$/.test(body.device) ? await sha256(body.device) : '';
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(u.id, u.th),
      db.prepare('DELETE FROM devices WHERE user_id = ? AND token_hash != ?').bind(u.id, keep),
    ]);
    return out(200, { ok: true });
  }

  if (action === 'passkey-options') {
    const n = await db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').bind(u.id).first();
    if (n && n.n >= LIMITS.passkeysPerUser) return out(409, { error: 'too many passkeys' });
    const have = await db.prepare('SELECT id FROM passkeys WHERE user_id = ?').bind(u.id).all();
    return out(200, { challenge: await newChallenge(db, u.id, 'reg', now), userId: u.id, email: u.email, exclude: (have.results || []).map(r => r.id) });
  }
  if (action === 'passkey-add') {
    const v = await Passkey.verifyCreate(env, db, request, body, u.id, now);
    if (!v.ok) return out(400, { error: 'passkey not accepted', why: v.why });
    const label = typeof body.label === 'string' ? body.label.slice(0, 60) : null;
    await db.prepare('INSERT INTO passkeys (id, user_id, public_key, alg, rp_id, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(v.id, u.id, v.publicKey, v.alg, v.rpId, v.signCount, label, now).run();
    return out(200, { ok: true });
  }
  if (action === 'passkeys') {
    const rows = await db.prepare('SELECT id, label, rp_id, created_at, used_at FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(u.id).all();
    return out(200, { passkeys: (rows.results || []).map(r => ({ id: r.id, label: r.label, site: r.rp_id, created: r.created_at, used: r.used_at })) });
  }
  if (action === 'passkey-remove') {
    if (typeof body.id !== 'string') return out(400, { error: 'id required' });
    await db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(body.id, u.id).run();
    return out(200, { ok: true });
  }

  if (action === 'delete') {
    await db.batch([
      db.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(u.id),
      db.prepare('DELETE FROM devices WHERE user_id = ?').bind(u.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
      db.prepare('DELETE FROM users WHERE id = ?').bind(u.id),
    ]);
    return out(200, { ok: true });
  }

  // ---- The owner's tools -----------------------------------------------------
  if (action === 'admin-reset' || action === 'admin-users') {
    if (!isAdmin(env, u.email)) return out(404, { error: 'not found' });
    // Only from a Face ID login, and a reset code only within minutes of it:
    // a stolen admin password, or an old admin session, opens no one's account.
    if (u.sm !== 'passkey') return out(403, { error: 'face id required' });
    if (action === 'admin-reset' && !(u.sc && now - u.sc <= LIMITS.freshMinutes * 60000)) return out(403, { error: 'face id required' });
    if (action === 'admin-users') {
      const rows = await db.prepare('SELECT email, created_at, seen_at, data_updated, bytes FROM users ORDER BY created_at DESC LIMIT 500').all();
      return out(200, { users: (rows.results || []).map(r => ({ email: r.email, created: r.created_at, seen: r.seen_at, saved: r.data_updated, bytes: r.bytes })) });
    }
    const email = normEmail(body.email);
    const t = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    if (!t) return out(404, { error: 'no such account' });
    const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', r = rand(8);
    const code = [...r].map(x => A[x % A.length]).join('');
    const expires = now + LIMITS.resetHours * 3600000;
    await db.prepare('UPDATE users SET reset_hash = ?, reset_expires = ? WHERE id = ?').bind(await sha256(t.id + ':' + code), expires, t.id).run();
    return out(200, { email, code, expires });
  }

  return out(404, { error: 'not found' });
}

/** Retention: an account nobody has logged into or saved for 12 months is deleted, with its data. */
export async function purgeStale(db, now) {
  const cut = now - LIMITS.retentionMonths * 30 * 86400000;
  const old = await db.prepare('SELECT id FROM users WHERE seen_at < ?').bind(cut).all();
  const ids = (old.results || []).map(r => r.id);
  for (const id of ids) await db.batch(['sessions', 'devices', 'passkeys'].map(t => db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(id)).concat([db.prepare('DELETE FROM users WHERE id = ?').bind(id)]));
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  await db.prepare('DELETE FROM challenges WHERE expires_at < ?').bind(now).run();
  return { deleted: ids.length };
}
