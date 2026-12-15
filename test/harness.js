'use strict';
/**
 * Test harness for RoutePal.
 *
 * The whole app is one HTML file with an inline <script>, so tests load that
 * script into a Node `vm` sandbox with just enough browser stubbed out to let
 * it evaluate. This deliberately runs the REAL code from routiq.html rather
 * than a copy — if the file changes, the tests see the change.
 *
 * Two things about the app shape that tests must respect:
 *  - Many Scheduler methods read the module-level `state` (state.coords,
 *    state.settings) rather than taking it as an argument. Use setState() to
 *    mutate that same object; replacing it would not be visible to them.
 *  - Every load gets its OWN sandbox, so tests can't leak state into each
 *    other.
 */

const vm = require('vm');
const fs = require('fs');
const path = require('path');

// Overridable so an experiment can load two builds side by side and compare
// them on identical inputs.
const APP_FILE = process.env.ROUTIQ_APP_FILE
  ? path.resolve(process.env.ROUTIQ_APP_FILE)
  : path.join(__dirname, '..', 'routiq.html');

const { assemble } = require('../tools/assemble');
/** The app as one page of text, as it was before it was split into files. */
function appSource() { return assemble(APP_FILE); }

function extractScript() {
  const html = appSource();
  const lines = html.split('\n');
  const out = [];
  let inScript = false;
  for (const line of lines) {
    if (!inScript && /<script>/.test(line)) { inScript = true; continue; }
    if (inScript && /<\/script>/.test(line)) { inScript = false; continue; }
    if (inScript) out.push(line);
  }
  return out.join('\n');
}

/** A DOM element stub permissive enough that render/UI code doesn't throw. */
function stubEl() {
  const el = {
    style: {}, dataset: {}, value: '', textContent: '', innerHTML: '',
    disabled: false, checked: false,
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
    setAttribute() {}, getAttribute() { return null; }, focus() {}, click() {},
    querySelector() { return stubEl(); }, querySelectorAll() { return []; },
    closest() { return null; }, getBoundingClientRect() { return { top:0,left:0,width:0,height:0 }; },
  };
  return el;
}

/**
 * Load a fresh instance of the app.
 * @param {object} opts
 * @param {Function} [opts.fetch] - fetch stub; defaults to always-failing.
 * @returns {{Scheduler, App, Router, Storage, state, storage, setState, ctx}}
 */
function loadApp(opts = {}) {
  const storage = Object.create(null);

  // A seeded Math.random makes a run reproducible, so two builds can be
  // compared on the same starting schedule instead of on different draws.
  // Without this, runMultiAttempt's shuffles dominate any measurement.
  let rngState = opts.seed == null ? null : (opts.seed >>> 0) || 1;
  const seededRandom = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 4294967296;
  };

  const ctx = {
    console: opts.quiet === false ? console : { log(){}, warn(){}, error(){}, info(){} },
    Date, Math, JSON, Object, Array, Map, Set, Promise, Number, String, Boolean,
    RegExp, Error, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
    // The progress bar runs on rAF; browsers have it, so the sandbox must too.
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
    document: {
      getElementById: () => stubEl(),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => stubEl(),
      addEventListener() {},
      body: stubEl(),
      documentElement: { dataset: {}, style: {} },
      head: stubEl(),
    },
    window: {
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      location: { href: 'https://example.test/', reload() {} },
      innerWidth: 390, innerHeight: 844,
    },
    navigator: { userAgent: 'test', serviceWorker: undefined },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
      clear: () => { for (const k in storage) delete storage[k]; },
    },
    fetch: opts.fetch || (async () => ({ ok: false, json: async () => ({}) })),
    // Real WebCrypto and base64: sync encrypts on the device, and a stubbed
    // cipher would prove nothing about whether the real one round-trips.
    crypto: require('node:crypto').webcrypto,
    TextEncoder, TextDecoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Uint8Array, Buffer,
    Notification: undefined,
    // Real URL/URLSearchParams — the app builds navigation deep links with
    // them, and a stub would let a broken link pass. The object-URL helpers
    // ride along as statics, the way they do in a browser.
    URL: Object.assign(
      class extends URL {},
      { createObjectURL: () => 'blob:test', revokeObjectURL() {} }),
    URLSearchParams,
    Blob: function Blob(parts) { this.parts = parts; },
    // The browser's own decompression, for calendar .zip files.
    DecompressionStream: globalThis.DecompressionStream, Response: globalThis.Response,
    L: undefined, // Leaflet absent — map init paths no-op
  };
  // After the defaults above, or the plain `Math` would overwrite the override.
  if(opts.seed != null){
    ctx.Math = Object.create(Math, {
      random: { value: seededRandom, writable: true, configurable: true } });
  }
  ctx.globalThis = ctx;
  ctx.self = ctx;

  vm.createContext(ctx);
  // Top-level `const` declarations in a vm script are NOT reachable as context
  // properties, so anything a test needs must be named explicitly here.
  // Each name is guarded: an older build loaded via ROUTIQ_APP_FILE (to compare
  // two versions on identical inputs) will not have every symbol this list
  // grew, and a bare reference would throw before a single measurement ran.
  const EXPORTS = ['Scheduler','App','Router','Storage','state','defaultSettings',
    'I18N','PROFESSION_VALUES','SUBJECTS','COLORS','DAYS','DAYS_FULL','esc','t','tf',
    'curLang','normalizeSearchText','getProfessions','getLabels','subjectLabel',
    'getHereKey','schedProgress','_schedFrame','Toast',
    'API_BASE','lookupMode','hereAvailable','apiUrl','Sync','QuickNote','Usage','Remote','SchedWake','ClientCommand','CalendarImport','AiAssist','subjectText','Professions','PROFESSION_PRESETS','Notify','Payments','Plans','Cadence','Feedback','ErrorLog','VoiceCommand','DayFill','Account'];
  // opts.apiBase: run as if a proxy were configured (it is empty in the file).
  let code = extractScript();
  if (opts.apiBase) code = code.replace("const API_BASE = '';", `const API_BASE = ${JSON.stringify(opts.apiBase)};`);
  if (opts.computeBase) code = code.replace("const COMPUTE_BASE = '';", `const COMPUTE_BASE = ${JSON.stringify(opts.computeBase)};`);
  const src = code +
    '\n;this.__exports = {' +
    EXPORTS.map(n => `${n}: (typeof ${n} === 'undefined' ? undefined : ${n})`).join(',') +
    '};';
  vm.runInContext(src, ctx, { filename: 'routiq.html' });

  const ex = ctx.__exports;
  // The genetic week search runs 15-45 s by design; a test that wants it asks
  // for it (opts.genetic), so the rest of the suite keeps its pace.
  if(ex.Scheduler && ex.Scheduler.GENETIC_MS && !opts.genetic) ex.Scheduler.GENETIC_MS = { quick: 0, thorough: 0 };

  // Silence UI side effects that tests don't care about but code paths call.
  // opts.realRender keeps them, so a test can catch errors that only happen
  // while actually drawing a screen.
  if(!opts.realRender){
  ex.App.renderHome = () => {};
  ex.App.renderStudents = () => {};
  ex.App.renderSchedule = () => {};
  ex.App.renderSettings = () => {};
  ex.App.renderRoute = () => {};
  ex.App.renderDaySlots = () => {};
  ex.App.nav = () => {};
  ex.App.initStudentsMap = () => {};
  ex.App.initRouteMap = () => {};
  }

  return {
    ...ex,
    storage,
    ctx,
    /** Mutate the app's own `state` object in place (see file header). */
    setState(patch) { Object.assign(ex.state, patch); return ex.state; },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A student with sane defaults; override anything via `ov`. */
function student(id, ov = {}) {
  const days = ov.days || [1, 2, 3, 4, 5];
  const win = ov.window || { start: '15:00', end: '22:00' };
  const availability = {};
  for (const d of days) availability[d] = { on: true, start: win.start, end: win.end };
  delete ov.days; delete ov.window;
  return Object.assign({
    id, name: id, address: 'addr-' + id, subject: 'Μαθηματικά',
    lessonDuration: 60, lessonsPerWeek: 1, type: 'solo', group: '',
    pairedWith: null, notes: '', mergeMode: 'off', forceMerge: false,
    color: 0, availability, availabilityMode: 'exceptions', availabilityExceptions: [],
  }, ov);
}

function settings(ov = {}) {
  const workDays = ov.workDays || [1, 2, 3, 4, 5];
  const dayHours = {};
  for (const d of workDays) dayHours[d] = { start: '15:00', end: '22:00' };
  return Object.assign({
    workDays, dayHours, blockedSlots: [], travelMargin: 2,
    avgCitySpeedKmh: 25, homeAddress: 'Πλατεία Γεωργίου 1, Πάτρα',
    fuelConsumption: 7, language: 'el', profession: 'tutor',
  }, ov, ov.dayHours ? { dayHours: ov.dayHours } : {});
}

/** Coordinates spread over a realistic ~8km city, deterministic per index. */
function cityCoords(students, home = { lat: 38.2466, lon: 21.7346 }) {
  const coords = { home };
  students.forEach((s, i) => {
    coords[s.id] = {
      lat: 38.215 + ((i * 13) % 40) / 1000 * 1.6,
      lon: 21.705 + ((i * 29) % 40) / 1000 * 1.6,
    };
  });
  return coords;
}

/** A slot in the app's schedule format. */
function slot(studentId, start, end, ov = {}) {
  return Object.assign({
    studentId, studentName: studentId, subject: 'Μαθηματικά',
    address: 'addr-' + studentId, color: 0, start, end,
    duration: 60, mergedCount: 1, merged: false,
  }, ov);
}

// Rendered markup says what a tap calls as data (data-click + data-args).
// This lists those calls in the old readable form, App.open('c1',2), so a
// test can ask "does this button open Wednesday?" in one line.
function uiCalls(html) {
  const un = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const fmt = (a) => typeof a === 'string' ? `'${a}'` : a && a.$ === 'el' ? 'this' : a && a.$ === 'value' ? 'this.value' : a && a.$ === 'checked' ? 'this.checked' : a && a.$ === 'event' ? 'event' : JSON.stringify(a);
  const out = [];
  for (const tag of String(html).match(/<[a-z][^>]*>/gi) || []) {
    for (const m of tag.matchAll(/data-(click|change|input|keydown|focus|blur|pointerdown|drop|dragstart)="([^"]*)"/g)) {
      const argAttr = m[1] === 'click' ? 'data-args' : `data-${m[1]}-args`;
      const am = tag.match(new RegExp(argAttr + '="([^"]*)"'));
      let args = []; try { args = am ? JSON.parse(un(am[1])) : []; } catch (e) { args = []; }
      const names = m[2].split('|');
      names.forEach((n, i) => { const list = names.length > 1 ? (args[i] || []) : args; out.push(`${n}(${list.map(fmt).join(',')})`); });
    }
  }
  return out.join('\n');
}

module.exports = { loadApp, student, settings, cityCoords, slot, APP_FILE, appSource, uiCalls };
