'use strict';
/**
 * Worker tests.
 *
 * The Worker is plain ES modules with no Cloudflare-specific imports, so it
 * runs under node:test with a stubbed env — no wrangler, no network, no
 * account needed to know whether it is correct.
 *
 * Every test here is about NOT leaking the key and NOT being an open relay,
 * because those are the only two ways this component can fail badly.
 */

const { test, describe, before } = require('node:test');
const assert = require('node:assert');
const path = require('path');

let W;
before(async () => {
  W = await import(path.join(__dirname, '..', 'src', 'index.js'));
});

const ORIGIN = 'https://pangeo57-debug.github.io';
const KEY = 'secret-here-key-do-not-leak';

/** An env with working KV stubs. */
function makeEnv(over = {}) {
  const store = new Map();
  const kv = {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
    _store: store,
  };
  return Object.assign({
    HERE_API_KEY: KEY,
    ALLOWED_ORIGINS: ORIGIN + ',http://localhost:8080',
    RATE: kv, CACHE: { ...kv, _store: store },
  }, over);
}

function req(url, opts = {}) {
  return new Request(url, Object.assign({
    headers: { Origin: ORIGIN, 'CF-Connecting-IP': '1.2.3.4' },
  }, opts));
}

/** Capture what the Worker sends upstream, and answer with `reply`. */
function stubFetch(reply = { ok: true, status: 200, body: '[]' }) {
  const calls = [];
  global.fetch = async (u, o) => {
    calls.push({ url: String(u), opts: o || {} });
    return new Response(reply.body, { status: reply.status || 200 });
  };
  return calls;
}

describe('the API key never reaches the browser', () => {
  test('a geocode answer carries no key, and the key goes upstream', async () => {
    const calls = stubFetch({ body: '[{"lat":38.2,"lon":21.7}]' });
    const res = await W.handle(req('https://api.test/here/geocode?q=Πάτρα'), makeEnv(), {});
    const text = await res.text();

    assert.equal(res.status, 200);
    assert.ok(!text.includes(KEY), 'the response body must not contain the key');
    for (const [, v] of res.headers) assert.ok(!String(v).includes(KEY), 'nor any header');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes(`apiKey=${encodeURIComponent(KEY)}`),
      'the upstream call is what carries it');
  });

  test('an upstream failure does not echo the URL back', async () => {
    global.fetch = async () => { throw new Error(`failed calling https://x?apiKey=${KEY}`); };
    const res = await W.default.fetch(req('https://api.test/here/geocode?q=a'), makeEnv(), {});
    const text = await res.text();
    assert.equal(res.status, 502);
    assert.ok(!text.includes(KEY), `error body leaked the key: ${text}`);
  });

  test('the cache key cannot contain the key either', async () => {
    const env = makeEnv();
    stubFetch({ body: '[]' });
    await W.handle(req('https://api.test/here/geocode?q=Πάτρα'), env, {});
    for (const k of env.CACHE._store.keys())
      assert.ok(!k.includes(KEY), `cache key leaked it: ${k}`);
  });
});

describe('it is not an open relay', () => {
  test('an unknown origin is refused before anything is forwarded', async () => {
    const calls = stubFetch();
    const res = await W.handle(
      new Request('https://api.test/here/geocode?q=a', { headers: { Origin: 'https://evil.test' } }),
      makeEnv(), {});
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0, 'nothing may be forwarded for a refused origin');
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'null');
  });

  test('with no allowlist configured it refuses everything', async () => {
    // A half-configured Worker must fail closed. Defaulting to "*" here would
    // hand the quota to anyone who found the URL.
    const res = await W.handle(req('https://api.test/here/geocode?q=a'),
      makeEnv({ ALLOWED_ORIGINS: '' }), {});
    assert.equal(res.status, 403);
  });

  test('only known actions are forwarded', async () => {
    const calls = stubFetch();
    for (const p of ['/here/whatever', '/osm/anything', '/nope', '/here']) {
      const res = await W.handle(req('https://api.test' + p), makeEnv(), {});
      assert.equal(res.status, 404, `${p} should not be a route`);
    }
    assert.equal(calls.length, 0);
  });

  test('parameters the caller invents are dropped, not forwarded', async () => {
    const calls = stubFetch();
    await W.handle(req('https://api.test/here/geocode?q=Πάτρα&apiKey=mine&callback=evil&at=1,2'),
      makeEnv(), {});
    const u = new URL(calls[0].url);
    assert.equal(u.searchParams.get('apiKey'), KEY, "the caller's apiKey must be ignored");
    assert.equal(u.searchParams.get('callback'), null);
    assert.equal(u.searchParams.get('at'), null, 'at is not allowed on geocode');
    assert.equal(u.searchParams.get('q'), 'Πάτρα');
  });

  test('a value with a line break is refused', async () => {
    const calls = stubFetch();
    const res = await W.handle(
      req('https://api.test/here/geocode?q=' + encodeURIComponent('a\r\nHost: evil')), makeEnv(), {});
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  test('an over-long value is refused', async () => {
    const res = await W.handle(
      req('https://api.test/here/geocode?q=' + 'x'.repeat(W.LIMITS.qMaxLength + 1)), makeEnv(), {});
    assert.equal(res.status, 400);
  });
});

describe('the matrix endpoint checks its body', () => {
  const post = (body) => req('https://api.test/here/matrix', {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { Origin: ORIGIN, 'CF-Connecting-IP': '1.2.3.4', 'Content-Type': 'application/json' },
  });

  test('a good body is forwarded', async () => {
    const calls = stubFetch({ body: '{"matrix":{}}' });
    const res = await W.handle(post({ origins: [{ lat: 38.2, lng: 21.7 }] }), makeEnv(), {});
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.method, 'POST');
  });

  const bad = {
    'not JSON at all': '{{{',
    'no origins': { destinations: [] },
    'an empty origin list': { origins: [] },
    'a coordinate off the planet': { origins: [{ lat: 999, lng: 0 }] },
    'a missing coordinate': { origins: [{ lat: 38.2 }] },
    'a coordinate off the planet in destinations': { origins: [{ lat: 38.2, lng: 21.7 }], destinations: [{ lat: 999, lng: 0 }] },
    'a missing destination coordinate': { origins: [{ lat: 38.2, lng: 21.7 }], destinations: [{ lat: 38.3 }] },
    'too many points': { origins: Array.from({ length: 500 }, () => ({ lat: 38, lng: 21 })) },
  };
  for (const [name, body] of Object.entries(bad)) {
    test(`refuses ${name}`, async () => {
      const calls = stubFetch();
      const res = await W.handle(post(body), makeEnv(), {});
      assert.equal(res.status, 400, `${name} should be a 400`);
      assert.equal(calls.length, 0, 'and nothing should reach HERE');
    });
  }

  test('refuses a body larger than the limit', async () => {
    const calls = stubFetch();
    const res = await W.handle(post('x'.repeat(W.LIMITS.bodyBytesMax + 1)), makeEnv(), {});
    assert.equal(res.status, 413);
    assert.equal(calls.length, 0);
  });

  test('GET is not a way to reach it', async () => {
    const res = await W.handle(req('https://api.test/here/matrix'), makeEnv(), {});
    assert.equal(res.status, 405);
  });
});

describe('limits', () => {
  test('a client is cut off after the per-minute allowance', async () => {
    const env = makeEnv();
    stubFetch();
    let last;
    for (let i = 0; i < W.LIMITS.perMinute + 2; i++)
      last = await W.handle(req('https://api.test/here/geocode?q=a' + i), env, {});
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('Retry-After')) > 0, 'and says when to come back');
  });

  test('with the edge limiter, a flood is refused before any database write', async () => {
    let writes = 0, calls = 0;
    const env = makeEnv();
    const realRate = env.RATE;
    env.RATE = { async get(k) { return realRate.get(k); }, async put(k, v, o) { writes++; return realRate.put(k, v, o); } };
    env.EDGE_LIMIT = { async limit({ key }) { calls++; return { success: calls <= W.LIMITS.perMinute }; } };
    stubFetch();
    for (let i = 0; i < W.LIMITS.perMinute; i++) await W.handle(req('https://api.test/osm/search?q=a' + i), env, {});
    const okWrites = writes;
    let last;
    for (let i = 0; i < 50; i++) last = await W.handle(req('https://api.test/osm/search?q=b' + i), env, {});
    assert.equal(last.status, 429);
    assert.equal(writes, okWrites, 'refused requests write nothing');
    assert.ok(okWrites <= W.LIMITS.perMinute * 2, 'one counter per allowed request (the day), not two');
  });

  test('the IP address is never stored: counters are kept under a keyed hash of it', async () => {
    const keys = [];
    const env = makeEnv();
    const realRate = env.RATE;
    env.RATE = { async get(k) { keys.push(k); return realRate.get(k); }, async put(k, v, o) { keys.push(k); return realRate.put(k, v, o); } };
    stubFetch();
    const as = (ip) => new Request('https://api.test/osm/search?q=x', { headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip } });
    await W.handle(as('203.0.113.77'), env, {});
    await W.handle(as('2001:db8::1'), env, {});
    assert.ok(keys.length >= 2, 'counted');
    assert.ok(keys.every(k => !k.includes('203.0.113') && !k.includes('2001:db8')), 'no address in any key: ' + keys.join(' '));
    const n = keys.length;
    await W.handle(as('203.0.113.77'), env, {});
    assert.ok(keys.slice(n).some(k => keys.slice(0, n).includes(k)), 'the same address counts under the same key');
  });

  test('one client running out does not cut off another', async () => {
    const env = makeEnv();
    stubFetch();
    const as = (ip, q) => new Request('https://api.test/here/geocode?q=' + q,
      { headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip } });
    for (let i = 0; i < W.LIMITS.perMinute + 2; i++) await W.handle(as('1.1.1.1', 'a' + i), env, {});
    const other = await W.handle(as('2.2.2.2', 'b'), env, {});
    assert.equal(other.status, 200);
  });

  test('without a KV binding the free services still serve, the paid ones refuse', async () => {
    // A misconfigured limiter must not take the whole proxy down with it, but
    // nothing that costs money may then run uncounted.
    stubFetch({ body: '[]' });
    const free = await W.handle(req('https://api.test/osm/search?q=a'), makeEnv({ RATE: undefined }), {});
    assert.equal(free.status, 200);
    const paid = await W.handle(req('https://api.test/here/geocode?q=a'), makeEnv({ RATE: undefined }), {});
    assert.equal(paid.status, 503);
  });

  test('HERE lookups stop at the daily ceiling for everyone together; cached answers do not count', async () => {
    stubFetch();
    const env = makeEnv({ HERE_DAILY_CAP: '2' });
    assert.equal((await W.handle(req('https://api.test/here/geocode?q=a'), env, {})).status, 200);
    assert.equal((await W.handle(req('https://api.test/here/geocode?q=a'), env, {})).status, 200, 'cached');
    assert.equal((await W.handle(req('https://api.test/here/geocode?q=b'), env, {})).status, 200);
    assert.equal((await W.handle(req('https://api.test/here/geocode?q=c'), env, {})).status, 429);
  });

  test('dailyAllowance: per person and for everyone', async () => {
    const env = makeEnv();
    const now = Date.now();
    assert.equal((await W.dailyAllowance(env, 'x', now, 'ai', 2, 3)).ok, true);
    assert.equal((await W.dailyAllowance(env, 'x', now, 'ai', 2, 3)).ok, true);
    assert.equal((await W.dailyAllowance(env, 'x', now, 'ai', 2, 3)).scope, 'person');
    assert.equal((await W.dailyAllowance(env, 'y', now, 'ai', 2, 3)).ok, true);
    assert.equal((await W.dailyAllowance(env, 'z', now, 'ai', 2, 3)).scope, 'all');
    assert.equal((await W.dailyAllowance(makeEnv({ RATE: undefined }), 'x', now, 'ai', 2, 3)).scope, 'unconfigured');
  });
});

describe('upstream manners and caching', () => {
  test('Nominatim gets the User-Agent its policy requires', async () => {
    const calls = stubFetch({ body: '[]' });
    await W.handle(req('https://api.test/osm/search?q=Πάτρα'), makeEnv(), {});
    assert.equal(calls.length, 1);
    assert.match(calls[0].opts.headers['User-Agent'], /RoutePal/,
      'a browser cannot set this header at all, which is why it belongs here');
  });

  test('a long Greek address still works: cache keys stay under the 512-byte KV limit', async () => {
    const env = makeEnv();
    const strict = (kv) => ({ ...kv, async get(k) { if (Buffer.byteLength(k) > 512) throw new Error('KV key too long'); return kv.get(k); },
      async put(k, v, o) { if (Buffer.byteLength(k) > 512) throw new Error('KV key too long'); return kv.put(k, v, o); } });
    env.CACHE = strict(env.CACHE); env.RATE = strict(env.RATE);
    stubFetch({ body: '[]' });
    const q = encodeURIComponent('Λεωφόρος Βασιλίσσης Σοφίας 125, Αμπελόκηποι, Αθήνα, Ελλάδα, '.repeat(4).slice(0, 280));
    for (const p of ['osm/search', 'here/geocode']) {
      const r = await W.handle(req(`https://api.test/${p}?q=${q}`), env, {});
      assert.equal(r.status, 200, p);
    }
  });

  test('a made-up language header is not passed to Nominatim', async () => {
    const calls = stubFetch({ body: '[]' });
    await W.handle(req('https://api.test/osm/search?q=x&lang=' + encodeURIComponent('el;q=1, xx'.repeat(30))), makeEnv(), {});
    assert.equal(calls[0].opts.headers['Accept-Language'], 'el');
  });

  test('a repeated lookup is answered from cache', async () => {
    const env = makeEnv();
    const calls = stubFetch({ body: '[{"lat":1,"lon":2}]' });
    const first = await W.handle(req('https://api.test/osm/search?q=Πάτρα'), env, {});
    const second = await W.handle(req('https://api.test/osm/search?q=Πάτρα'), env, {});
    assert.equal(first.headers.get('X-Cache'), 'miss');
    assert.equal(second.headers.get('X-Cache'), 'hit');
    assert.equal(calls.length, 1, 'the second must not reach Nominatim');
    assert.equal(await second.text(), '[{"lat":1,"lon":2}]');
  });

  test('a failure is never cached', async () => {
    // A cached error is served long after the upstream recovered, and the user
    // sees a permanent fault that no longer exists.
    const env = makeEnv();
    let calls = stubFetch({ status: 500, body: 'upstream down' });
    await W.handle(req('https://api.test/osm/search?q=Χ'), env, {});
    calls = stubFetch({ status: 200, body: '[{"lat":3,"lon":4}]' });
    const res = await W.handle(req('https://api.test/osm/search?q=Χ'), env, {});
    assert.equal(res.headers.get('X-Cache'), 'miss', 'it must try again');
    assert.equal(await res.text(), '[{"lat":3,"lon":4}]');
  });

  test('every answer carries the hardening headers, errors and refusals too', async () => {
    for (const url of ['https://api.test/health', 'https://api.test/nope', 'https://api.test/here/geocode?q=x']) {
      const res = await W.handle(new Request(url, { headers: { Origin: 'https://evil.example' } }), makeEnv(), {});
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', url);
      assert.equal(res.headers.get('cache-control'), 'no-store', url);
      assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/, url);
      assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/, url);
    }
  });

  test('health needs no origin and reveals nothing', async () => {
    const res = await W.handle(new Request('https://api.test/health'), makeEnv(), {});
    assert.equal(res.status, 200);
    const body = await res.json();
    // Only what is switched on, as yes/no — never a key, never a value.
    assert.deepEqual(Object.keys(body), ['ok', 'here', 'google', 'sync', 'accounts']);
    assert.ok(Object.values(body).every(v => typeof v === 'boolean'));
  });
});

describe('creating a space has its own, much tighter budget', () => {
  // Creating is nothing like a lookup: it leaves a row behind. Under the
  // general allowance alone one address could create 2000 spaces a day and
  // fill the database with rows nobody will ever read.
  const create = () => new Request('https://api.test/sync/create', {
    method: 'POST', body: JSON.stringify({ spaceId: 'abcdefgh1234',
      authHash: 'a'.repeat(64), deviceId: 'dev1' }),
    headers: { Origin: ORIGIN, 'CF-Connecting-IP': '9.9.9.9', 'Content-Type': 'application/json' },
  });

  function envWithDb() {
    const env = makeEnv();
    const counters = new Map();   // the limits' counters (counter.js)
    env.DB = { prepare(sql) { let args = [];
      const api = { bind(...a) { args = a; return api; }, async first() {
          if (/^INSERT INTO counters/.test(sql.trim())) { const [k, exp] = args; counters.set(k, (counters.get(k) || 0) + 1); void exp; return { n: counters.get(k) }; }
          return null; },
        async run() { return { success: true }; } };
      return api; } };
    return env;
  }

  test('runs out long before the general allowance does', async () => {
    const env = envWithDb();
    stubFetch();
    let last;
    for (let i = 0; i < W.LIMITS.createsPerDay + 1; i++) last = await W.handle(create(), env, {});
    assert.equal(last.status, 429);
    const body = await last.json();
    assert.equal(body.scope, 'creates');
    assert.ok(W.LIMITS.createsPerDay < W.LIMITS.perDay / 10,
      'the create budget must be far smaller, or it is not a budget');
  });

  test('and does not eat the allowance for ordinary lookups', async () => {
    const env = envWithDb();
    stubFetch();
    for (let i = 0; i < W.LIMITS.createsPerDay + 1; i++) await W.handle(create(), env, {});
    const lookup = await W.handle(new Request('https://api.test/here/geocode?q=a',
      { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '9.9.9.9' } }), env, {});
    assert.equal(lookup.status, 200, 'someone who created spaces can still use the app');
  });
});

describe('Discover goes through the proxy like autosuggest', () => {
  test('the discover endpoint and its parameters are allowed, and nothing else is passed on', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'index.js'), 'utf8');
    assert.match(src, /discover:\s+'https:\/\/discover\.search\.hereapi\.com\/v1\/discover'/);
    assert.match(src, /discover:\s+\['q', 'at', 'limit', 'lang'\]/);
  });
});

describe('Google geocoding: a hidden key, a monthly allowance, nothing cached', () => {
  const GKEY = 'google-secret-do-not-leak';
  test('the key goes upstream only, and the answer comes back as is', async () => {
    const calls = stubFetch({ body: '{"status":"OK","results":[]}' });
    const res = await W.handle(req('https://api.test/google/geocode?address=Ψαρών%2011&language=el&region=gr'),
      makeEnv({ GOOGLE_API_KEY: GKEY }), {});
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes(GKEY));
    for (const [, v] of res.headers) assert.ok(!String(v).includes(GKEY));
    assert.equal(calls.length, 1);
    const u = new URL(calls[0].url);
    assert.equal(u.hostname, 'maps.googleapis.com');
    assert.equal(u.searchParams.get('key'), GKEY);
    assert.equal(u.searchParams.get('address'), 'Ψαρών 11');
  });

  test('without a key it says so, and calls nobody', async () => {
    const calls = stubFetch();
    const res = await W.handle(req('https://api.test/google/geocode?address=x'), makeEnv(), {});
    assert.equal(res.status, 503);
    assert.equal(calls.length, 0);
  });

  test('a lookup by place_id is allowed, a lookup with nothing is not', async () => {
    stubFetch({ body: '{"status":"OK","results":[]}' });
    const env = makeEnv({ GOOGLE_API_KEY: GKEY });
    assert.equal((await W.handle(req('https://api.test/google/geocode?place_id=ChIJabc'), env, {})).status, 200);
    assert.equal((await W.handle(req('https://api.test/google/geocode?language=el'), env, {})).status, 400);
  });

  test('parameters outside the list never reach Google', async () => {
    const calls = stubFetch({ body: '{}' });
    await W.handle(req('https://api.test/google/geocode?address=x&key=stolen&callback=evil'), makeEnv({ GOOGLE_API_KEY: GKEY }), {});
    const u = new URL(calls[0].url);
    assert.equal(u.searchParams.get('key'), GKEY, 'the caller cannot choose the key');
    assert.equal(u.searchParams.get('callback'), null);
  });

  test('each person has a monthly allowance; beyond it Google is not asked', async () => {
    const env = makeEnv({ GOOGLE_API_KEY: GKEY });
    const calls = stubFetch({ body: '{}' });
    for (let i = 0; i < W.LIMITS.googlePerMonth; i++)
      assert.equal((await W.handle(req('https://api.test/google/geocode?address=x' + i), env, {})).status, 200);
    const over = await W.handle(req('https://api.test/google/geocode?address=y'), env, {});
    assert.equal(over.status, 429);
    assert.equal(calls.length, W.LIMITS.googlePerMonth);
    // A different person still has theirs.
    const other = await W.handle(new Request('https://api.test/google/geocode?address=z',
      { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '9.9.9.9' } }), env, {});
    assert.equal(other.status, 200);
  });

  test('Google answers are never written to the cache', async () => {
    const env = makeEnv({ GOOGLE_API_KEY: GKEY });
    stubFetch({ body: '{"status":"OK"}' });
    await W.handle(req('https://api.test/google/geocode?address=Ψαρών%2011'), env, {});
    for (const k of env.CACHE._store.keys()) assert.ok(!/google|Ψαρών/.test(k), `cached: ${k}`);
  });
});


describe('Google allowances: searches, renewals and everyone together', () => {
  const GKEY = 'g';
  const ask = (env, q, ip = '1.2.3.4') => W.handle(new Request('https://api.test/google/geocode?' + q,
    { headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip } }), env, {});
  test('renewals have their own allowance, so a spent search allowance never drops a position', async () => {
    const env = makeEnv({ GOOGLE_API_KEY: GKEY });
    stubFetch({ body: '{}' });
    for (let i = 0; i < W.LIMITS.googlePerMonth; i++) await ask(env, 'address=a' + i);
    assert.equal((await ask(env, 'address=more')).status, 429);
    assert.equal((await ask(env, 'place_id=P1')).status, 200, 'a renewal still goes through');
  });
  test('renewals stop at their own limit', async () => {
    const env = makeEnv({ GOOGLE_API_KEY: GKEY });
    stubFetch({ body: '{}' });
    // Start one short of the limit (a hundred requests in a minute would hit the per-minute limit first).
    const d = new Date(), month = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    await env.RATE.put(`rl:gr:${await W.ipId(env, "1.2.3.4")}:${month}`, String(W.LIMITS.googleRenewPerMonth - 1));
    assert.equal((await ask(env, 'place_id=P1')).status, 200);
    assert.equal((await ask(env, 'place_id=P2')).status, 429);
  });
  test('everyone together stops at the monthly ceiling, which can be raised', async () => {
    const env = makeEnv({ GOOGLE_API_KEY: GKEY, GOOGLE_MONTHLY_CAP: '5' });
    const calls = stubFetch({ body: '{}' });
    for (let i = 0; i < 5; i++) assert.equal((await ask(env, 'address=x', '10.0.0.' + i)).status, 200);
    assert.equal((await ask(env, 'address=x', '10.0.0.99')).status, 429, 'a new person, but the month is spent');
    assert.equal(calls.length, 5);
  });
  test('the defaults stay under Google\'s free 10,000 a month', () => {
    assert.ok(W.LIMITS.googleMonthlyCap < 10000);
    assert.equal(W.LIMITS.googlePerMonth, 30);
    assert.equal(W.LIMITS.googleRenewPerMonth, 100);
  });
});
