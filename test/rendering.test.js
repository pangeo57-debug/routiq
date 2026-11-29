'use strict';
/**
 * Output safety and address search.
 *
 * The app builds HTML by string interpolation, so any user-typed value that
 * reaches innerHTML without esc() is a stored-XSS hole: a student named
 * `<img src=x onerror=...>` would execute on every render, for as long as that
 * student exists. These tests pin the escaping in the render paths that had
 * real holes.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { loadApp, student, settings, slot, cityCoords, APP_FILE } = require('./harness');

const PAYLOAD = '<img src=x onerror="alert(1)">';

describe('the original theme', () => {
  test('light emerald and dark graphite + orange, not the green/warm-white trial', () => {
    const html = require('./harness').appSource();
    assert.ok(html.includes('--green: #059669'), 'light accent');
    assert.ok(html.includes('--bg: #f7f6f3'), 'light background');
    assert.ok(html.includes('--bg: #101010'), 'dark background');
    assert.ok(html.includes('<meta name="theme-color" content="#f7f6f3">'), 'browser chrome');
    assert.ok(!html.includes('--warm-white'), 'trial theme gone');
    assert.ok(!html.includes('#10281b'), 'no dark green left');
  });

  describe('Google Maps and Places migration', () => {
    test('the page loads Google Maps config without hardcoded keys', () => {
      const html = require('./harness').appSource();
      assert.ok(html.includes('google-maps-config.js'), 'generated runtime config script');
      assert.ok(html.includes('window.ROUTEPAL_GOOGLE_MAPS_API_KEY'), 'Google key is read from runtime config');
      assert.ok(!/<script[^>]+maps\.googleapis\.com[^>]+key=[^&"']+/i.test(html),
        'no Google API key is embedded in routiq.html');
    });

    test('Places uses 400ms debounce, three-character minimum and Greece region bias', () => {
      const html = require('./harness').appSource();
      assert.ok(html.includes('val.length < 3'), 'minimum three characters');
      assert.ok(html.includes('}, 400)'), '400ms debounce');
      assert.ok(html.includes("includedRegionCodes:['gr']"), 'Greece region restriction');
      assert.ok(html.includes('sessionToken'), 'AutocompleteSessionToken/session reuse');
    });

    test('Place Details fetches only location and formattedAddress', () => {
      const html = require('./harness').appSource();
      assert.ok(html.includes("fields:['location','formattedAddress']"),
        'Place Details field mask is limited to Essentials fields');
    });

    test('map updates reuse existing containers and no Leaflet bootstrap remains', () => {
      const html = require('./harness').appSource();
      assert.ok(html.includes('_googleMapUpdate(el'), 'shared Google map updater');
      assert.ok(html.includes('if(!el.__google_map)'), 'Google map container is mounted once');
      assert.ok(!html.includes('vendor/leaflet/leaflet.js'), 'Leaflet bootstrap removed');
      assert.ok(!/L\\.map\\s*\(/.test(html), 'no Leaflet map construction remains');
    });
  });
});

/** Fails if `html` contains the payload unescaped. */
function assertEscaped(html, label) {
  assert.ok(!html.includes('<img src=x'),
    `${label}: user input reached the DOM unescaped\n  ...${
      html.slice(Math.max(0, html.indexOf('<img src=x') - 80), html.indexOf('<img src=x') + 60)}`);
  assert.ok(html.includes('&lt;img'), `${label}: expected the payload to appear escaped`);
}

describe('escaping of user-controlled text', () => {
  test('route stop list escapes name, address and subject', () => {
    const app = loadApp();
    app.setState({ settings: settings(), coords: {}, students: [], schedule: {} });
    const html = app.App.buildStopList([
      slot('s1', '15:00', '16:00', {
        studentName: PAYLOAD, address: PAYLOAD, subject: PAYLOAD,
      }),
    ], false);
    assertEscaped(html, 'buildStopList');
  });

  test('route start/return rows escape the home address', () => {
    const app = loadApp();
    app.setState({ settings: settings({ homeAddress: PAYLOAD }), coords: {}, students: [], schedule: {} });
    const html = app.App.buildStopList([], false);
    assertEscaped(html, 'buildStopList home address');
  });

  test('unplaced-students card escapes the student name', () => {
    const app = loadApp();
    const st = student('s1', { name: PAYLOAD, lessonsPerWeek: 2 });
    // A week already made (someone else is in it): the full card is drawn.
    app.setState({ settings: settings(), students: [st], coords: {}, schedule: { 1: [{ studentId: 'x', startTime: '10:00', endTime: '11:00' }] } });
    const html = app.App.renderUnplaced([
      { student: st, needed: 2, placed: 0, reason: 'test' },
    ]);
    assertEscaped(html, 'renderUnplaced');
  });

  test('a quote-and-tag payload cannot break out of the markup', () => {
    const app = loadApp();
    const st = student('s1', { name: `"><script>x</script>`, lessonsPerWeek: 1 });
    app.setState({ settings: settings(), students: [st], coords: {}, schedule: { 1: [{ studentId: 'x', startTime: '10:00', endTime: '11:00' }] } });
    const html = app.App.renderUnplaced([{ student: st, needed: 1, placed: 0, reason: 'r' }]);
    assert.ok(!html.includes('<script>'), 'script tag must not survive interpolation');
  });

  test('before any week was made, the card says how to make one instead of "does not fit"', () => {
    const app = loadApp();
    const st = student('s1', { name: 'Α', lessonsPerWeek: 1 });
    app.setState({ settings: settings(), students: [st], coords: {}, schedule: {} });
    const html = app.App.renderUnplaced([{ student: st, needed: 1, placed: 0, reason: 'r' }]);
    assert.ok(html.includes(app.t('plan_none_title')), 'the next step is named');
    assert.ok(!html.includes(app.t('schedule_unplaced_students')), 'no "does not fit" before a plan exists');
  });
});

describe('address search relevance', () => {
  /** Build a HERE-shaped autosuggest response. */
  const hereItems = (items) => ({
    ok: true,
    json: async () => ({ items }),
  });
  const hereItem = (title, addr, lat = 38.25, lng = 21.74) => ({
    title, address: addr, position: { lat, lng },
  });

  async function search(query, items) {
    const app = loadApp({ fetch: async () => hereItems(items) });
    app.setState({ settings: settings(), coords: { home: { lat: 38.2466, lon: 21.7346 } } });
    const results = await app.App._searchHere(query, 'fake-key');
    return { app, results };
  }

  test('multi-word query still matches when the address has text in between', async () => {
    // "Ψαρών 11 Ρίο" vs a formatted address with a postal code between the parts.
    const { results } = await search('Ψαρων 11 Ριο', [
      hereItem('Ψαρών 11', { label: 'Ψαρών 11, 265 00 Ρίο, Ελλάδα', street: 'Ψαρών', houseNumber: '11', city: 'Ρίο', postalCode: '265 00' }),
    ]);
    assert.strictEqual(results.length, 1);
    assert.ok(results[0]._matchText.includes('Ρίο'), 'match text should retain the full label');
  });

  test('results carry the provider\'s full text for matching, separate from display', async () => {
    const { results } = await search('Αραχωβιτικα', [
      hereItem('Ψαρών', { label: 'Ψαρών, 265 00 Ρίο, Ελλάδα', street: 'Ψαρών', city: 'Ρίο', county: 'Αραχωβίτικα', postalCode: '265 00' }),
    ]);
    assert.strictEqual(results.length, 1);
    // The settlement lives in `county`, which the fixed-order display format
    // drops — it must still be searchable.
    assert.ok(results[0]._matchText.includes('Αραχωβίτικα'),
      'county/settlement must be present in the match text');
    assert.ok(!results[0].name.includes('Αραχωβίτικα'),
      'display name uses the fixed field order');
  });

  test('addresses render as street, number, area, city, postal code', async () => {
    const { results } = await search('Γούναρη', [
      hereItem('Γούναρη 58', {
        label: 'ignored', street: 'Γούναρη', houseNumber: '58',
        district: 'Κέντρο', city: 'Πάτρα', postalCode: '26221',
      }),
    ]);
    assert.strictEqual(results[0].name, 'Γούναρη 58, Κέντρο, Πάτρα, 26221');
  });

  test('a missing house number still yields a usable street-level result', async () => {
    const { results } = await search('Γούναρη 58', [
      hereItem('Γούναρη', { label: 'Γούναρη, 262 21 Πάτρα', street: 'Γούναρη', city: 'Πάτρα', postalCode: '262 21' }),
    ]);
    assert.strictEqual(results.length, 1, 'the street is still the right answer');
  });
});

describe('geocoding resilience', () => {
  test('a hung request aborts instead of hanging forever', async () => {
    // fetch that never settles unless aborted — a dead mobile connection.
    const app = loadApp({
      fetch: (url, opts) => new Promise((_resolve, reject) => {
        if (opts && opts.signal) {
          opts.signal.addEventListener('abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }
      }),
    });
    const started = Date.now();
    await assert.rejects(() => app.Router._fetch('https://example.test/x', {}, 300));
    assert.ok(Date.now() - started < 2000, 'should give up quickly, not hang');
  });

  test('geocode retries without the house number before giving up', async () => {
    const queries = [];
    const app = loadApp({
      fetch: async (url) => {
        queries.push(decodeURIComponent(url));
        // Only the house-number-less query returns a hit.
        const hit = !/58/.test(url);
        return { ok: true, json: async () => (hit ? [{ lat: '38.25', lon: '21.74' }] : []) };
      },
    });
    app.setState({ settings: settings(), coords: {} });
    const c = await app.Router.geocode('Γούναρη 58, Πάτρα');
    assert.ok(c && c.lat, 'should fall back to a street-level coordinate');
    assert.ok(queries.length >= 2, 'should have retried');
  });
});

describe('resource lifecycle', () => {
  test('navigating away clears Google map overlays instead of leaking them', () => {
    const app = loadApp();
    let cleared = 0;
    const mapEl = {
      id: 'route-map',
      __google_markers: [{ setMap() { cleared++; } }],
      __google_polyline: { setMap() { cleared++; } },
    };
    // Only the selector destroyMaps() uses should see the element, so a typo
    // in that selector fails this test rather than silently leaking.
    app.ctx.document.querySelectorAll = (sel) =>
      sel === '.screen [id$="-map"]' ? [mapEl] : [];

    app.App.destroyMaps();
    assert.equal(cleared, 2, 'Google markers and polyline should be cleared');
    assert.equal(mapEl.__google_markers.length, 0, 'the marker collection should be emptied');
    assert.equal(mapEl.__google_polyline, null, 'the polyline should be cleared');

    // Idempotent: a second navigation must not throw after overlays were cleared.
    assert.doesNotThrow(() => app.App.destroyMaps());
    assert.equal(cleared, 2);
  });

  test('a non-destructive confirm is not a red Delete button', () => {
    const app = loadApp();
    const classes = new Set(['btn', 'btn-danger']);
    const okBtn = {
      textContent: '',
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        add(n) { classes.add(n); }, remove(n) { classes.delete(n); },
        contains(n) { return classes.has(n); },
      },
    };
    app.ctx.document.getElementById = (id) =>
      id === 'confirm-ok-btn' ? okBtn : { textContent: '', classList: okBtn.classList,
        style: {}, addEventListener() {}, appendChild() {} };

    app.App.confirm('Load demo?', 'text', () => {}, 'Load', false);
    assert.equal(okBtn.textContent, 'Load');
    assert.ok(!classes.has('btn-danger'), 'loading demo data is not destructive');
    assert.ok(classes.has('btn-primary'));

    // Real deletions still get the danger treatment.
    app.App.confirm('Delete?', 'text', () => {});
    assert.ok(classes.has('btn-danger'));
    assert.ok(!classes.has('btn-primary'));
  });
});

describe('scheduling progress bar', () => {
  /** Drive the rAF loop by hand and record everything the bar was told to be. */
  let clock = 0;
  function runFrames(app, ms, stepMs = 16) {
    const widths = [], pcts = [];
    const bar = { style: {} };
    const pct = { textContent: '' };
    app.ctx.document.getElementById = (id) =>
      id === 'sched-bar' ? bar : id === 'sched-pct' ? pct
      : { style: {}, textContent: '', classList: { add(){}, remove(){}, toggle(){} } };
    for (let t = 0; t < ms; t += stepMs) {
      clock += stepMs;
      app.ctx._schedFrame(clock);
      widths.push(parseFloat(bar.style.width));
      pcts.push(pct.textContent);
    }
    return { widths, pcts };
  }

  test('the bar only ever moves forward, in small steps', () => {
    const app = loadApp();
    app.ctx.schedProgress(20, 'Phase', 'sub', '🧩');
    const { widths } = runFrames(app, 4000);
    for (let i = 1; i < widths.length; i++) {
      assert.ok(widths[i] >= widths[i - 1] - 1e-9,
        `bar went backwards at frame ${i}: ${widths[i - 1]} -> ${widths[i]}`);
      // A visible jump between adjacent frames is the stutter this replaced.
      assert.ok(widths[i] - widths[i - 1] < 2,
        `frame ${i} jumped ${widths[i] - widths[i - 1]}%`);
    }
  });

  test('a later phase reporting a lower number does not yank the bar back', () => {
    const app = loadApp();
    app.ctx.schedProgress(55, 'Phase 3', 'sub', '🔥');
    const a = runFrames(app, 8000).widths.pop();     // creep runs well past 55
    app.ctx.schedProgress(35, 'Phase 2', 'sub', '🗺️'); // an out-of-order update
    const b = runFrames(app, 200).widths[0];
    assert.ok(b >= a - 1e-9, `bar jumped back from ${a} to ${b}`);
  });

  test('the creep slows down and never reaches 100 on its own', () => {
    const app = loadApp();
    app.ctx.schedProgress(10, 'Phase', 'sub', '🧩');
    const { widths } = runFrames(app, 120000);      // two minutes of one phase
    assert.ok(widths[widths.length - 1] < 100,
      'an unfinished run must never show a full bar');
  });

  test('the percentage is whole numbers only', () => {
    const app = loadApp();
    app.ctx.schedProgress(20, 'Phase', 'sub', '🧩');
    const { pcts } = runFrames(app, 3000);
    for (const p of pcts) {
      assert.match(p, /^\d+%$/, `expected a whole percent, got "${p}"`);
    }
  });

  test('finishing goes all the way to 100 promptly', () => {
    const app = loadApp();
    app.ctx.schedProgress(20, 'Phase', 'sub', '🧩');
    runFrames(app, 1000);
    app.ctx.schedProgress(100, 'Done', 'sub', '✅');
    const { widths, pcts } = runFrames(app, 1500);
    assert.equal(pcts[pcts.length - 1], '100%');
    assert.ok(widths[widths.length - 1] > 99.8);
  });
});

describe('opening a stop in Google Maps', () => {
  function setup() {
    const app = loadApp();
    const sts = [1, 2].map(i => student('s' + i, { days: [1], lessonsPerWeek: 1 }));
    app.setState({
      students: sts,
      settings: settings({ homeAddress: 'Πλατεία Γεωργίου 1, Πάτρα' }),
      // s2 is deliberately not geocoded.
      coords: { home: { lat: 38.246, lon: 21.734 }, s1: { lat: 38.250, lon: 21.740 } },
    });
    return { app, sts };
  }

  test('a geocoded stop is handed over as coordinates, not as text', () => {
    const { app, sts } = setup();
    const url = new URL(app.App.buildGoogleStopUrl('s1', sts[0].address));
    assert.equal(url.searchParams.get('destination'), '38.25,21.74',
      'the address was already resolved here; re-resolving it elsewhere is how you end up on the wrong street');
    assert.equal(url.searchParams.get('travelmode'), 'driving');
  });

  test('a stop with no coordinate falls back to its address', () => {
    const { app, sts } = setup();
    const url = new URL(app.App.buildGoogleStopUrl('s2', sts[1].address));
    assert.equal(url.searchParams.get('destination'), sts[1].address);
  });

  test('a stop with neither coordinate nor address produces no link', () => {
    const { app } = setup();
    assert.equal(app.App.buildGoogleStopUrl('nobody', ''), null);
  });

  test('an address cannot inject parameters into the link', () => {
    const { app } = setup();
    const url = new URL(app.App.buildGoogleStopUrl('nobody', 'Οδός 1&travelmode=walking#x'));
    assert.equal(url.searchParams.get('travelmode'), 'driving', 'not overridden by the address');
    assert.equal(url.searchParams.get('destination'), 'Οδός 1&travelmode=walking#x',
      'the address survives intact as data');
  });
});

describe('toast messages', () => {
  test('a student name cannot execute in a toast', () => {
    const app = loadApp();
    // Toasts carry student names, addresses and verifier output — all typed by
    // the user — through dozens of call sites, and the toast body used to be
    // written as innerHTML. One escaping mistake in any of those call sites was
    // stored XSS; escaping in Toast.show cannot be forgotten.
    let bodyHtml = null, bodyText = null;
    const made = [];
    app.ctx.document.createElement = () => {
      const el = { className: '', style: {}, _html: '', _text: '', children: [],
        set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
        set textContent(v) { this._text = v; }, get textContent() { return this._text; },
        appendChild(c) { this.children.push(c); }, remove() {} };
      made.push(el);
      return el;
    };
    app.ctx.document.getElementById = () => ({ appendChild() {} });

    app.Toast.show(PAYLOAD, 'info');

    // The message must appear as text, never as markup.
    const asHtml = made.map(e => e.innerHTML).join('');
    const asText = made.map(e => e.textContent).join('');
    assert.ok(!asHtml.includes('onerror'), `payload reached innerHTML: ${asHtml}`);
    assert.ok(asText.includes('onerror'), 'and it should still be shown, as plain text');
  });
});

describe('when the scheduler itself fails', () => {
  test('a failed run says so instead of looking like nothing happened', async () => {
    const app = loadApp();
    const sts = [student('s1', { lessonsPerWeek: 1 })];
    app.setState({ students: sts, settings: settings(), coords: {}, schedule: {},
      scheduleAttempts: [], routeResults: {} });

    // A throw used to leave state.schedule untouched, every later phase working
    // on the old one, and the summary skipped by `if(!r) return` — from outside,
    // indistinguishable from "it stopped finding a schedule", with no clue why.
    app.Scheduler.runMultiAttempt = async () => { throw new Error('boom'); };

    const toasts = [];
    app.ctx.document.getElementById = () => ({ appendChild() {}, style: {}, classList:
      { add(){}, remove(){}, toggle(){} }, textContent: '', innerHTML: '', disabled: false });
    app.ctx.document.createElement = () => ({ className: '', style: {}, children: [],
      set textContent(v) { toasts.push(v); }, get textContent() { return ''; },
      set innerHTML(v) {}, get innerHTML() { return ''; },
      appendChild(c) { this.children.push(c); }, remove() {} });

    await app.App.runAndNotify();

    assert.ok(toasts.some(t => t && t.includes('boom')),
      `the failure must be reported, and name what broke. Got: ${JSON.stringify(toasts)}`);
  });

  test('a stale "kept previous" flag cannot make the next run lie', async () => {
    const app = loadApp();
    app.setState({ students: [student('s1', { lessonsPerWeek: 1 })], settings: settings(),
      coords: {}, schedule: {}, scheduleAttempts: [], routeResults: {},
      _keptPreviousSchedule: true });          // left over from an earlier run
    app.Scheduler.runMultiAttempt = async () => { throw new Error('boom'); };
    app.ctx.document.getElementById = () => ({ appendChild() {}, style: {}, classList:
      { add(){}, remove(){}, toggle(){} }, textContent: '', innerHTML: '', disabled: false });
    app.ctx.document.createElement = () => ({ className: '', style: {}, children: [],
      textContent: '', innerHTML: '', appendChild() {}, remove() {} });

    await app.App.runAndNotify();

    assert.equal(app.state._keptPreviousSchedule, false,
      'the flag must be reset per run, or the next toast reports the wrong thing');
  });

  test('travel estimates survive being passed around as plain functions', () => {
    const app = loadApp();
    const sts = [student('a'), student('b')];
    app.setState({ students: sts, settings: settings(), coords: cityCoords(sts) });
    // geoOptimize already takes a travelMinFn parameter, so these are the most
    // likely methods to lose their receiver. Losing it turned them from an
    // estimate into a TypeError deep inside a search.
    const min = app.Scheduler.travelEstMin;
    const km = app.Scheduler.travelEstKm;
    assert.ok(min('a', 'addr-a', 'b', 'addr-b', 1, 900) > 0);
    assert.ok(km('a', 'addr-a', 'b', 'addr-b', 1, 900) > 0);
  });
});

describe('buttons point at handlers that exist', () => {
  // A button was shipped calling App.findPairSuggestions() while that function
  // had never made it into the file. Nothing caught it: the tests exercised the
  // Scheduler directly and never the wiring, so the button was simply dead.
  test('every App.x() referenced from an onclick is a real function', () => {
    const app = loadApp();
    const html = require('./harness').appSource();
    const called = new Set();
    for (const m of html.matchAll(/App\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) called.add(m[1]);
    const missing = [...called].filter(name => typeof app.App[name] !== 'function');
    assert.deepStrictEqual(missing, [],
      `these are called from the markup but do not exist: ${missing.join(', ')}`);
  });
});

describe('finding a match while the client is still being typed', () => {
  function form(app, values) {
    const vals = Object.assign({
      'st-name': 'New Person', 'st-addr': 'Somewhere 1', 'st-subject': 'Μαθηματικά',
      'st-dur': '60', 'st-freq': '1', 'st-type': 'solo', 'st-group': '', 'st-paired': '',
    }, values);
    app.ctx.document.getElementById = (id) => (id in vals)
      ? { value: vals[id], style: {}, classList: { add(){}, remove(){} } }
      : { style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', disabled: false,
          classList: { add(){}, remove(){}, contains: () => false, toggle(){} },
          addEventListener(){}, appendChild(){}, remove(){},
          querySelectorAll: () => [], querySelector: () => null };
    app.App._editingExceptions = [];
    return vals;
  }

  function withExisting(app) {
    const cfg = settings({ workDays: [1, 2, 3] });
    const mate = student('mate', { days: [1, 2, 3], lessonsPerWeek: 1, lessonDuration: 60 });
    mate.subject = 'Μαθηματικά';
    const far = student('far', { days: [1, 2, 3], lessonsPerWeek: 1, lessonDuration: 60 });
    far.subject = 'Μαθηματικά';
    app.setState({ students: [mate, far], settings: cfg, schedule: {},
      coords: { home: { lat: 38.240, lon: 21.730 },
                mate: { lat: 38.2451, lon: 21.7351 },
                far: { lat: 38.900, lon: 22.500 } } });
    return { mate, far, cfg };
  }

  test('an unsaved client can still be matched', () => {
    const app = loadApp();
    withExisting(app);
    form(app);
    state_editing(app, null);
    const me = app.App._studentFromForm();
    assert.ok(me, 'the form describes someone concrete enough to match');
    assert.equal(me.id, '__new__', 'and they do not need an id yet');
    const matches = app.Scheduler.matchesFor(me, app.state.students, app.state.settings, app.state.coords);
    assert.equal(matches.length, 2, 'both are compatible on subject, length and hours');
    // Nothing has geocoded this address yet, so how far apart they live is
    // genuinely unknown. Reporting it as unknown is right; the old code invented
    // a position from a hash of the address string and judged distance against
    // somewhere nobody lives.
    assert.ok(matches.every(m => m.km === null),
      'distance must be reported as unknown, not guessed');
  });

  test('the address just picked is used, so distance is not skipped', () => {
    const app = loadApp();
    withExisting(app);
    form(app);
    // Autocomplete resolved a coordinate next door to the far-away client.
    app.App._addrPendingCoord = { lat: 38.9001, lon: 22.5001 };
    const me = app.App._studentFromForm();
    const coords = { ...app.state.coords, [me.id]: app.App._addrPendingCoord };
    const ids = app.Scheduler.matchesFor(me, app.state.students, app.state.settings, coords)
      .map(m => (m.a.id === me.id ? m.b.id : m.a.id));
    assert.deepStrictEqual(Array.from(ids), ['far'],
      'standing next to the far client should match that one and not the other');
  });

  test('a client already paired is not offered another match', () => {
    const app = loadApp();
    withExisting(app);
    form(app, { 'st-paired': 'mate' });
    const me = app.App._studentFromForm();
    assert.deepStrictEqual(
      Array.from(app.Scheduler.matchesFor(me, app.state.students, app.state.settings, app.state.coords)), []);
  });

  test('an empty form matches nobody rather than guessing', () => {
    const app = loadApp();
    withExisting(app);
    form(app, { 'st-name': '' });
    assert.equal(app.App._studentFromForm(), null);
  });
});

function state_editing(app, id) { app.state.editingStudentId = id; }

describe('what the page is allowed to load and talk to', () => {
  const head = () => require('./harness').appSource().split('<style>')[0];
  const policy = () => {
    const m = head().match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    assert.ok(m, 'the page must carry a Content-Security-Policy');
    return Object.fromEntries(m[1].split(';').map(d => d.trim()).filter(Boolean)
      .map(d => { const [k, ...v] = d.split(/\s+/); return [k, v]; }));
  };

  test('every remote script carries an integrity hash', () => {
    const html = require('./harness').appSource();
    // A CDN is a single point at which somebody else's code can be swapped for
    // something that reads every student's name and address out of localStorage.
    for (const m of html.matchAll(/<(script|link)\b[^>]*?(?:src|href)="(https:\/\/cdn\.jsdelivr\.net[^"]+)"[^>]*>/g)) {
      assert.match(m[0], /integrity="sha\d{3}-/, `loaded without an integrity hash: ${m[2]}`);
      assert.match(m[0], /crossorigin=/, `integrity needs crossorigin: ${m[2]}`);
    }
    // The lazily loaded libraries go through a lookup table rather than markup.
    // Counting is what catches a hash going missing: looking "near" each url
    // finds the NEXT entry's hash and passes when it should not.
    const urls = [...html.matchAll(/https:\/\/cdn\.jsdelivr\.net\/npm\/[^"'\s]+\.(?:js|css)/g)]
      .map(m => m[0]);
    const hashes = [...html.matchAll(/sha\d{3}-[A-Za-z0-9+/=]{20,}/g)].map(m => m[0]);
    assert.equal(hashes.length, new Set(urls).size,
      `${new Set(urls).size} files come from the CDN but only ${hashes.length} hashes are present`);
  });

  test('connect-src lists every service the app actually calls', () => {
    const html = require('./harness').appSource();
    const allowed = policy()['connect-src'];
    assert.ok(allowed, 'connect-src is the directive that stops data walking out');
    const hosts = new Set();
    // Every remote host the code names, however the string is quoted. The
    // earlier version only matched single quotes and so never saw the HERE
    // endpoints, which are template literals — dropping them from connect-src
    // changed nothing and the test stayed green.
    for (const m of html.matchAll(/["'`](https:\/\/[a-z0-9.-]+)/gi)) {
      const h = m[1];
      if (/hereapi|openstreetmap|project-osrm|cloudflareinsights/i.test(h)) hosts.add(h);
    }
    assert.ok(hosts.size >= 5, `expected to find the remote services, found ${hosts.size}`);
    for (const host of hosts) {
      const h = host.replace('https://', '');
      const ok = allowed.some(a => {
        const p = a.replace('https://', '');
        return p === h || (p.startsWith('*.') && h.endsWith(p.slice(1)));
      });
      assert.ok(ok, `${host} is called but not allowed by connect-src — it would fail silently at runtime`);
    }
  });

  test('the policy keeps the dangerous directives shut', () => {
    const p = policy();
    assert.deepStrictEqual(p['object-src'], ["'none'"]);
    assert.deepStrictEqual(p['base-uri'], ["'none'"]);
    assert.deepStrictEqual(p['form-action'], ["'none'"]);
    // Script may only be LOADED from these. 'unsafe-inline' has to stay — the
    // app is one inline block with 83 inline handlers — so this does not stop
    // injected script running, and the test says so rather than implying it.
    assert.ok(p['script-src'].includes('https://cdn.jsdelivr.net'));
    assert.ok(!p['script-src'].includes('*'), 'never a wildcard script origin');
  });

  test('no directive claims a protection the browser will ignore', () => {
    // frame-ancestors only works as an HTTP header; in a meta tag it is
    // silently dropped, so listing it would suggest a defence that is not there.
    assert.ok(!('frame-ancestors' in policy()),
      'frame-ancestors is inert in a meta tag and must not be listed');
  });
});

// ---------------------------------------------------------------------------
// Adding a break by hand
// ---------------------------------------------------------------------------

describe('inserting a break respects every stretch, not just the widest', () => {
  // The check read av.end, so a student free 15:00-17:00 and again
  // 19:00-22:00 had an av.end of 22:00 and the lesson could be pushed into
  // the hour they had said they were busy without anything objecting.

  function world(app) {
    const S = app.Scheduler;
    const a = student('a', { days: [1], window: { start: '15:00', end: '22:00' } });
    const busy = student('busy', { days: [1], window: { start: '15:00', end: '17:00' } });
    busy.availability[1] = { on: true, start: '19:00', end: '22:00',
      windows: [[S.toMin('15:00'), S.toMin('17:00')], [S.toMin('19:00'), S.toMin('22:00')]] };
    const cfg = settings({ workDays: [1], dayHours: { 1: { start: '15:00', end: '22:00' } } });
    app.setState({ students: [a, busy], settings: cfg,
      coords: { home: { lat: 38.240, lon: 21.730 }, a: { lat: 38.241, lon: 21.731 },
                busy: { lat: 38.242, lon: 21.732 } },
      schedule: { 1: [slot('a', '15:00', '16:00', { address: 'addr-a' }),
                      slot('busy', '16:05', '17:00', { address: 'addr-busy', duration: 55 })] },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return cfg;
  }

  test('a break that would push a lesson into a busy hour is refused', () => {
    const app = loadApp();
    world(app);
    const toasts = [];
    app.Toast.show = (msg) => toasts.push(msg);
    const before = JSON.stringify(app.state.schedule);

    // 60 minutes after the first lesson moves 'busy' to 17:05-18:00 — inside
    // the stretch they said they cannot do.
    app.App.addBreakAfter(1, '16:00', 60);

    assert.equal(JSON.stringify(app.state.schedule), before,
      'the lesson must not move into an hour the student is not free');
    assert.ok(toasts.length > 0, 'and the user must be told why');
    assert.deepStrictEqual(Array.from(app.state.settings.blockedSlots || []), [],
      'a refused break must not be saved either');
  });

  test('a break that still lands inside a free stretch is accepted', () => {
    const app = loadApp();
    world(app);
    app.Toast.show = () => {};
    // 180 minutes ends the break at 19:00; one minute of driving plus the
    // two-minute margin puts the lesson at 19:03, inside the evening stretch.
    app.App.addBreakAfter(1, '16:00', 180);
    const moved = app.state.schedule[1].find(s => s.studentId === 'busy');
    assert.equal(moved.start, '19:03', `got ${moved.start}`);
    assert.equal((app.state.settings.blockedSlots || []).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Warning before the server copy expires
// ---------------------------------------------------------------------------

describe('the app warns before the backup expires, since nothing else can', () => {
  // There is no email address to warn anyone with — the service holds none,
  // deliberately. The only warning that can exist is inside the app, and it
  // has to appear early enough to be acted on.

  const DAY = 24 * 60 * 60 * 1000;

  function withSync(app, daysAgo) {
    const cfg = settings();
    if (daysAgo != null) cfg.sync = { code: 'A'.repeat(24), version: 1, primary: true,
      lastPush: Date.now() - daysAgo * DAY };
    app.setState({ students: [], schedule: {}, settings: cfg, coords: {} });
    return cfg;
  }

  test('nothing is said while the copy is fresh', () => {
    const app = loadApp();
    withSync(app, 3);
    assert.equal(app.App.syncStaleDays(), 3);
    assert.ok(app.App.syncStaleDays() < app.App.SYNC_STALE_DAYS);
  });

  test('the warning appears well before the year is up', () => {
    const app = loadApp();
    withSync(app, 90);
    assert.ok(app.App.syncStaleDays() >= app.App.SYNC_STALE_DAYS,
      'ninety days idle must be worth saying');
    // And with plenty of time left to act on it.
    assert.ok(app.App.SYNC_EXPIRY_DAYS - app.App.syncStaleDays() > 180,
      'a warning that arrives with days to spare is not a warning');
  });

  test('the threshold leaves most of the year to act', () => {
    const app = loadApp();
    assert.ok(app.App.SYNC_STALE_DAYS < app.App.SYNC_EXPIRY_DAYS / 4,
      'warn in the first quarter of the period, not at the end');
  });

  test('sync switched off says nothing at all', () => {
    const app = loadApp();
    withSync(app, null);
    assert.equal(app.App.syncStaleDays(), null,
      'someone who never turned sync on has no copy to lose');
  });

  test('a copy that has never been sent is not reported as stale', () => {
    const app = loadApp();
    const cfg = settings();
    cfg.sync = { code: 'A'.repeat(24), version: 0, primary: true, lastPush: null };
    app.setState({ students: [], schedule: {}, settings: cfg, coords: {} });
    assert.equal(app.App.syncStaleDays(), null);
  });
});

// ---------------------------------------------------------------------------
// The address box, the way a search box is expected to behave
// ---------------------------------------------------------------------------

describe('address suggestions', () => {
  function app3() {
    const app = loadApp();
    const cfg = settings({ homeAddress: 'Πλατεία Γεωργίου 1, Πάτρα' });
    app.setState({
      students: [
        student('a', { name: 'Νίκος', address: 'Γούναρη 58, Πάτρα' }),
        student('b', { name: 'Μαρία', address: 'Κορίνθου 210, Πάτρα' }),
        student('c', { name: 'Έλενα', address: 'Γούναρη 58, Πάτρα' }),   // same building
      ],
      jobs: [{ id: 'j1', name: 'Διαρροή', address: 'Μαιζώνος 12, Πάτρα' }],
      settings: cfg,
      coords: { home: { lat: 38.246, lon: 21.734 }, a: { lat: 38.24, lon: 21.73 } },
    });
    return app;
  }

  test('an address already in the app is offered, with whose it is', () => {
    const app = app3();
    const hits = app.App._knownAddresses('Γούναρη');
    assert.equal(hits.length, 1, 'the same address twice is one suggestion, not two');
    assert.equal(hits[0].name, 'Γούναρη 58, Πάτρα');
    assert.equal(hits[0]._known, true);
    assert.ok(hits[0]._label, 'it should say whose address it is');
    assert.equal(hits[0].lat, 38.24, 'and carry the coordinate we already resolved');
  });

  test('home and day-mode jobs count too', () => {
    const app = app3();
    assert.equal(app.App._knownAddresses('Πλατεία')[0].name, 'Πλατεία Γεωργίου 1, Πάτρα');
    assert.equal(app.App._knownAddresses('Μαιζώνος')[0].name, 'Μαιζώνος 12, Πάτρα');
  });

  test('matching ignores accents and case, the way people type', () => {
    const app = app3();
    assert.equal(app.App._knownAddresses('γουναρη').length, 1);
    assert.equal(app.App._knownAddresses('ΚΟΡΙΝΘΟΥ').length, 1);
  });

  test('nothing matching means nothing offered', () => {
    const app = app3();
    assert.deepStrictEqual(Array.from(app.App._knownAddresses('Ζαλόγγου')), []);
    assert.deepStrictEqual(Array.from(app.App._knownAddresses('   ')), []);
  });

  test('a stale response cannot overwrite a newer one', async () => {
    // Type "Γούναρη", wait long enough that the request actually goes out,
    // then type more. If the first request is the slower one it lands last
    // and replaces the right answers with older ones. The debounce alone does
    // not prevent this — it only cancels requests that have not started yet.
    const app = app3();
    const drawn = [];
    app.App._renderSuggestions = (boxId, shown) => drawn.push(shown.map(r => r.name));
    const box = { style: {}, innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
    app.ctx.document.getElementById = () => box;

    let resolveSlow;
    const slow = new Promise(r => { resolveSlow = r; });
    app.App._searchNominatim = (v) =>
      (v === 'Ζαλόγγου' ? slow : Promise.resolve([{ name: 'newer result' }]));

    app.App.onAddrInput('Ζαλόγγου');
    await new Promise(r => setTimeout(r, 300));      // the first request is now in flight
    app.App.onAddrInput('Ζαλόγγου 12');
    await new Promise(r => setTimeout(r, 300));      // the second has landed
    resolveSlow([{ name: 'stale result' }]);          // the first finally answers
    await new Promise(r => setTimeout(r, 150));

    assert.ok(drawn.some(d => d.includes('newer result')), 'the newer answer should be drawn');
    assert.ok(!drawn.some(d => d.includes('stale result')),
      `the older answer must never be drawn: ${JSON.stringify(drawn)}`);
  });

  test('a known address is shown before any request is made', async () => {
    const app = app3();
    const drawn = [];
    app.App._renderSuggestions = (boxId, shown) => drawn.push(shown.map(r => r.name));
    const box = { style: {}, innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
    app.ctx.document.getElementById = () => box;
    let asked = false;
    app.App._searchNominatim = () => { asked = true; return Promise.resolve([]); };

    app.App.onAddrInput('Γούναρη');
    // Synchronously, before the debounce has even elapsed.
    assert.equal(asked, false, 'nothing should have been asked yet');
    // JSON, not deepStrictEqual: arrays built inside the vm sandbox carry ITS
    // Array prototype and fail on identity even when every value matches.
    assert.equal(JSON.stringify(drawn), JSON.stringify([['Γούναρη 58, Πάτρα']]),
      'the answer already on the device should be on screen immediately');
  });

  test('less than three characters do not start autocomplete', () => {
    const app = app3();
    const box = { style: { display: '' }, innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
    app.ctx.document.getElementById = () => box;
    app.App._renderSuggestions = () => { box.style.display = 'block'; };
    app.App.onAddrInput('Γο');
    assert.equal(box.style.display, 'none');
  });
});

describe('the house number the user typed is not thrown away', () => {
  // Greek house numbers are sparsely mapped. Nominatim usually knows the
  // street and not the building, and HERE's autosuggest often answers at
  // street level too — so both hand back an address with no number in it.
  // Saving that verbatim silently deleted the "58" the user had typed.

  const keep = (chosen, typed) => loadApp().App._keepTypedNumber(chosen, typed);

  test('a number the provider dropped is put back', () => {
    assert.equal(keep('Γούναρη, Πάτρα, 26221', 'Γούναρη 58, Πάτρα'),
      'Γούναρη 58, Πάτρα, 26221');
  });

  test('a number the provider already knew is left alone', () => {
    assert.equal(keep('Γούναρη 58, Πάτρα', 'Γούναρη 58, Πάτρα'), 'Γούναρη 58, Πάτρα');
    assert.equal(keep('Γούναρη 58, Πάτρα, 26558', 'Γούναρη 58'), 'Γούναρη 58, Πάτρα, 26558');
  });

  test('a postcode containing the digits is not mistaken for the number', () => {
    // The street has no number; the postcode 26558 merely contains "58".
    // Checked as a substring, that looks like the number is already present
    // and the real one is quietly dropped.
    assert.equal(keep('Γούναρη, Πάτρα, 26558', 'Γούναρη 58'), 'Γούναρη 58, Πάτρα, 26558');
    assert.equal(keep('Κανακάρη, Πάτρα, 26221', 'Κανακάρη 22'), 'Κανακάρη 22, Πάτρα, 26221');
  });

  test('a number is never stapled onto a different street', () => {
    // Typing one street and picking another is a correction, not a mistake to
    // undo — the number belongs to the street that was abandoned.
    assert.equal(keep('Κορίνθου, Πάτρα', 'Γούναρη 58, Πάτρα'), 'Κορίνθου, Πάτρα');
  });

  test('Greek and Latin suffix letters survive', () => {
    // \b is an ASCII word boundary, so a Greek suffix letter is not a word
    // character and "12α" was being cut down to "12".
    assert.equal(keep('Αγίου Ανδρέου, Πάτρα', 'Αγίου Ανδρέου 12α'), 'Αγίου Ανδρέου 12α, Πάτρα');
    assert.equal(keep('Ερμού, Αθήνα', 'Ερμού 5Β'), 'Ερμού 5Β, Αθήνα');
  });

  test('nothing is invented when there is no number to keep', () => {
    assert.equal(keep('Γούναρη, Πάτρα', 'Γούναρη'), 'Γούναρη, Πάτρα');
    assert.equal(keep('Γούναρη, Πάτρα', ''), 'Γούναρη, Πάτρα');
    assert.equal(keep('Γούναρη, Πάτρα', '58'), 'Γούναρη, Πάτρα',
      'a bare number is not an address and names no street');
    assert.equal(keep('Γούναρη, Πάτρα', '   '), 'Γούναρη, Πάτρα');
  });

  test('accents in what was typed do not stop the match', () => {
    assert.equal(keep('Γούναρη, Πάτρα', 'Γουναρη 58'), 'Γούναρη 58, Πάτρα');
  });
});

describe('a typed house number gets the endpoint that knows buildings', () => {
  // HERE's autosuggest is built to complete partial text, not to pin a
  // doorway, and very often answers at street level. Its geocode endpoint is
  // the one that resolves to a building. When the text already contains a
  // number, ask both.

  test('what counts as a house number', () => {
    const A = loadApp().App;
    assert.equal(A._hasHouseNumber('Γούναρη 58'), true);
    assert.equal(A._hasHouseNumber('Αγίου Ανδρέου 12α'), true);
    assert.equal(A._hasHouseNumber('Γούναρη'), false);
    assert.equal(A._hasHouseNumber('58'), false, 'a bare number names no street');
    assert.equal(A._hasHouseNumber(''), false);
  });

  function stub(app) {
    const calls = [];
    app.App._searchHere = async (v) => { calls.push('autosuggest'); 
      return [{ name: 'Γούναρη, Πάτρα', _matchText: 'Γούναρη, Πάτρα', lat: 1, lon: 1 }]; };
    app.App._geocodeHereForSuggest = async (v) => { calls.push('geocode');
      return [{ name: 'Γούναρη 58, Πάτρα', _matchText: 'Γούναρη 58, Πάτρα',
                _precise: true, lat: 2, lon: 2 }]; };
    app.App.hereAvailableOverride = true;
    const drawn = [];
    app.App._renderSuggestions = (boxId, shown) => drawn.push(shown);
    const box = { style: {}, innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
    app.ctx.document.getElementById = () => box;
    app.setState({ students: [], jobs: [], coords: {},
      settings: settings({ hereApiKey: 'own-key' }) });   // makes hereAvailable() true
    return { calls, drawn };
  }

  test('with a number, both endpoints are asked and the precise one wins', async () => {
    const app = loadApp();
    const { calls, drawn } = stub(app);
    app.App.onAddrInput('Γούναρη 58');
    await new Promise(r => setTimeout(r, 400));
    assert.ok(calls.includes('geocode'), `geocode should have been asked: ${calls}`);
    assert.ok(calls.includes('autosuggest'));
    const last = drawn[drawn.length - 1];
    assert.equal(last[0].name, 'Γούναρη 58, Πάτρα', 'the building-level answer goes first');
    assert.equal(last[0]._precise, true);
  });

  test('without a number, the extra request is not made', async () => {
    const app = loadApp();
    const { calls } = stub(app);
    app.App.onAddrInput('Γούναρη');
    await new Promise(r => setTimeout(r, 400));
    assert.ok(!calls.includes('geocode'),
      'a street-only query has no building to look for, and the request would be waste');
  });

  test('the same address from both endpoints is shown once', async () => {
    const app = loadApp();
    const { drawn } = stub(app);
    app.App._searchHere = async () => ([{ name: 'Γούναρη 58, Πάτρα',
      _matchText: 'Γούναρη 58, Πάτρα', lat: 1, lon: 1 }]);
    app.App.onAddrInput('Γούναρη 58');
    await new Promise(r => setTimeout(r, 400));
    const last = drawn[drawn.length - 1];
    assert.equal(last.length, 1, `duplicates should be dropped: ${JSON.stringify(last.map(r=>r.name))}`);
  });

  test('between two equally relevant answers, the precise one ranks first', async () => {
    // Both name the same street and number, so the relevance score ties. What
    // separates them is that one resolved to a building. A tie used to fall
    // through to distance from home, which says nothing about precision.
    const app = loadApp();
    const { drawn } = stub(app);
    app.App._searchHere = async () => ([{ name: 'Γούναρη 58, Ρίο',
      _matchText: 'Γούναρη 58, Ρίο', lat: 38.30, lon: 21.78 }]);
    app.App._geocodeHereForSuggest = async () => ([{ name: 'Γούναρη 58, Πάτρα',
      _matchText: 'Γούναρη 58, Πάτρα', _precise: true, lat: 38.90, lon: 22.50 }]);
    app.setState({ coords: { home: { lat: 38.246, lon: 21.734 } } });

    app.App.onAddrInput('Γούναρη 58');
    await new Promise(r => setTimeout(r, 400));
    const last = drawn[drawn.length - 1];
    assert.equal(last[0]._precise, true,
      `the building-level answer must win the tie, got ${JSON.stringify(last.map(r=>r.name))}`);
  });

  test('one endpoint failing does not lose the other', async () => {
    const app = loadApp();
    const { drawn } = stub(app);
    app.App._geocodeHereForSuggest = async () => { throw new Error('down'); };
    app.App.onAddrInput('Γούναρη 58');
    await new Promise(r => setTimeout(r, 400));
    const last = drawn[drawn.length - 1];
    assert.ok(last && last.length, 'autosuggest results must still be shown');
  });
});

describe('the client card shows every free stretch', () => {
  test('two stretches on one day are both listed', () => {
    const app = loadApp({ realRender: true });
    const S = app.Scheduler;
    const st = student('k', { name: 'Κατσαρός', days: [2] });
    st.availability[2] = { on: true, start: '20:00', end: '22:00',
      windows: [[S.toMin('16:00'), S.toMin('17:30')], [S.toMin('20:00'), S.toMin('22:00')]] };
    app.setState({ students: [st], schedule: {}, settings: settings(), coords: {} });
    const html = app.App.studentCard(st);
    assert.ok(html.includes('16:00–17:30'), 'the earlier stretch must be on the card');
    assert.ok(html.includes('20:00–22:00'));
  });
});

// ---------------------------------------------------------------------------
// Kilometres that follow the schedule
// ---------------------------------------------------------------------------

describe('the kilometres on screen belong to the schedule on screen', () => {
  // The week's kilometres were a number stored at the end of a full
  // calculation, and the Route screen kept a stored road route per day. Neither
  // remembered which schedule it was computed for, so a hand swap, a move, a
  // filled gap or a break left both showing the OLD figures beside the NEW
  // lessons.

  function world() {
    const app = loadApp({ realRender: true });
    const cfg = settings({ workDays: [1, 2] });
    const sts = [student('a'), student('b'), student('c')];
    const coords = { home: { lat: 38.240, lon: 21.730 }, a: { lat: 38.241, lon: 21.731 },
      b: { lat: 38.300, lon: 21.790 }, c: { lat: 38.242, lon: 21.732 } };
    app.setState({ students: sts, settings: cfg, coords, jobs: [],
      schedule: { 1: [slot('a', '17:00', '18:00', { address: 'addr-a' }), slot('b', '18:40', '19:40', { address: 'addr-b' })],
                  2: [slot('c', '17:00', '18:00', { address: 'addr-c' })] },
      travelMatrix: null, travelMatrixPeak: null, travelMatrixOffPeak: null });
    return app;
  }

  test('the fingerprint changes when a lesson moves in time, day or place', () => {
    const app = world();
    const A = app.App;
    const base = A.scheduleKey();
    app.state.schedule[1][1].start = '18:45'; app.state.schedule[1][1].end = '19:45';
    assert.notEqual(A.scheduleKey(), base, 'a different time is a different schedule');
    app.state.schedule[1][1].start = '18:40'; app.state.schedule[1][1].end = '19:40';
    assert.equal(A.scheduleKey(), base, 'and putting it back restores the fingerprint');

    app.state.coords.b = { lat: 38.31, lon: 21.79 };
    assert.notEqual(A.scheduleKey(), base, 'a client who moved changes the kilometres too');
    app.state.coords.b = { lat: 38.300, lon: 21.790 };

    app.state.schedule[2] = [app.state.schedule[1].pop()];
    assert.notEqual(A.scheduleKey(), base, 'a lesson on another day is a different week');
  });

  test('the order the lessons are stored in does not matter, only the day they describe', () => {
    const app = world();
    const base = app.App.scheduleKey();
    app.state.schedule[1].reverse();
    assert.equal(app.App.scheduleKey(), base);
  });

  test('right after a change the figure is the new schedule\'s, not the old one\'s', () => {
    const app = world();
    const A = app.App;
    // A stored figure for the schedule as it WAS.
    app.state._kmCache = { key: A.scheduleKey(), km: 999, real: true };
    assert.equal(A.currentKm().km, 999, 'while nothing changed it is used');

    app.state.schedule[1].pop();                        // b is taken off Monday
    const now = A.currentKm();
    assert.notEqual(now.km, 999, 'the old figure must not be shown beside the new lessons');
    assert.equal(now.real, false, 'it is the immediate straight-line one, and says so');
    assert.ok(now.km > 0 && now.km < 50);
  });

  test('the road figure replaces the estimate once it arrives, and redraws', async () => {
    const app = world();
    const A = app.App;
    A._kmOf = async () => 42.5;
    let redrawn = 0;
    A.renderHome = () => { redrawn++; };
    app.state.currentScreen = 'home';
    A.currentKm();                                       // asks for it
    await new Promise(r => setTimeout(r, 500));
    const after = A.currentKm();
    assert.equal(after.km, 42.5);
    assert.equal(after.real, true);
    assert.equal(redrawn, 1, 'the screen must be redrawn when the real figure lands');
  });

  test('a road figure that arrives after the schedule changed again is thrown away', async () => {
    const app = world();
    const A = app.App;
    let release;
    A._kmOf = () => new Promise(r => { release = r; });
    app.state.currentScreen = 'home';
    A.renderHome = () => {};
    A.currentKm();                                       // starts asking about schedule 1
    await new Promise(r => setTimeout(r, 450));          // the request is now in flight
    app.state.schedule[1].pop();                         // the user changes something
    release(777);                                        // the OLD answer finally lands
    await new Promise(r => setTimeout(r, 50));
    const now = A.currentKm();
    assert.notEqual(now.km, 777, 'an answer about a schedule that no longer exists must be ignored');
  });

  test('a late answer cannot evict a good figure for the schedule that is on screen', async () => {
    // Stored under its own fingerprint, a stale answer could never be MISTAKEN
    // for the current one. What it could still do is take the single cache slot
    // and push out a correct figure that had already been worked out for the
    // schedule now showing, dropping the screen back to a straight-line guess.
    const app = world();
    const A = app.App;
    let release;
    A._kmOf = () => new Promise(r => { release = r; });
    app.state.currentScreen = 'home';
    A.renderHome = () => {};
    A.currentKm();                                       // asks about the first schedule
    await new Promise(r => setTimeout(r, 450));
    app.state.schedule[1].pop();                         // the schedule changes...
    app.state._kmCache = { key: A.scheduleKey(), km: 5.5, real: true };   // ...and its figure is known
    release(777);                                        // the OLD answer lands last
    await new Promise(r => setTimeout(r, 50));
    const now = A.currentKm();
    assert.equal(now.km, 5.5, 'the good figure must still be there');
    assert.equal(now.real, true);
  });

  test('a day\'s stored route is used only while that day is unchanged', () => {
    const app = world();
    const A = app.App;
    app.state.routeResults = { 1: { stops: [], totalKm: 10, totalMinutes: 20, fuelCost: '1.00', _key: A.dayKey(1) } };
    assert.ok(A.routeFor(1), 'unchanged, so it is still good');
    app.state.schedule[1][1].start = '19:00'; app.state.schedule[1][1].end = '20:00';
    assert.equal(A.routeFor(1), null, 'a lesson moved on that day, so the stored route is stale');
    assert.equal(A.routeFor(2), null, 'and a day never computed has none');
  });

  test('changing ONE day leaves the other day\'s route alone', () => {
    const app = world();
    const A = app.App;
    app.state.routeResults = {
      1: { stops: [], totalKm: 10, _key: A.dayKey(1) },
      2: { stops: [], totalKm: 5, _key: A.dayKey(2) },
    };
    app.state.schedule[1][1].start = '19:00'; app.state.schedule[1][1].end = '20:00';
    assert.equal(A.routeFor(1), null);
    assert.ok(A.routeFor(2), 'Tuesday did not change, so its route is still right');
  });

  test('the home screen shows the current schedule\'s kilometres', () => {
    const app = world();
    const A = app.App;
    const boxes = {};
    app.ctx.document.getElementById = (id) => (boxes[id] = boxes[id] ||
      { textContent: '', innerHTML: '', style: {}, classList: { add() {}, remove() {} } });
    app.state._kmCache = { key: A.scheduleKey(), km: 123.4, real: true };
    A.renderHome();
    assert.match(boxes['screen-home'].innerHTML, /123\.4/, 'a stored figure for this schedule is shown');

    app.state.schedule[1].pop();
    A.renderHome();
    assert.doesNotMatch(boxes['screen-home'].innerHTML, /123\.4/,
      'after a change the old figure must be gone from the screen');
  });

  test('a stored route is stamped with the day it was computed for', () => {
    // The two places that store a route must both record the fingerprint, or
    // routeFor can never accept them and the screen recalculates forever.
    const fs = require('fs');
    const { APP_FILE } = require('./harness');
    const src = require('./harness').appSource();
    const stores = src.match(/state\.routeResults\[day\]\s*=\s*\{[^}]*\}/g) || [];
    assert.equal(stores.length, 2, 'there are two places a route is stored');
    for (const st of stores) assert.match(st, /_key:\s*this\.dayKey\(day\)/, `unstamped: ${st.slice(0, 60)}`);
  });
});
