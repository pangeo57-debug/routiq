/**
 * Understanding a sentence about a client, with Claude or a local model.
 *
 * One setting chooses who reads it: AI_PROVIDER = "claude" (the default
 * when ANTHROPIC_API_KEY is set) or "ollama" (a model on your own server,
 * OLLAMA_URL and OLLAMA_MODEL, OLLAMA_TOKEN if it sits behind a proxy that
 * wants one). Both get the same instructions and the same schema, and both
 * answers go through the same clean().
 *
 * The app reads most sentences itself, by rules, on the phone. What its rules
 * cannot read comes here — only when the person has switched it on — and
 * goes back as structured data that the app shows as "understood: …" with
 * Correct / Fix / Cancel. Nothing is saved from here, and nothing is kept.
 *
 * What is sent: the sentence, today's date, the working hours (so "5" can be
 * read as 17:00), the language. Not the client list: matching a name to a
 * client is done on the phone.
 */

export const MODEL = 'claude-opus-5-5';
export const MAX_TEXT = 600;

const DAYS = { type: 'array', items: { type: 'integer', enum: [1, 2, 3, 4, 5, 6, 7] } };
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'name', 'address', 'phone', 'minutes_per_lesson', 'lessons_per_week',
    'flexible_total_minutes', 'subject', 'can_days', 'cannot', 'price_cents', 'window_start', 'window_end', 'notes'],
  properties: {
    intent: { type: 'string', enum: ['new_client', 'update_client', 'not_about_a_client'] },
    name: { type: 'string' },
    address: { type: 'string' },
    phone: { type: 'string' },
    minutes_per_lesson: { type: 'integer' },
    lessons_per_week: { type: 'integer' },
    flexible_total_minutes: { type: 'integer' },
    subject: { type: 'string' },
    price_cents: { type: 'integer' },
    window_start: { type: 'string' },
    window_end: { type: 'string' },
    notes: { type: 'string' },
    can_days: DAYS,
    cannot: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['days', 'start', 'end'],
        properties: { days: DAYS, start: { type: 'string' }, end: { type: 'string' } },
      },
    },
  },
};

const SYSTEM = `You read one sentence that a self-employed professional (a tutor, a physiotherapist, a trainer, a cleaner, a technician) says or types into their scheduling app about a client, usually in Greek, often spoken and transcribed, informal and imperfect. Return what it says as the JSON schema requires.

- intent: "new_client" when they add someone ("πάμε να βάλουμε…", "νέος πελάτης…", a name with an address and lesson details); "update_client" when they change someone already known ("ο Γιώργος δεν μπορεί πια Τρίτη", "η Μαρία θέλει 2 φορές"); "not_about_a_client" for errands, reminders or anything else.
- name: the client's name in the nominative, as it would be written on a contact card ("τον Γιώργο Κολυμπήτρα" → "Γιώργος Κολυμπήτρας"). Empty if none.
- address: street, number and town as said, ready for a map search; numbers in digits ("πενήντα δύο" → 52). Empty if none.
- phone: digits only, empty if none.
- minutes_per_lesson: the length of one session in minutes; 0 if not said.
- lessons_per_week: sessions a week; 0 if not said. "2 ώρες ξεχωριστές / χωριστά" means 2 sessions of 60 minutes. "2 ώρες μαζί" means 1 session of 120.
- flexible_total_minutes: only when they say the weekly time may be split however fits ("σπαστά", "μαζί ή σπαστά", "όπως βγει"): the total minutes a week; otherwise 0.
- subject: the lesson or service if named, else empty.
- price_cents: the price of ONE session in euro cents ("25 ευρώ" → 2500, "22,50" → 2250); 0 if not said. If they give a monthly or weekly amount, 0.
- window_start, window_end: when the client is available at all, as 24-hour "HH:MM", only when they say a range for every day ("μόνο απογεύματα" → 13:00–20:00, "από 5 έως 8" → 17:00–20:00, "μόνο πρωί" → 08:00–13:00); empty otherwise. Days or hours they cannot go to "cannot", not here.
- can_days: the weekdays they say the client CAN do, when they name them ("μπορεί Δευτέρα και Τετάρτη", "μόνο Τρίτες", "έρχεται Τρίτη και Πέμπτη"); empty if they name none. Days the client cannot do go to "cannot", never here.
- notes: everything else they say about the client that no other field holds, in their own words, joined with commas: comments, remarks, reminders ("έχει σκύλο", "κουδούνι Παπαδόπουλος, 3ος όροφος", "η μαμά πληρώνει στο τέλος του μήνα", "θέλει βοήθεια στα κλάσματα"), also anything after "σημείωση" or "σχόλιο". Never repeat what went into another field. Empty if nothing else was said.
- cannot: every time they say the client cannot do, each with weekdays (1 Monday … 7 Sunday) and 24-hour "HH:MM" start and end, or empty start and end for the whole day. Keep all of them, also when "δεν μπορεί" is said only once for several days. Hours said without morning or afternoon belong to the working hours given below: someone working 14:00–22:00 who says "5 με 7" means 17:00–19:00. "Το πρωί" is 08:00–13:00, "το απόγευμα" 13:00–20:00, "το βράδυ" 19:00–23:00 unless they give hours.

Weekdays: Δευτέρα=1, Τρίτη=2, Τετάρτη=3, Πέμπτη=4, Παρασκευή=5, Σάββατο=6, Κυριακή=7 (Monday=1 … Sunday=7).
Write names and addresses in the language and alphabet they were said in (Greek in Greek letters), never transliterated; the name always in the nominative ("τον Νίκο" → "Νίκος", "τη Ρένα" → "Ρένα", "τον Άρη" → "Άρης").
Do not invent anything that was not said: leave it empty or 0.`;

/** What the model is told about the sentence: it, the date, the working hours. */
function userText(text, ctx) {
  const hours = Object.entries((ctx && ctx.dayHours) || {})
    .filter(([d, h]) => /^[1-7]$/.test(d) && h && /^\d{2}:\d{2}$/.test(h.start) && /^\d{2}:\d{2}$/.test(h.end))
    .map(([d, h]) => `${d}: ${h.start}–${h.end}`).join(', ');
  const today = ctx && /^\d{4}-\d{2}-\d{2}$/.test(ctx.today) ? ctx.today : '';
  return `Working hours by weekday: ${hours || 'not set'}.\nToday: ${today || 'unknown'}.\nSentence: ${text}`;
}

/** The request to Claude: the sentence, and only what is needed to read times and dates. */
export function buildParams(text, ctx) {
  return {
    model: MODEL,
    max_tokens: 2000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: userText(text, ctx) }],
  };
}

/** The same request for Ollama's /api/chat: the schema goes in `format`. */
export function ollamaParams(text, ctx, model) {
  return {
    model,
    stream: false,
    format: SCHEMA,
    options: { temperature: 0 },
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText(text, ctx) }],
  };
}

/** Which provider the Worker's settings choose, or null when none is set up. */
export function provider(env) {
  const p = String((env && env.AI_PROVIDER) || '').trim().toLowerCase();
  if (p === 'ollama') return env.OLLAMA_URL && env.OLLAMA_MODEL ? 'ollama' : null;
  if (p === 'workers-ai') return env.AI ? 'workers-ai' : null;
  if (p === 'claude') return env && env.ANTHROPIC_API_KEY ? 'claude' : null;
  // Nothing chosen: Claude when its key is there, else Cloudflare's own
  // models (free daily allowance, no key), else none.
  if (p === '') return env && env.ANTHROPIC_API_KEY ? 'claude' : (env && env.AI ? 'workers-ai' : null);
  return null;
}

/** Cloudflare Workers AI: the model runs in Cloudflare, no key, a free daily allowance. */
export const WORKERS_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export function workersAiParams(text, ctx) {
  return {
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText(text, ctx) }],
    response_format: { type: 'json_schema', json_schema: SCHEMA },
    temperature: 0,
    max_tokens: 800,
  };
}
export async function understandWorkersAi(ai, env, body) {
  const { text, error } = sentence(body);
  if (error) return error;
  let res;
  try { res = await ai.run((env && env.WORKERS_AI_MODEL) || WORKERS_AI_MODEL, workersAiParams(text, body.context)); }
  catch { return { status: 502, error: 'model error' }; }
  let parsed = res && res.response;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return { status: 502, error: 'unreadable answer' }; } }
  if (!parsed || typeof parsed !== 'object') return { status: 502, error: 'no answer' };
  return { status: 200, body: clean(parsed) };
}

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Only what the schema allows, in range; the app re-checks everything again. */
export function clean(x) {
  const s = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const i = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : 0);
  const cannot = (Array.isArray(x && x.cannot) ? x.cannot : []).slice(0, 14).map(c => {
    const days = [...new Set((Array.isArray(c && c.days) ? c.days : []).filter(d => Number.isInteger(d) && d >= 1 && d <= 7))];
    let start = HM.test(c && c.start) ? c.start : '', end = HM.test(c && c.end) ? c.end : '';
    if (!start || !end || end <= start) { start = ''; end = ''; }
    return { days, start, end };
  }).filter(c => c.days.length);
  return {
    intent: ['new_client', 'update_client', 'not_about_a_client'].includes(x && x.intent) ? x.intent : 'not_about_a_client',
    name: s(x && x.name, 80), address: s(x && x.address, 160), phone: s(x && x.phone, 20).replace(/[^\d+]/g, ''),
    minutes_per_lesson: i(x && x.minutes_per_lesson, 15, 480), lessons_per_week: i(x && x.lessons_per_week, 1, 14),
    flexible_total_minutes: i(x && x.flexible_total_minutes, 15, 2400), subject: s(x && x.subject, 60), cannot,
    can_days: [...new Set((Array.isArray(x && x.can_days) ? x.can_days : []).filter(d => Number.isInteger(d) && d >= 1 && d <= 7))].sort(),
    price_cents: i(x && x.price_cents, 1, 100000), notes: s(x && x.notes, 500),
    ...(() => { const a = HM.test(x && x.window_start) ? x.window_start : '', b = HM.test(x && x.window_end) ? x.window_end : '';
      return a && b && b > a ? { window_start: a, window_end: b } : { window_start: '', window_end: '' }; })(),
  };
}

function sentence(body) {
  const text = body && typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return { error: { status: 400, error: 'text required' } };
  if (text.length > MAX_TEXT) return { error: { status: 413, error: 'text too long' } };
  return { text };
}

export async function understand(client, body) {
  const { text, error } = sentence(body);
  if (error) return error;
  const response = await client.beta.messages.create(buildParams(text, body.context));
  if (response.stop_reason === 'refusal') return { status: 422, error: 'declined' };
  if (response.stop_reason === 'max_tokens') return { status: 502, error: 'incomplete' };
  const block = (response.content || []).find(b => b.type === 'text');
  if (!block) return { status: 502, error: 'no answer' };
  let parsed;
  try { parsed = JSON.parse(block.text); } catch { return { status: 502, error: 'unreadable answer' }; }
  return { status: 200, body: clean(parsed) };
}

/**
 * The same, from a model on your own server through Ollama. `fetchFn` is the
 * Worker's fetch (a stand-in in the tests). A slow or absent server is an
 * error, never a guess: the app then keeps what its rules understood.
 */
export async function understandOllama(fetchFn, env, body) {
  const { text, error } = sentence(body);
  if (error) return error;
  const url = String(env.OLLAMA_URL).replace(/\/+$/, '') + '/api/chat';
  const headers = { 'Content-Type': 'application/json' };
  if (env.OLLAMA_TOKEN) headers.Authorization = 'Bearer ' + env.OLLAMA_TOKEN;
  let res;
  try {
    res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(ollamaParams(text, body.context, env.OLLAMA_MODEL)),
      signal: AbortSignal.timeout(Number(env.OLLAMA_TIMEOUT_MS) || 30000) });
  } catch { return { status: 504, error: 'local model did not answer' }; }
  if (!res.ok) return { status: 502, error: 'local model error ' + res.status };
  let parsed;
  try { const data = await res.json(); parsed = JSON.parse(data && data.message && data.message.content); }
  catch { return { status: 502, error: 'unreadable answer' }; }
  return { status: 200, body: clean(parsed) };
}

// ---------------------------------------------------------------------------
// Notes from a photo: Cloudflare's vision model reads the page and returns the
// text, one line per note. It does NOT decide anything: the app shows each line
// and the person applies it (through the same "understood: … Correct / Fix /
// Cancel" step as a typed sentence). Mistral Small 3.1 is Apache-2.0; Llama 3.2
// Vision is not used because its licence excludes people in the EU.
// ---------------------------------------------------------------------------
export const NOTES_MODEL = '@cf/mistralai/mistral-small-3.1-24b-instruct';
export const NOTES_IMAGE_MAX = 1_600_000;      // characters of the data URL (~1.2 MB)
const NOTES_PROMPT = 'Read all the text in this photo of handwritten or printed notes. ' +
  'Write it out exactly as written, one note per line, in the language it is written in. ' +
  'Do not translate, explain, summarise or add anything. If there is no readable text, reply with an empty message.';

export function notesParams(image) {
  return {
    messages: [{ role: 'user', content: [
      { type: 'text', text: NOTES_PROMPT },
      { type: 'image_url', image_url: { url: image } },
    ] }],
    max_tokens: 1200,
    temperature: 0,
  };
}

/** Lines of text, trimmed, no empties, bounded. Anything else in the answer is dropped. */
export function cleanLines(text) {
  return String(text || '').split(/\r?\n+/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
    .slice(0, 40).map(l => l.slice(0, 300));
}

export async function readNotes(ai, env, body) {
  const image = body && typeof body.image === 'string' ? body.image : '';
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return { status: 400, error: 'a jpeg, png or webp data URL is required' };
  if (image.length > NOTES_IMAGE_MAX) return { status: 413, error: 'image too large' };
  let res;
  try { res = await ai.run((env && env.NOTES_MODEL) || NOTES_MODEL, notesParams(image)); }
  catch { return { status: 502, error: 'model error' }; }
  const text = res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content));
  if (typeof text !== 'string') return { status: 502, error: 'no answer' };
  return { status: 200, body: { lines: cleanLines(text) } };
}

// ---------------------------------------------------------------------------
// Speech to text: one dictation, recorded on the phone until the person taps
// stop, written out by Whisper (MIT licence) on Cloudflare. Pauses do not end
// it — the whole recording is read. Nothing is stored.
// ---------------------------------------------------------------------------
export const VOICE_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const VOICE_AUDIO_MAX = 10_000_000;     // characters of base64
const VOICE_LANGS = ['el', 'en', 'fr', 'de'];

export function voiceParams(audio, lang) {
  return { audio, task: 'transcribe', language: VOICE_LANGS.includes(lang) ? lang : 'el', vad_filter: true };
}

export async function transcribe(ai, env, body) {
  const audio = body && typeof body.audio === 'string' ? body.audio : '';
  if (!audio || audio.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return { status: 400, error: 'base64 audio is required' };
  if (audio.length > VOICE_AUDIO_MAX) return { status: 413, error: 'audio too long' };
  let res;
  try { res = await ai.run((env && env.VOICE_MODEL) || VOICE_MODEL, voiceParams(audio, body.lang)); }
  catch { return { status: 502, error: 'model error' }; }
  const text = res && typeof res.text === 'string' ? res.text : null;
  if (text == null) return { status: 502, error: 'no answer' };
  return { status: 200, body: { text: text.replace(/\s+/g, ' ').trim().slice(0, 4000) } };
}

// ---------------------------------------------------------------------------
// A spoken message about the day: "to the pharmacy on Ermou at 10, then the
// post office near the square, and coffee at 12" is three errands, not one
// per pause. The model only cuts and reads it; the app shows every item and
// the person can fix it, nothing is saved unseen.
// ---------------------------------------------------------------------------
export const DAY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'place', 'start', 'duration_min', 'date'],
        properties: { title: { type: 'string' }, place: { type: 'string' }, start: { type: 'string' },
          duration_min: { type: 'integer' }, date: { type: 'string' } },
      },
    },
  },
};
const DAY_SYSTEM = `The user message is a list of things a professional wants to do today or on some day: errands, visits, appointments. It is spoken or typed, so it has hesitations ("εεε", "δηλαδή", "ξέρω εγώ") and pauses. Split it into the separate things to do and return them in the order said, as JSON {"items":[...]}. Almost every message has at least one item.
One place or thing is ONE item, however long the wording about it. Pauses and filler words never start a new item. Never cut a street name or an address into pieces. Words like "μετά", "και", "από εκεί", "then" separate items.
Each item: title (what to do, short, in the language said), place (street, number, town as said; "" if none), start ("HH:MM" 24-hour if a time is said, "στις 10" → "10:00", "στις 5 το απόγευμα" → "17:00"; else ""), duration_min (minutes only if said, else 0), date ("YYYY-MM-DD" only if a day is said, relative to Today; else "").
Example. Message: "πάω στο φαρμακείο στην Ερμού 12 στις 10 εεε μετά στην εφορία και καφέ στο κέντρο". Answer: {"items":[{"title":"Φαρμακείο","place":"Ερμού 12","start":"10:00","duration_min":0,"date":""},{"title":"Εφορία","place":"","start":"","duration_min":0,"date":""},{"title":"Καφές","place":"κέντρο","start":"","duration_min":0,"date":""}]}
Do not invent anything that was not said.`;

export function dayParams(text, ctx) {
  const today = ctx && /^\d{4}-\d{2}-\d{2}$/.test(ctx.today) ? ctx.today : '';
  return {
    messages: [{ role: 'system', content: DAY_SYSTEM }, { role: 'user', content: `Today: ${today || 'unknown'}.\nMessage: ${text}` }],
    response_format: { type: 'json_schema', json_schema: DAY_SCHEMA },
    temperature: 0,
    max_tokens: 1200,
  };
}
export function cleanDay(x) {
  const s = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const items = (Array.isArray(x && x.items) ? x.items : []).slice(0, 20).map(it => ({
    title: s(it && it.title, 80), place: s(it && it.place, 160),
    start: HM.test(it && it.start) ? it.start : '',
    duration_min: Number.isInteger(it && it.duration_min) && it.duration_min >= 5 && it.duration_min <= 600 ? it.duration_min : 0,
    date: /^\d{4}-\d{2}-\d{2}$/.test(it && it.date) ? it.date : '',
  })).filter(it => it.title);
  return { items };
}
export async function understandDay(ai, env, body) {
  const text = body && typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return { status: 400, error: 'text required' };
  if (text.length > 3000) return { status: 413, error: 'text too long' };
  let res;
  try { res = await ai.run((env && env.WORKERS_AI_MODEL) || WORKERS_AI_MODEL, dayParams(text, body.context)); }
  catch { return { status: 502, error: 'model error' }; }
  let parsed = res && res.response;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return { status: 502, error: 'unreadable answer' }; } }
  if (!parsed || typeof parsed !== 'object') return { status: 502, error: 'no answer' };
  return { status: 200, body: cleanDay(parsed) };
}
