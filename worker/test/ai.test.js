'use strict';
/**
 * The sentence-understanding route, with a stand-in for Claude: what is sent,
 * what is accepted back, and that nothing outside the schema gets through.
 */
const { test, describe, before } = require('node:test');
const assert = require('node:assert');
const path = require('path');

let AI, W;
before(async () => {
  AI = await import(path.join(__dirname, '..', 'src', 'ai.js'));
  W = await import(path.join(__dirname, '..', 'src', 'index.js'));
});

function fakeClient(answer, extra = {}) {
  const calls = [];
  return { calls, beta: { messages: { create: async (p) => { calls.push(p); return { stop_reason: 'end_turn',
    content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer) }], ...extra }; } } } };
}
const GOOD = { intent: 'new_client', name: 'Γιώργος Κολυμπήτρας', address: 'Αρέθα 12, Πάτρα', phone: '',
  minutes_per_lesson: 60, lessons_per_week: 2, flexible_total_minutes: 0, subject: '',
  cannot: [{ days: [5], start: '16:00', end: '18:00' }, { days: [4], start: '15:00', end: '21:00' }, { days: [6], start: '', end: '' }] };

describe('what is sent to Claude', () => {
  test('the sentence, the date and the working hours; no client list; structured output; fallbacks on', () => {
    const p = AI.buildParams('Πάμε να βάλουμε τον Γιώργο', { today: '2026-11-13', dayHours: { 1: { start: '14:00', end: '22:00' } }, clients: ['Ζαχαρούλα Θεοχάρη'] });
    assert.equal(p.model, 'claude-opus-5-5');
    assert.equal(p.output_config.format.type, 'json_schema');
    assert.equal(p.output_config.effort, 'low');
    assert.equal(p.fallbacks, 'default');
    assert.deepStrictEqual(p.betas, ['server-side-fallback-2026-07-01']);
    const said = p.messages[0].content;
    assert.match(said, /1: 14:00–22:00/); assert.match(said, /2026-11-13/); assert.match(said, /Πάμε να βάλουμε τον Γιώργο/);
    assert.ok(!/Ζαχαρούλα/.test(JSON.stringify(p)), 'the client list is never sent');
    assert.ok(!('thinking' in p), 'thinking is not configured on this model');
  });
});

describe('what comes back', () => {
  test('a good answer passes through', async () => {
    const out = await AI.understand(fakeClient(GOOD), { text: 'x' });
    assert.equal(out.status, 200);
    assert.equal(out.body.cannot.length, 3);
    assert.equal(out.body.name, 'Γιώργος Κολυμπήτρας');
  });
  test('comments come back as notes, cut to 500 characters; the instructions ask for them', async () => {
    const out = (await AI.understand(fakeClient({ ...GOOD, notes: 'έχει σκύλο, κουδούνι 3ος' }), { text: 'x' })).body;
    assert.equal(out.notes, 'έχει σκύλο, κουδούνι 3ος');
    assert.equal((await AI.understand(fakeClient({ ...GOOD, notes: 'α'.repeat(900) }), { text: 'x' })).body.notes.length, 500);
    assert.ok(AI.SCHEMA.required.includes('notes'));
    assert.match(JSON.stringify(AI.buildParams('x', {})), /notes: everything else/);
  });
  test('anything out of range or shape is dropped, not trusted', async () => {
    const bad = { ...GOOD, intent: 'delete_everything', lessons_per_week: 99, minutes_per_lesson: -5, phone: '69 41<script>',
      cannot: [{ days: [9, 2], start: '25:00', end: '18:00' }, { days: [], start: '10:00', end: '11:00' }] };
    const out = (await AI.understand(fakeClient(bad), { text: 'x' })).body;
    assert.equal(out.intent, 'not_about_a_client');
    assert.equal(out.lessons_per_week, 0); assert.equal(out.minutes_per_lesson, 0);
    assert.equal(out.phone, '6941');
    assert.deepStrictEqual(out.cannot, [{ days: [2], start: '', end: '' }]);
  });
  test('a refusal, a cut-off or an unreadable answer is an error, never a guess', async () => {
    assert.equal((await AI.understand(fakeClient(GOOD, { stop_reason: 'refusal' }), { text: 'x' })).status, 422);
    assert.equal((await AI.understand(fakeClient(GOOD, { stop_reason: 'max_tokens' }), { text: 'x' })).status, 502);
    assert.equal((await AI.understand(fakeClient('not json'), { text: 'x' })).status, 502);
  });
  test('an empty or overlong sentence is refused before anything is sent', async () => {
    const c = fakeClient(GOOD);
    assert.equal((await AI.understand(c, { text: '' })).status, 400);
    assert.equal((await AI.understand(c, { text: 'x'.repeat(700) })).status, 413);
    assert.equal(c.calls.length, 0);
  });
});

describe('through the Worker', () => {
  const ORIGIN = 'https://pangeo57-debug.github.io';
  const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
  test('without a key the route does not work; with one it answers', async () => {
    const req = () => new Request('https://api.example/ai/client', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Πάμε να βάλουμε τον Γιώργο', context: { today: '2026-11-13' } }) });
    const off = await W.handle(req(), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv() });
    assert.equal(off.status, 503);
    const on = await W.handle(req(), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), ANTHROPIC_API_KEY: 'k', _aiClient: fakeClient(GOOD) });
    assert.equal(on.status, 200);
    assert.equal((await on.json()).name, 'Γιώργος Κολυμπήτρας');
  });
  test('the paid model stops at the daily allowance, per person and for everyone', async () => {
    const req = (ip) => new Request('https://api.example/ai/client', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ text: 'Πάμε να βάλουμε τον Γιώργο', context: { today: '2026-11-13' } }) });
    const env = { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), ANTHROPIC_API_KEY: 'k', _aiClient: fakeClient(GOOD), AI_PER_DAY: '1', AI_DAILY_CAP: '2' };
    assert.equal((await W.handle(req('1.1.1.1'), env)).status, 200);
    assert.equal((await W.handle(req('1.1.1.1'), env)).status, 429, 'one each');
    assert.equal((await W.handle(req('2.2.2.2'), env)).status, 200);
    assert.equal((await W.handle(req('3.3.3.3'), env)).status, 429, 'two for everyone');
  });
});

describe('a local model through Ollama, chosen by one setting', () => {
  const ORIGIN = 'https://pangeo57-debug.github.io';
  const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
  const OLL = { AI_PROVIDER: 'ollama', OLLAMA_URL: 'https://llm.example/', OLLAMA_MODEL: 'qwen2.5:7b' };
  function fakeFetch(reply, status = 200) {
    const calls = [];
    const f = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) });
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify({ message: { role: 'assistant', content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }), { status }); };
    f.calls = calls; return f;
  }
  test('which provider: the setting decides, and a half-set one is off', () => {
    assert.equal(AI.provider({ ANTHROPIC_API_KEY: 'k' }), 'claude');
    assert.equal(AI.provider({ AI_PROVIDER: 'ollama', ANTHROPIC_API_KEY: 'k', OLLAMA_URL: 'u', OLLAMA_MODEL: 'm' }), 'ollama');
    assert.equal(AI.provider({ AI_PROVIDER: 'ollama', OLLAMA_URL: 'u' }), null, 'no model named');
    assert.equal(AI.provider({ AI_PROVIDER: 'claude' }), null, 'no key');
    assert.equal(AI.provider({ AI_PROVIDER: 'something' , ANTHROPIC_API_KEY: 'k' }), null);
    assert.equal(AI.provider({}), null);
  });
  test('the same instructions and schema as Claude get, nothing more', async () => {
    const f = fakeFetch(GOOD);
    const out = await AI.understandOllama(f, { ...OLL, OLLAMA_TOKEN: 't' }, { text: 'Πάμε να βάλουμε τον Γιώργο', context: { today: '2026-11-13', clients: ['Ζαχαρούλα'] } });
    assert.equal(out.status, 200); assert.equal(out.body.cannot.length, 3);
    const c = f.calls[0];
    assert.equal(c.url, 'https://llm.example/api/chat');
    assert.equal(c.init.headers.Authorization, 'Bearer t');
    assert.deepStrictEqual(c.body.format, AI.SCHEMA);
    assert.equal(c.body.stream, false); assert.equal(c.body.model, 'qwen2.5:7b');
    assert.equal(c.body.messages[0].content, AI.buildParams('x', {}).system);
    assert.match(c.body.messages[1].content, /2026-11-13/);
    assert.ok(!/Ζαχαρούλα/.test(JSON.stringify(c.body)), 'the client list is never sent');
  });
  test('its answer is cleaned the same way; silence, errors and junk are errors', async () => {
    const bad = (await AI.understandOllama(fakeFetch({ ...GOOD, lessons_per_week: 99, intent: 'x' }), OLL, { text: 'x' })).body;
    assert.equal(bad.lessons_per_week, 0); assert.equal(bad.intent, 'not_about_a_client');
    assert.equal((await AI.understandOllama(fakeFetch(new Error('down')), OLL, { text: 'x' })).status, 504);
    assert.equal((await AI.understandOllama(fakeFetch(GOOD, 500), OLL, { text: 'x' })).status, 502);
    assert.equal((await AI.understandOllama(fakeFetch('not json'), OLL, { text: 'x' })).status, 502);
    const f = fakeFetch(GOOD);
    assert.equal((await AI.understandOllama(f, OLL, { text: '' })).status, 400);
    assert.equal(f.calls.length, 0);
  });
  test('through the Worker: no key needed, Claude never called', async () => {
    const f = fakeFetch(GOOD);
    const claude = fakeClient(GOOD);
    const res = await W.handle(new Request('https://api.example/ai/client', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Πάμε να βάλουμε τον Γιώργο' }) }),
      { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), ...OLL, ANTHROPIC_API_KEY: 'k', _aiClient: claude, _fetch: f });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).name, 'Γιώργος Κολυμπήτρας');
    assert.equal(f.calls.length, 1); assert.equal(claude.calls.length, 0);
  });
});

describe('notes from a photo', () => {
  const ORIGIN = 'https://pangeo57-debug.github.io';
  const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
  const IMG = 'data:image/jpeg;base64,' + 'A'.repeat(200);
  const fakeAi = (answer) => { const calls = []; return { calls, run: async (model, p) => { calls.push({ model, p }); return answer; } }; };
  const post = (body, ip = '1.1.1.1', raw) => new Request('https://api.example/ai/notes', { method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: raw || JSON.stringify(body) });

  test('the model reads the photo; the answer becomes trimmed lines, bounded', async () => {
    const ai = fakeAi({ response: 'Στέφανος: Δευτέρα μετά τις 5\n\n  Μαρία   Ερμού 45  \n' + 'x'.repeat(500) });
    const res = await W.handle(post({ image: IMG }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: ai });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.deepStrictEqual(out.lines.slice(0, 2), ['Στέφανος: Δευτέρα μετά τις 5', 'Μαρία Ερμού 45']);
    assert.equal(out.lines[2].length, 300);
    assert.equal(ai.calls[0].model, AI.NOTES_MODEL);
    assert.equal(ai.calls[0].p.messages[0].content[1].image_url.url, IMG);
    assert.ok(!/llama/i.test(AI.NOTES_MODEL), 'Llama 3.2 Vision excludes people in the EU');
  });
  test('only a real image, within the size, from an allowed origin; no AI binding means not configured', async () => {
    const env = () => ({ ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: fakeAi({ response: 'x' }) });
    assert.equal((await W.handle(post({ image: 'data:text/html;base64,AAAA' }), env())).status, 400);
    assert.equal((await W.handle(post({ image: 'hello' }), env())).status, 400);
    assert.equal((await W.handle(post({ image: 'data:image/jpeg;base64,' + 'A'.repeat(1_700_000) }), env())).status, 413);
    assert.equal((await W.handle(post(null, '1.1.1.1', 'not json'), env())).status, 400);
    assert.equal((await W.handle(post({ image: IMG }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv() })).status, 503);
    const bad = new Request('https://api.example/ai/notes', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ image: IMG }) });
    assert.notEqual((await W.handle(bad, env())).status, 200);
  });
  test('a model failure is an error, never made-up lines; and the daily allowance stops it', async () => {
    const boom = { run: async () => { throw new Error('x'); } };
    assert.equal((await W.handle(post({ image: IMG }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: boom })).status, 502);
    const env = { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: fakeAi({ response: 'a' }), NOTES_PER_DAY: '1', NOTES_DAILY_CAP: '2' };
    assert.equal((await W.handle(post({ image: IMG }, '1.1.1.1'), env)).status, 200);
    assert.equal((await W.handle(post({ image: IMG }, '1.1.1.1'), env)).status, 429, 'one each');
    assert.equal((await W.handle(post({ image: IMG }, '2.2.2.2'), env)).status, 200);
    assert.equal((await W.handle(post({ image: IMG }, '3.3.3.3'), env)).status, 429, 'two for everyone');
  });
});

describe('speech to text', () => {
  const ORIGIN = 'https://pangeo57-debug.github.io';
  const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
  const AUD = 'AAAA'.repeat(100);
  const fakeAi = (answer) => { const calls = []; return { calls, run: async (model, p) => { calls.push({ model, p }); return answer; } }; };
  const post = (body, ip = '1.1.1.1', raw) => new Request('https://api.example/ai/voice', { method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: raw || JSON.stringify(body) });
  test('the whole recording is written out, in the language of the app', async () => {
    const ai = fakeAi({ text: '  Κώστας Βαλουξής   Αράτου 55 ' });
    const res = await W.handle(post({ audio: AUD, lang: 'el' }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: ai });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).text, 'Κώστας Βαλουξής Αράτου 55');
    assert.equal(ai.calls[0].model, AI.VOICE_MODEL);
    assert.deepStrictEqual(ai.calls[0].p, { audio: AUD, task: 'transcribe', language: 'el', vad_filter: true });
    await W.handle(post({ audio: AUD, lang: 'xx' }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: ai });
    assert.equal(ai.calls[1].p.language, 'el');
  });
  test('only base64 audio within the size; failures are errors; the daily allowance stops it', async () => {
    const env = () => ({ ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: fakeAi({ text: 'x' }) });
    assert.equal((await W.handle(post({ audio: '<script>' }), env())).status, 400);
    assert.equal((await W.handle(post({}), env())).status, 400);
    assert.equal((await W.handle(post({ audio: 'A'.repeat(10_000_004) }), env())).status, 413);
    assert.equal((await W.handle(post({ audio: AUD }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv() })).status, 503);
    assert.equal((await W.handle(post({ audio: AUD }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: { run: async () => { throw new Error('x'); } } })).status, 502);
    assert.equal((await W.handle(post({ audio: AUD }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: fakeAi({}) })).status, 502);
    const e = { ...env(), VOICE_PER_DAY: '1', VOICE_DAILY_CAP: '5' };
    assert.equal((await W.handle(post({ audio: AUD }), e)).status, 200);
    assert.equal((await W.handle(post({ audio: AUD }), e)).status, 429);
  });
});

describe('a spoken message about the day', () => {
  const ORIGIN = 'https://pangeo57-debug.github.io';
  const kv = () => { const m = new Map(); return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } }; };
  const fakeAi = (answer) => { const calls = []; return { calls, run: async (model, p) => { calls.push({ model, p }); return answer; } }; };
  const post = (body, ip = '1.1.1.1') => new Request('https://api.example/ai/day', { method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) });
  const env = (ai) => ({ ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv(), _ai: ai });

  test('one message becomes its errands, cleaned and bounded; pauses do not cut it', async () => {
    const ai = fakeAi({ response: JSON.stringify({ items: [
      { title: 'Φαρμακείο', place: 'Ερμού 12, Αθήνα', start: '10:00', duration_min: 0, date: '' },
      { title: 'Εφορία', place: '', start: '25:00', duration_min: 9999, date: 'αύριο' },
      { title: '', place: 'x', start: '', duration_min: 0, date: '' } ] }) });
    const res = await W.handle(post({ text: 'πάω στο φαρμακείο στην Ερμού 12 στις 10 εεε μετά στην εφορία', context: { today: '2026-12-17' } }), env(ai));
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.items.length, 2, 'an item with no title is dropped');
    assert.deepStrictEqual(out.items[0], { title: 'Φαρμακείο', place: 'Ερμού 12, Αθήνα', start: '10:00', duration_min: 0, date: '' });
    assert.deepStrictEqual(out.items[1], { title: 'Εφορία', place: '', start: '', duration_min: 0, date: '' }, 'bad time, length and date are dropped');
    assert.match(ai.calls[0].p.messages[1].content, /Today: 2026-12-17/);
  });
  test('text required, not too long, an allowed origin, a model that fails is an error, a daily limit', async () => {
    assert.equal((await W.handle(post({ text: '  ' }), env(fakeAi({})))).status, 400);
    assert.equal((await W.handle(post({ text: 'x'.repeat(3001) }), env(fakeAi({})))).status, 413);
    assert.equal((await W.handle(post({ text: 'a' }), { ALLOWED_ORIGINS: ORIGIN, RATE: kv(), CACHE: kv() })).status, 503);
    assert.equal((await W.handle(post({ text: 'a' }), env({ run: async () => { throw new Error('x'); } }))).status, 502);
    const e = { ...env(fakeAi({ response: '{"items":[]}' })), AI_PER_DAY: '1', AI_DAILY_CAP: '5' };
    assert.equal((await W.handle(post({ text: 'a' }), e)).status, 200);
    assert.equal((await W.handle(post({ text: 'a' }), e)).status, 429);
  });
});
