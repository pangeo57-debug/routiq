const { test } = require('node:test');
const assert = require('node:assert');
const { appSource } = require('./harness');

test('swipe-left delete always asks first, and "No" puts the row back', () => {
  const src = appSource();
  const i = src.indexOf("_swipeAction(spec, dir){");
  const body = src.slice(i, i + 1800);
  assert.match(body, /state\.confirmCancel = \(\) => this\._rerenderAll\(\)/);
  assert.match(body, /this\.confirm\(t\('confirm_remove_title'\)/);
  // no left-swipe branch calls a delete directly any more
  assert.ok(!/if\(kind === 'student'\) return this\.swipeDeleteStudent/.test(body));
  assert.match(src, /confirmReject\(\)\{[\s\S]*?if\(c\) c\(\);/);
});

test('a tap outside a sheet closes it; an unsaved client form asks first', () => {
  const src = appSource();
  assert.match(src, /_outsideTaps\(\)\{/);
  assert.ok(!/drawer-student-overlay'\)\.addEventListener\('click'/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'toast.js'), 'utf8')), 'no second handler closing the client form without asking');
  assert.match(src, /if\(this\._formDirty\)/);
  assert.match(src, /form_discard_title/);
  assert.match(src, /querySelectorAll\('\.student-body\.open'\)/);
});

test('client photo: square 192 px JPEG, on the record, off the diagnostic file', () => {
  const src = appSource();
  assert.match(src, /const S = 192/);
  assert.match(src, /toDataURL\('image\/jpeg', 0\.8\)/);
  assert.match(src, /photo: this\._formPhoto \|\| undefined/);
  const i = src.indexOf('diagnosticSnapshot(){');
  assert.ok(!/photo/.test(src.slice(i, i + 3000)), 'the diagnostic file must not carry pictures');
});

test('the person can set their own profile picture from the profile sheet', () => {
  const src = appSource();
  assert.match(src, /_pickProfilePhoto\(input\)/);
  assert.match(src, /state\.settings\.profilePhoto = d/);
  assert.match(src, /class="profile-btn\$\{pic \? ' has-photo'/);
});

test('photo of notes: sent as one shrunk JPEG, asked once, nothing applied by itself', async () => {
  const src = appSource();
  assert.match(src, /1600 \/ Math\.max\(img\.naturalWidth, img\.naturalHeight\)/);
  assert.match(src, /state\.settings\.notesPhoto === true/);
  assert.match(src, /notes_ask_title/);
  // each line is applied only by its own button, through the normal sentence step
  assert.match(src, /_notesApply\(i\)\{[\s\S]*?this\.homeQuickAdd\('nl-' \+ i\)/);
});

test('AiAssist.readNotes sends only the image, and tells a limit from a failure', () => {
  const src = appSource();
  const i = src.indexOf('async readNotes(image){');
  const body = src.slice(i, i + 900);
  assert.match(body, /JSON\.stringify\(\{ image \}\)/, 'the image and nothing else');
  assert.match(body, /res\.status === 429\) return \{ error: 'limit' \}/);
  assert.match(body, /filter\(l => typeof l === 'string'/);
});

test('the page knows its build and says when a newer one is up', () => {
  const src = appSource();
  assert.match(src, /const APP_BUILD = ''/);
  assert.match(src, /fetch\('version\.json\?x=' \+ Date\.now\(\), \{ cache: 'no-store' \}\)/);
  assert.match(src, /latest === APP_BUILD\) return/);
  const wf = require('fs').readFileSync(require('path').join(__dirname, '..', '.github', 'workflows', 'pages.yml'), 'utf8');
  assert.match(wf, /Stamp the build/);
  assert.match(wf, /APP_BUILD = '\$B'/);
});
