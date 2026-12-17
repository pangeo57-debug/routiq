/**
 * RoutePal API proxy — Cloudflare Worker.
 *
 * Two jobs, and deliberately no others:
 *
 *  1. Hold the HERE API key. It shipped inside routiq.html, where anyone
 *     could read it out of the page and spend the quota. The key now lives
 *     as a Worker secret and never reaches a browser.
 *
 *  2. Be a good citizen upstream. Nominatim's usage policy requires an
 *     identifying User-Agent and no more than one request a second —
 *     a browser cannot set User-Agent at all (the header is forbidden, so
 *     the client's attempt to send one was silently dropped), and nothing
 *     was spacing the requests out. Both are enforceable only here.
 *
 * It stores no user data. The schedule, the clients and their addresses stay
 * on the device: this proxy sees an address string on its way to a geocoder
 * and nothing else.
 */

import * as Sync from './sync.js';
import * as Account from './account.js';
import * as Analytics from './analytics.js';
import * as AI from './ai.js';
import * as Counter from './counter.js';

const HERE_HOSTS = {
  geocode:     'https://geocode.search.hereapi.com/v1/geocode',
  autosuggest: 'https://autosuggest.search.hereapi.com/v1/autosuggest',
  discover:    'https://discover.search.hereapi.com/v1/discover',
  revgeocode:  'https://revgeocode.search.hereapi.com/v1/revgeocode',
  matrix:      'https://matrix.router.hereapi.com/v8/matrix',
};

// Google is the fallback for a house number HERE does not know. Its terms
// forbid keeping its answers beyond 30 days, so nothing from it is cached
// here, and each person gets a small monthly allowance (LIMITS.googlePerMonth).
const GOOGLE_HOSTS = {
  geocode: 'https://maps.googleapis.com/maps/api/geocode/json',
};

const OSM_HOSTS = {
  search:  'https://nominatim.openstreetmap.org/search',
  reverse: 'https://nominatim.openstreetmap.org/reverse',
};

// Only these may be forwarded, and each is rebuilt from validated values
// rather than passed through. A proxy that forwards whatever it is given is
// an open relay wearing a different hat.
const ALLOWED_PARAMS = {
  geocode:     ['q', 'limit', 'lang'],
  autosuggest: ['q', 'at', 'limit', 'lang'],
  discover:    ['q', 'at', 'limit', 'lang'],
  revgeocode:  ['at', 'lang'],
  google_geocode: ['address', 'place_id', 'language', 'region'],
  search:      ['q', 'format', 'limit', 'addressdetails', 'namedetails', 'viewbox', 'bounded'],
  reverse:     ['format', 'lat', 'lon', 'addressdetails', 'zoom'],
};

const LIMITS = {
  perMinute: 60,        // a burst while geocoding a fresh roster
  perDay: 2000,         // one person cannot exhaust a shared quota
  // Creating a space is nothing like a lookup: it makes a row that stays.
  // Under the general allowance alone, one address could create 2000 spaces a
  // day and fill the database with rows nobody will ever read. A person needs
  // a handful of these in a lifetime.
  createsPerDay: 5,
  // Google, per person per month. A professional with ~30 clients needs
  // Google for the few addresses HERE has no house number for, two or three
  // requests each while typing; renewals (by place id, once a month per such
  // address) have their own allowance so a position is never dropped because
  // the searches ran out.
  googlePerMonth: 30,
  googleRenewPerMonth: 100,
  // All users together, per month: under Google's 10,000 free lookups. Past
  // it the app quietly falls back to HERE and nothing is billed. Raise it
  // (GOOGLE_MONTHLY_CAP) once there is revenue to pay for more.
  googleMonthlyCap: 9500,
  // The paid services, capped for everyone together per day, so a script
  // that fakes the Origin header from many addresses still cannot run up a
  // bill: past the cap the app falls back (Nominatim, its own estimates) and
  // nothing is charged. Each can be raised by a Worker variable.
  aiPerPersonPerDay: 30,     // AI_PER_DAY
  aiDailyCap: 300,           // AI_DAILY_CAP
  notesPerPersonPerDay: 10,  // NOTES_PER_DAY (a photo costs ~26 neurons of the free 10,000 a day)
  notesDailyCap: 150,        // NOTES_DAILY_CAP
  notesBodyMax: 1_700_000,
  voicePerPersonPerDay: 40,  // VOICE_PER_DAY (a minute of speech costs ~46 neurons)
  voiceDailyCap: 600,        // VOICE_DAILY_CAP
  voiceBodyMax: 10_500_000,  // about 8 minutes of phone audio, as base64
  hereDailyCap: 900,         // HERE_DAILY_CAP (free tier ~30,000 a month)
  matrixPerPersonPerDay: 40, // HERE_MATRIX_PER_DAY
  matrixDailyCap: 80,        // HERE_MATRIX_DAILY_CAP (free tier ~2,500 a month)
  matrixPointsMax: 120, // HERE's own matrix limit for the sync endpoint
  bodyBytesMax: 32 * 1024,
  qMaxLength: 300,
};

/** Seconds a geocoding answer stays cached. Addresses do not move. */
const CACHE_TTL = { geocode: 60 * 60 * 24 * 30, matrix: 60 * 60 * 6 };

// ---------------------------------------------------------------------------

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  // No allowlist configured means the Worker has not been set up yet. Refuse
  // rather than default to "*", which would hand the key's quota to anyone
  // who found the URL.
  const ok = allowed.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : 'null',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    _allowed: ok,
  };
}

function json(body, status, headers) {
  const h = { 'Content-Type': 'application/json; charset=utf-8' };
  for (const [k, v] of Object.entries(headers || {})) if (!k.startsWith('_')) h[k] = v;
  return new Response(JSON.stringify(body), { status, headers: h });
}

/**
 * Fixed-window counter per client, per minute and per day.
 *
 * KV is eventually consistent and this is a read-modify-write, so two
 * simultaneous requests can both read the same count and a burst can overshoot
 * the limit slightly. That is acceptable for what this defends against — one
 * person or script draining a shared quota — and is written down rather than
 * pretended away. If it ever needs to be exact, the answer is a Durable
 * Object, not a cleverer version of this.
 */
async function rateLimit(env, clientId, now, kind) {
  if (!Counter.store(env)) return { ok: true, skipped: true };
  try {
    // A separate, much tighter budget for anything that leaves a row behind.
    if (kind === 'create') {
      const n = await Counter.hit(env, `rl:c:${clientId}:${Math.floor(now / 86400000)}`, 90000, now);
      if (n > LIMITS.createsPerDay) return { ok: false, scope: 'creates', retryAfter: 3600 };
    }
    // The per-minute burst is counted at Cloudflare's edge (EDGE_LIMIT, a
    // rate-limiting binding: in memory, no row written). A flood of requests
    // is turned away there and does not burn the database's daily writes.
    let m = 0;
    if (env.EDGE_LIMIT) {
      const { success } = await env.EDGE_LIMIT.limit({ key: clientId });
      if (!success) return { ok: false, scope: 'minute', retryAfter: 60 };
    } else {
      m = await Counter.hit(env, `rl:m:${clientId}:${Math.floor(now / 60000)}`, 120, now);
      if (m > LIMITS.perMinute) return { ok: false, scope: 'minute', retryAfter: 60 };
    }
    const d = await Counter.hit(env, `rl:d:${clientId}:${Math.floor(now / 86400000)}`, 90000, now);
    if (d > LIMITS.perDay) return { ok: false, scope: 'day', retryAfter: 3600 };
    return { ok: true, minute: m, day: d };
  } catch (err) {
    // The counters being unreachable must not take the free lookups down with
    // them; the paid services below refuse on their own (fail closed).
    console.error('rate counter failed', err && err.message);
    return { ok: true, skipped: true };
  }
}

/**
 * One more Google lookup this month, or not: within the person's own
 * allowance (searches and renewals counted apart) and within everyone's
 * monthly ceiling.
 */
async function googleAllowance(env, clientId, now, kind = 'search') {
  if (!Counter.store(env)) return { ok: true, skipped: true };
  const d = new Date(now), month = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
  const cap = Number(env.GOOGLE_MONTHLY_CAP) || LIMITS.googleMonthlyCap;
  const per = kind === 'renew' ? LIMITS.googleRenewPerMonth : LIMITS.googlePerMonth;
  try {
    const n = await Counter.hit(env, `rl:g${kind === 'renew' ? 'r' : ''}:${clientId}:${month}`, 40 * 86400, now);
    if (n > per) return { ok: false, used: n - 1, scope: 'person' };
    const total = await Counter.hit(env, `rl:gall:${month}`, 40 * 86400, now);
    if (total > cap) return { ok: false, used: total - 1, scope: 'all' };
    return { ok: true, used: n };
  } catch (err) { console.error('google counter failed', err && err.message); return { ok: false, scope: 'unconfigured' }; }
}

/**
 * One more call to a paid service today, or not: within the person's own
 * daily allowance (if any) and within everyone's daily ceiling. Without a
 * place to count, the paid services refuse rather than run uncapped.
 */
async function dailyAllowance(env, clientId, now, name, perPerson, cap) {
  if (!Counter.store(env)) return { ok: false, scope: 'unconfigured' };
  const day = Math.floor(now / 86400000);
  try {
    if (perPerson && (await Counter.hit(env, `rl:${name}:${clientId}:${day}`, 90000, now)) > perPerson) return { ok: false, scope: 'person' };
    if ((await Counter.hit(env, `rl:${name}all:${day}`, 90000, now)) > cap) return { ok: false, scope: 'all' };
    return { ok: true };
  } catch (err) { console.error('allowance counter failed', err && err.message); return { ok: false, scope: 'unconfigured' }; }
}
const capOf = (env, name, dflt) => Number(env[name]) > 0 ? Number(env[name]) : dflt;
const noMore = (a, cors) => json({ error: a.scope === 'unconfigured' ? 'not configured' : 'daily allowance used', scope: a.scope },
  a.scope === 'unconfigured' ? 503 : 429, { ...cors, 'Retry-After': '3600' });

/** Values that reach an upstream URL, checked rather than trusted. */
function cleanParams(kind, url) {
  const allowed = ALLOWED_PARAMS[kind] || [];
  const out = new URLSearchParams();
  for (const name of allowed) {
    const v = url.searchParams.get(name);
    if (v == null || v === '') continue;
    if (v.length > LIMITS.qMaxLength) return { error: `${name} is too long` };
    // Newlines would let a value smuggle a second header or line into the
    // upstream request if any layer between here and there is sloppy.
    if (/[\r\n]/.test(v)) return { error: `${name} contains a line break` };
    out.set(name, v);
  }
  return { params: out };
}

/** A matrix request is a body, so it gets checked as one. */
function validateMatrixBody(body) {
  if (!body || typeof body !== 'object') return 'body must be an object';
  const origins = body.origins;
  if (!Array.isArray(origins) || origins.length === 0) return 'origins must be a non-empty list';
  if (origins.length > LIMITS.matrixPointsMax)
    return `at most ${LIMITS.matrixPointsMax} origins`;
  for (const p of origins) {
    if (!p || typeof p !== 'object') return 'each origin must be an object';
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return 'each origin needs lat and lng';
    if (p.lat < -90 || p.lat > 90 || p.lng < -180 || p.lng > 180) return 'origin out of range';
  }
  if (body.destinations !== undefined) {
    if (!Array.isArray(body.destinations)) return 'destinations must be a list';
    if (body.destinations.length > LIMITS.matrixPointsMax)
      return `at most ${LIMITS.matrixPointsMax} destinations`;
    for (const p of body.destinations) {
      if (!p || typeof p !== 'object') return 'each destination must be an object';
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return 'each destination needs lat and lng';
      if (p.lat < -90 || p.lat > 90 || p.lng < -180 || p.lng > 180) return 'destination out of range';
    }
  }
  return null;
}

// KV keys may be at most 512 bytes; a long Greek address, percent-encoded,
// is several times that, and the lookup failed outright. The key is a hash.
async function cacheKeyOf(prefix, text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return prefix + ':' + [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function cachedFetch(env, cacheKey, ttl, doFetch) {
  // The cache is a saving, never a dependency: if KV refuses (its daily
  // write allowance, an outage), the lookup goes upstream as if uncached.
  if (env.CACHE) {
    let hit = null;
    try { hit = await env.CACHE.get(cacheKey); } catch (err) { console.error('cache read failed', err && err.message); }
    if (hit != null) return { body: hit, cached: true };
  }
  const res = await doFetch();
  const text = await res.text();
  // Never cache a failure: a cached error is served long after the upstream
  // recovered, and the user sees a permanent fault that no longer exists.
  if (res.ok && env.CACHE) {
    try { await env.CACHE.put(cacheKey, text, { expirationTtl: ttl }); } catch (err) { console.error('cache write failed', err && err.message); }
  }
  return { body: text, cached: false, status: res.status, ok: res.ok };
}

// The address is never stored, not even in a counter: limits are counted
// under a keyed hash of it (HMAC with a key derived from DATA_KEY), the same
// for the same address all month, and useless to anyone without the key.
let ipKey = null, ipKeyFor = null;
async function ipId(env, ip) {
  const secret = env.DATA_KEY || env.IP_SALT || 'routepal-ip';
  if (ipKeyFor !== secret) {
    ipKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('ip-limits:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    ipKeyFor = secret;
  }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', ipKey, new TextEncoder().encode(ip)));
  return 'h' + [...mac.slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Every answer: no type guessing, HTTPS only, never cached by the browser or a
// proxy (account data and tokens pass through here), no referrer, no framing.
const HARDEN = {
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};
async function handle(request, env, ctx) {
  const res = await route(request, env, ctx);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(HARDEN)) out.headers.set(k, v);
  return out;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin') || '';
  const cors = corsHeaders(origin, env);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (url.pathname === '/health') return json({ ok: true, here: !!env.HERE_API_KEY, google: !!env.GOOGLE_API_KEY, sync: !!env.DB, accounts: !!(env.DB && env.DATA_KEY) }, 200, cors);

  // The owner's numbers, read with curl and a key (no browser, so no Origin).
  // Without the right key this route does not exist.
  if (url.pathname === '/a/stats') {
    const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (!env.DB || !env.ANALYTICS_KEY || !Analytics.sameSecret(auth, env.ANALYTICS_KEY))
      return json({ error: 'not found' }, 404, {});
    const out = await Analytics.stats(env.DB, Date.now());
    return json(out.body, out.status, {});
  }

  if (!cors._allowed) {
    return json({ error: 'origin not allowed' }, 403, cors);
  }

  const clientId = await ipId(env, request.headers.get('CF-Connecting-IP') || 'unknown');
  const isCreate = url.pathname === '/sync/create' || url.pathname === '/account/signup';
  const limit = await rateLimit(env, clientId, Date.now(), isCreate ? 'create' : 'lookup');
  if (!limit.ok) {
    return json({ error: 'rate limit reached', scope: limit.scope }, 429,
      { ...cors, 'Retry-After': String(limit.retryAfter) });
  }

  const [, group, action] = url.pathname.split('/');

  // ---- Google (fallback geocoding) ------------------------------------------
  if (group === 'google' && GOOGLE_HOSTS[action]) {
    if (!env.GOOGLE_API_KEY) return json({ error: 'not configured' }, 503, cors);
    if (!Counter.store(env)) return json({ error: 'not configured' }, 503, cors);
    const clean = cleanParams('google_' + action, url);
    if (clean.error) return json({ error: clean.error }, 400, cors);
    if (!clean.params.get('address') && !clean.params.get('place_id'))
      return json({ error: 'address or place_id required' }, 400, cors);
    const month = await googleAllowance(env, clientId, Date.now(), clean.params.get('place_id') ? 'renew' : 'search');
    if (!month.ok) return json({ error: 'monthly allowance used', scope: 'google-month' }, 429, cors);
    clean.params.set('key', env.GOOGLE_API_KEY);
    const res = await fetch(`${GOOGLE_HOSTS[action]}?${clean.params.toString()}`);
    const text = await res.text();
    return new Response(text, { status: res.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...stripPrivate(cors) } });
  }

  // ---- HERE ---------------------------------------------------------------
  if (group === 'here') {
    if (!env.HERE_API_KEY) return json({ error: 'not configured' }, 503, cors);

    if (action === 'matrix') {
      if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
      const raw = await request.text();
      if (raw.length > LIMITS.bodyBytesMax) return json({ error: 'body too large' }, 413, cors);
      let body;
      try { body = JSON.parse(raw); }
      catch { return json({ error: 'body is not JSON' }, 400, cors); }
      const bad = validateMatrixBody(body);
      if (bad) return json({ error: bad }, 400, cors);
      const allow = await dailyAllowance(env, clientId, Date.now(), 'mx',
        capOf(env, 'HERE_MATRIX_PER_DAY', LIMITS.matrixPerPersonPerDay), capOf(env, 'HERE_MATRIX_DAILY_CAP', LIMITS.matrixDailyCap));
      if (!allow.ok) return noMore(allow, cors);

      const upstream = `${HERE_HOSTS.matrix}?async=false&apiKey=${encodeURIComponent(env.HERE_API_KEY)}`;
      const res = await fetch(upstream, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return new Response(text, { status: res.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...stripPrivate(cors) } });
    }

    if (HERE_HOSTS[action] && action !== 'matrix') {
      const clean = cleanParams(action, url);
      if (clean.error) return json({ error: clean.error }, 400, cors);
      clean.params.set('apiKey', env.HERE_API_KEY);
      const upstream = `${HERE_HOSTS[action]}?${clean.params.toString()}`;
      // The key is in the upstream URL, so it must never appear in a cache key.
      const cacheKey = await cacheKeyOf(`here:${action}`, clean.params.toString().replace(/&?apiKey=[^&]*/, ''));
      // Only answers that really go to HERE count against the day's ceiling.
      let refused = null;
      const out = await cachedFetch(env, cacheKey, CACHE_TTL.geocode, async () => {
        const allow = await dailyAllowance(env, clientId, Date.now(), 'here', 0, capOf(env, 'HERE_DAILY_CAP', LIMITS.hereDailyCap));
        if (!allow.ok){ refused = allow; return new Response('{}', { status: 429 }); }
        return fetch(upstream);
      });
      if (refused) return noMore(refused, cors);
      return new Response(out.body, { status: out.status || 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8',
          'X-Cache': out.cached ? 'hit' : 'miss', ...stripPrivate(cors) } });
    }
  }

  // ---- Accounts (email + password; data encrypted on the server) -----------
  if (group === 'account') {
    const r = await Account.handle(action, request, env, Date.now());
    return json(r.body, r.status, cors);
  }

  // ---- Sync ---------------------------------------------------------------
  // The server never sees anything readable here: the blob is encrypted on the
  // device with a key derived from a code that does not leave it.
  if (group === 'sync') {
    if (!env.DB) return json({ error: 'sync not configured' }, 503, cors);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);

    const raw = await request.text();
    if (raw.length > Sync.LIMITS.blobBytesMax + 4096)
      return json({ error: 'body too large' }, 413, cors);
    let body;
    try { body = JSON.parse(raw); }
    catch { return json({ error: 'body is not JSON' }, 400, cors); }

    const now = Date.now();
    const ops = { create: Sync.createSpace, pull: Sync.pull, push: Sync.push,
                  rotate: Sync.rotate, delete: Sync.deleteSpace };
    const op = ops[action];
    if (!op) return json({ error: 'not found' }, 404, cors);

    const out = (action === 'pull' || action === 'delete')
      ? await op(env.DB, body)
      : await op(env.DB, body, now);
    return json(out.body || { error: out.error }, out.status, cors);
  }

  // ---- Understanding a sentence about a client (opt-in in the app) --------
  if (group === 'ai' && action === 'client') {
    const who = AI.provider(env);
    if (!who) return json({ error: 'not configured' }, 503, cors);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
    const raw = await request.text();
    if (raw.length > 4096) return json({ error: 'body too large' }, 413, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'body is not JSON' }, 400, cors); }
    if (who !== 'ollama') {
      const allow = await dailyAllowance(env, clientId, Date.now(), 'ai',
        capOf(env, 'AI_PER_DAY', LIMITS.aiPerPersonPerDay), capOf(env, 'AI_DAILY_CAP', LIMITS.aiDailyCap));
      if (!allow.ok) return noMore(allow, cors);
    }
    let out;
    if (who === 'ollama') out = await AI.understandOllama(env._fetch || fetch, env, body);
    else if (who === 'workers-ai') out = await AI.understandWorkersAi(env.AI, env, body);
    else {
      // The SDK is loaded only here, so nothing else in the Worker pays for it.
      const client = env._aiClient || new (await import('@anthropic-ai/sdk')).default({ apiKey: env.ANTHROPIC_API_KEY });
      out = await AI.understand(client, body);
    }
    return json(out.body || { error: out.error }, out.status, cors);
  }

  // ---- A spoken message about the day, cut into errands (opt-in) ----------
  if (group === 'ai' && action === 'day') {
    if (!env.AI && !env._ai) return json({ error: 'not configured' }, 503, cors);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
    const raw = await request.text();
    if (raw.length > 8192) return json({ error: 'body too large' }, 413, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'body is not JSON' }, 400, cors); }
    const allow = await dailyAllowance(env, clientId, Date.now(), 'ai',
      capOf(env, 'AI_PER_DAY', LIMITS.aiPerPersonPerDay), capOf(env, 'AI_DAILY_CAP', LIMITS.aiDailyCap));
    if (!allow.ok) return noMore(allow, cors);
    const out = await AI.understandDay(env._ai || env.AI, env, body);
    return json(out.body || { error: out.error }, out.status, cors);
  }

  // ---- Notes from a photo (opt-in in the app) -----------------------------
  if (group === 'ai' && action === 'notes') {
    if (!env.AI && !env._ai) return json({ error: 'not configured' }, 503, cors);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
    const raw = await request.text();
    if (raw.length > LIMITS.notesBodyMax) return json({ error: 'body too large' }, 413, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'body is not JSON' }, 400, cors); }
    const allow = await dailyAllowance(env, clientId, Date.now(), 'notes',
      capOf(env, 'NOTES_PER_DAY', LIMITS.notesPerPersonPerDay), capOf(env, 'NOTES_DAILY_CAP', LIMITS.notesDailyCap));
    if (!allow.ok) return noMore(allow, cors);
    const out = await AI.readNotes(env._ai || env.AI, env, body);
    return json(out.body || { error: out.error }, out.status, cors);
  }

  // ---- Speech to text (opt-in in the app) ---------------------------------
  // The recording of one dictation, written out. Nothing is kept.
  if (group === 'ai' && action === 'voice') {
    if (!env.AI && !env._ai) return json({ error: 'not configured' }, 503, cors);
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
    const raw = await request.text();
    if (raw.length > LIMITS.voiceBodyMax) return json({ error: 'body too large' }, 413, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'body is not JSON' }, 400, cors); }
    const allow = await dailyAllowance(env, clientId, Date.now(), 'voice',
      capOf(env, 'VOICE_PER_DAY', LIMITS.voicePerPersonPerDay), capOf(env, 'VOICE_DAILY_CAP', LIMITS.voiceDailyCap));
    if (!allow.ok) return noMore(allow, cors);
    const out = await AI.transcribe(env._ai || env.AI, env, body);
    return json(out.body || { error: out.error }, out.status, cors);
  }

  // ---- Anonymous usage counts (opt-in in the app) -------------------------
  if (group === 'a') {
    if (!env.DB) return json({ error: 'not configured' }, 503, cors);
    if (action === 'ping') {
      if (request.method !== 'POST') return json({ error: 'POST only' }, 405, cors);
      const raw = await request.text();
      if (raw.length > 2048) return json({ error: 'body too large' }, 413, cors);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: 'body is not JSON' }, 400, cors); }
      const out = await Analytics.record(env.DB, body, Date.now());
      return json(out.body || { error: out.error }, out.status, cors);
    }
    return json({ error: 'not found' }, 404, cors);
  }

  // ---- OpenStreetMap ------------------------------------------------------
  if (group === 'osm' && OSM_HOSTS[action]) {
    const clean = cleanParams(action, url);
    if (clean.error) return json({ error: clean.error }, 400, cors);
    clean.params.set('format', 'json');
    const upstream = `${OSM_HOSTS[action]}?${clean.params.toString()}`;
    const cacheKey = await cacheKeyOf(`osm:${action}`, clean.params.toString());
    const lang = /^[a-z]{2}(-[A-Za-z]{2})?$/.test(url.searchParams.get('lang') || '') ? url.searchParams.get('lang') : 'el';
    const out = await cachedFetch(env, cacheKey, CACHE_TTL.geocode, () => fetch(upstream, {
      headers: {
        // Required by Nominatim's usage policy, and impossible from a browser:
        // User-Agent is a forbidden header there, so the client's attempt to
        // set it was dropped and every request went out anonymous.
        'User-Agent': env.CONTACT_UA || 'RoutePal/1.0 (+https://github.com/pangeo57-debug/routiq)',
        'Accept-Language': lang,
      },
    }));
    return new Response(out.body, { status: out.status || 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8',
        'X-Cache': out.cached ? 'hit' : 'miss', ...stripPrivate(cors) } });
  }

  return json({ error: 'not found' }, 404, cors);
}

function stripPrivate(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (!k.startsWith('_')) out[k] = v;
  return out;
}

export default {
  /**
   * The daily retention run. Twelve months untouched and a space is deleted —
   * the promise the privacy policy makes, kept by something that runs.
   */
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    try {
      const res = await Sync.purgeStale(env.DB, Date.now());
      if (res.deleted) console.log(`retention: deleted ${res.deleted} space(s)`);
      const acc = await Account.purgeStale(env.DB, Date.now());
      if (acc.deleted) console.log(`retention: deleted ${acc.deleted} account(s)`);
      const c = await Counter.purge(env.DB, Date.now());
      if (c) console.log(`retention: deleted ${c} counter(s)`);
      const a = await Analytics.purge(env.DB, Date.now());
      if (a.deleted) console.log(`retention: deleted ${a.deleted} usage row(s)`);
    } catch (err) {
      console.error('retention run failed', err && err.message);
    }
  },

  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      // Never let an upstream error message carry the key or an internal URL
      // back to the browser.
      console.error('proxy error', err && err.message);
      const cors = corsHeaders(request.headers.get('Origin') || '', env);
      return json({ error: 'upstream failed' }, 502, cors);
    }
  },
};

export { cleanParams, validateMatrixBody, corsHeaders, rateLimit, dailyAllowance, LIMITS, handle, ipId };
