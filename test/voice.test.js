const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp } = require('./harness');

function world(ua){
  const app = loadApp();
  const toasts = [], recs = [];
  app.Toast.show = (m) => toasts.push(m);
  app.ctx.navigator.userAgent = ua || 'Mozilla/5.0 (Linux; Android 14)';
  app.ctx.window.webkitSpeechRecognition = function(){ this.start = () => {}; this.stop = () => { this.onend && this.onend(); }; recs.push(this); };
  return { app, toasts, recs };
}
const res = (txt, fin) => { const r = [{ transcript: txt }]; r.isFinal = fin; return r; };

test('what is heard is done when listening ends, without repeated words', () => {
  const { app, recs } = world();
  let text = '', done = null;
  const rec = app.App._listen({ onText: (s) => { text = s; }, onDone: (s) => { done = s; } });
  assert.equal(recs[0].continuous, true, 'off iPhone it listens until the second tap');
  rec.onresult({ resultIndex: 0, results: [res('φαρμακείο', true)] });
  rec.onresult({ resultIndex: 1, results: [res('φαρμακείο', true), res('τράπεζα', false)] });
  assert.equal(text, 'φαρμακείο τράπεζα');
  rec.stop();
  assert.equal(done, 'φαρμακείο τράπεζα');
});

test('on iPhone it listens once, and says why when the home-screen app has no voice', () => {
  const { app, toasts, recs } = world('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
  const rec = app.App._listen({ onText(){}, onDone(){} });
  assert.equal(recs[0].continuous, false);
  rec.onerror({ error: 'service-not-allowed' });
  assert.equal(toasts[0], app.ctx.t('voice_ios_app'));
  rec.onerror({ error: 'no-speech' });
  assert.equal(toasts.length, 1, 'silence is not an error message');
});

test('every other failure is shown with its code', () => {
  const { app, toasts } = world();
  const rec = app.App._listen({ onText(){}, onDone(){} });
  rec.onerror({ error: 'network' });
  assert.match(toasts[0], /network/);
});

test('on iPhone a pause does not end it: it starts again and keeps what was said', () => {
  const { app, recs } = world('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
  let starts = 0, done = null;
  const rec = app.App._listen({ onText(){}, onDone: (s) => { done = s; } });
  const r0 = recs[0]; r0.start = () => { starts++; };
  rec.onresult({ resultIndex: 0, results: [res('γιατρός', true)] });
  r0.onend();
  assert.equal(starts, 1, 'started again after the pause');
  assert.equal(done, null);
  rec.onresult({ resultIndex: 0, results: [res('στις δώδεκα', true)] });
  rec.stop();
  assert.equal(done, 'γιατρός στις δώδεκα');
});

test('after a failure, what was half heard is not acted on', () => {
  const { app } = world();
  let done = 'x';
  const rec = app.App._listen({ onText(){}, onDone: (s) => { done = s; } });
  rec.onresult({ resultIndex: 0, results: [res('διάγραψε τον', true)] });
  rec.onerror({ error: 'network' });
  rec.onend();
  assert.equal(done, '');
});

test('home is never blank: a failed drawing shows the error and is logged', () => {
  // The harness stubs renderHome, so the wrapper is checked in the source.
  const src = require('./harness').appSource();
  assert.match(src, /renderHome\(\)\{\s*try\{\s*this\._renderHome\(\);[\s\S]*?home-sheet[\s\S]*?catch\(e\)\{[\s\S]*?ErrorLog\.add\('home: '[\s\S]*?home_broken_title/);
});

test('a pause after the name does not end it: if the listener refuses to restart, a fresh one takes over and every word is kept', async () => {
  const { app, recs } = world('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
  let done = null, started2 = 0;
  const rec = app.App._listen({ onText(){}, onDone: (s) => { done = s; } });
  const r0 = recs[0];
  r0.start = () => { throw new Error('InvalidStateError'); };       // the first one will not start again
  rec.onresult({ resultIndex: 0, results: [res('Γιώργος Κωστόπουλος', true)] });
  r0.onend();                                                       // the pause
  await new Promise(r => setTimeout(r, 400));
  assert.equal(recs.length, 2, 'a new listener was made');
  assert.equal(done, null, 'and it did not end');
  recs[1].start = () => { started2++; };
  recs[1].onresult({ resultIndex: 0, results: [res('Αρέθα 12', true)] });
  rec.stop();
  assert.equal(done, 'Γιώργος Κωστόπουλος Αρέθα 12', 'the words before and after the pause are both there');
});

test('the client form says "tap and talk", not a paragraph of instructions', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'i18n.js'), 'utf8');
  for (const m of src.matchAll(/form_voice_hint:'((?:[^'\\]|\\.)*)'/g)) assert.ok(m[1].length < 30, m[1]);
});

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';

test('iPhone starts its list again after a pause: the words before the pause are kept', () => {
  const { app } = world(IPHONE);
  let text = '', done = null;
  const rec = app.App._listen({ onText: (s) => { text = s; }, onDone: (s) => { done = s; } });
  rec.onresult({ resultIndex: 0, results: [res('Κώστας Βαλουξής', false)] });
  rec.onresult({ resultIndex: 0, results: [res('Αράτου 55', false)] });     // the list was reset after the pause
  assert.equal(text, 'Κώστας Βαλουξής Αράτου 55');
  rec.stop();
  assert.equal(done, 'Κώστας Βαλουξής Αράτου 55');
});

test('a phrase repeated as it grows is written once', () => {
  const { app } = world(IPHONE);
  let text = '';
  const rec = app.App._listen({ onText: (s) => { text = s; }, onDone(){} });
  rec.onresult({ resultIndex: 0, results: [res('Κώστας', true), res('Κώστας Βαλουξής', false)] });
  assert.equal(text, 'Κώστας Βαλουξής');
  rec.stop();
});

test('iPhone goes deaf after a phrase (no more results, no end): a fresh listener takes over and nothing is lost', async () => {
  const { app, recs } = world(IPHONE);
  let done = null;
  const rec = app.App._listen({ onText(){}, onDone: (s) => { done = s; } });
  rec.onresult({ resultIndex: 0, results: [res('Κώστας Βαλουξής', true)] });   // then silence from the listener
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(recs.length, 2, 'a new listener was started');
  rec.onresult({ resultIndex: 0, results: [res('παλιό', true)] });           // the old one no longer counts
  recs[1].onresult({ resultIndex: 0, results: [res('Αράτου 55', true)] });
  rec.stop();
  assert.equal(done, 'Κώστας Βαλουξής Αράτου 55');
});
