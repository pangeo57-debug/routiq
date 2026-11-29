'use strict';
// A first open abroad: the phone's language and region pick the app's
// language and the calling code for WhatsApp, instead of Greek and +30.
const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp } = require('./harness');

test('language and calling code come from the phone', () => {
  const { App } = loadApp();
  assert.deepEqual({ ...App.guessLocale(['el-GR']) }, { language: 'el', countryCode: '30' });
  assert.deepEqual({ ...App.guessLocale(['de-DE', 'en-US']) }, { language: 'de', countryCode: '49' });
  assert.deepEqual({ ...App.guessLocale(['de-AT']) }, { language: 'de', countryCode: '43' });
  assert.deepEqual({ ...App.guessLocale(['fr-BE']) }, { language: 'fr', countryCode: '32' });
  assert.deepEqual({ ...App.guessLocale(['en-GB']) }, { language: 'en', countryCode: '44' });
  assert.deepEqual({ ...App.guessLocale(['el-CY']) }, { language: 'el', countryCode: '357' });
  assert.deepEqual({ ...App.guessLocale(['it-IT']) }, { language: 'en', countryCode: '39' }, 'no Italian yet: English, Italian code');
  assert.deepEqual({ ...App.guessLocale(['nl']) }, { language: 'en', countryCode: '31' }, 'no region at all: from the language');
  assert.deepEqual({ ...App.guessLocale(['de']) }, { language: 'de', countryCode: '49' });
  assert.deepEqual({ ...App.guessLocale([]) }, { language: 'el', countryCode: '30' }, 'nothing known: as before');
});
