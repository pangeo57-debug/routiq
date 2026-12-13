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
