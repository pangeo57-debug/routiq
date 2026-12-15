/**
 * Face ID / fingerprint log-in (WebAuthn passkeys), checked here with WebCrypto
 * alone.
 *
 * Making one (the person is already logged in): the phone gives the public
 * key; we check that the answer is to our challenge, from our site, and that
 * the person was verified (face, finger or PIN). The private key never leaves
 * the phone.
 *
 * Logging in: the phone signs our challenge; we check the signature with the
 * stored public key, the site, the challenge (used once, 5 minutes), and that
 * the person was verified. A copy of the page on another address cannot get a
 * signature for our site: the phone refuses, which is why passkeys stop
 * phishing where a password does not.
 */

const enc = new TextEncoder(), dec = new TextDecoder();

function unb64url(s) {
  if (typeof s !== 'string' || !s || s.length > 20000 || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('bad base64url');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
}
function b64(a) { let s = ''; for (const x of a) s += String.fromCharCode(x); return btoa(s); }
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const sha = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}

// The answer must be from the page that asked, and that page must be ours.
function checkClientData(env, request, cdBytes, type, challenge) {
  let cd; try { cd = JSON.parse(dec.decode(cdBytes)); } catch { return null; }
  if (!cd || cd.type !== type || cd.challenge !== challenge) return null;
  const origin = String(cd.origin || '');
  if (!allowedOrigins(env).includes(origin)) return null;
  const reqOrigin = request.headers.get('Origin');
  if (reqOrigin && reqOrigin !== origin) return null;
  if (cd.crossOrigin === true) return null;
  try { return { origin, rpId: new URL(origin).hostname }; } catch { return null; }
}

// authenticatorData: rpIdHash(32) | flags(1) | signCount(4) | ...
async function checkAuthData(ad, rpId) {
  if (!(ad instanceof Uint8Array) || ad.length < 37) return null;
  if (!same(ad.slice(0, 32), await sha(enc.encode(rpId)))) return null;
  const flags = ad[32];
  if (!(flags & 0x01) || !(flags & 0x04)) return null;          // present and verified
  const count = ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36];
  return { count };
}

async function takeChallenge(db, challenge, purpose, userId, now) {
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(challenge)) return false;
  const row = await db.prepare('SELECT * FROM challenges WHERE id = ?').bind(challenge).first();
  await db.prepare('DELETE FROM challenges WHERE id = ?').bind(challenge).run();   // once, whatever happens
  if (!row || row.purpose !== purpose || row.expires_at < now) return false;
  if (purpose === 'reg' && row.user_id !== userId) return false;
  return true;
}

function importParams(alg) {
  if (alg === -7) return [{ name: 'ECDSA', namedCurve: 'P-256' }, { name: 'ECDSA', hash: 'SHA-256' }];
  if (alg === -257) return [{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, { name: 'RSASSA-PKCS1-v1_5' }];
  if (alg === -8) return [{ name: 'Ed25519' }, { name: 'Ed25519' }];
  return null;
}

// Phones send ECDSA signatures in DER; WebCrypto wants r and s side by side.
export function derToRaw(der) {
  if (der[0] !== 0x30) return null;
  let i = 2; if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const part = () => {
    if (der[i] !== 0x02) return null;
    const len = der[i + 1]; let v = der.slice(i + 2, i + 2 + len); i += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) return null;
    const o = new Uint8Array(32); o.set(v, 32 - v.length); return o;
  };
  const r = part(), s = part(); if (!r || !s) return null;
  const out = new Uint8Array(64); out.set(r); out.set(s, 32); return out;
}

export async function verifyCreate(env, db, request, body, userId, now) {
  try {
    if (!(await takeChallenge(db, body.challenge, 'reg', userId, now))) return { ok: false, why: 'challenge' };
    const cd = checkClientData(env, request, unb64url(body.clientDataJSON), 'webauthn.create', body.challenge);
    if (!cd) return { ok: false, why: 'origin' };
    const ad = await checkAuthData(unb64url(body.authenticatorData), cd.rpId);
    if (!ad) return { ok: false, why: 'authenticator' };
    const alg = Number(body.alg), params = importParams(alg);
    if (!params) return { ok: false, why: 'algorithm' };
    const spki = unb64url(body.publicKey);
    await crypto.subtle.importKey('spki', spki, params[0], false, ['verify']);     // a real key, or it throws
    const id = body.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,1400}$/.test(id)) return { ok: false, why: 'id' };
    if (await db.prepare('SELECT 1 FROM passkeys WHERE id = ?').bind(id).first()) return { ok: false, why: 'exists' };
    return { ok: true, id, publicKey: b64(spki), alg, rpId: cd.rpId, signCount: ad.count };
  } catch { return { ok: false, why: 'format' }; }
}

export async function verifyGet(env, db, request, body, now) {
  try {
    if (!(await takeChallenge(db, body.challenge, 'login', null, now))) return { ok: false };
    if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{16,1400}$/.test(body.id)) return { ok: false };
    const pk = await db.prepare('SELECT * FROM passkeys WHERE id = ?').bind(body.id).first();
    if (!pk) return { ok: false };
    const cdBytes = unb64url(body.clientDataJSON);
    const cd = checkClientData(env, request, cdBytes, 'webauthn.get', body.challenge);
    if (!cd || cd.rpId !== pk.rp_id) return { ok: false };
    const adBytes = unb64url(body.authenticatorData);
    const ad = await checkAuthData(adBytes, pk.rp_id);
    if (!ad) return { ok: false };
    if (body.userHandle && dec.decode(unb64url(body.userHandle)) !== pk.user_id) return { ok: false };
    const params = importParams(pk.alg);
    const key = await crypto.subtle.importKey('spki', unb64(pk.public_key), params[0], false, ['verify']);
    let sig = unb64url(body.signature);
    if (pk.alg === -7) { sig = derToRaw(sig); if (!sig) return { ok: false }; }
    const signed = new Uint8Array(adBytes.length + 32);
    signed.set(adBytes); signed.set(await sha(cdBytes), adBytes.length);
    if (!(await crypto.subtle.verify(params[1], key, sig, signed))) return { ok: false };
    // A counter that goes backwards means a copied key. Many phones keep it at 0.
    if (pk.sign_count > 0 && ad.count <= pk.sign_count) return { ok: false };
    await db.prepare('UPDATE passkeys SET sign_count = ?, used_at = ? WHERE id = ?').bind(ad.count, now, pk.id).run();
    return { ok: true, userId: pk.user_id };
  } catch { return { ok: false }; }
}
