'use strict';
// llms.txt: what AI assistants read about RoutePal. Only claims that were measured.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');

test('llms.txt follows the format and makes only the agreed claims', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'landing', 'llms.txt'), 'utf8');
  assert.match(s, /^# RoutePal\n\n> /, 'title, then a one-paragraph summary');
  assert.ok(/\(\{\{SITE\}\}\/app\)/.test(s), 'links use the build-time site address');
  assert.ok(!/12[.,]5|133[.,]3|10–20%|57%/.test(s), 'no retired or built-example numbers');
  assert.ok(/30–40%/.test(s) && /25–30%/.test(s) && /one real professional/.test(s), 'the agreed claim, with what it rests on');
  assert.ok(!/encrypted before it leaves/i.test(s), 'accounts can be decrypted by the server: do not say otherwise');
});
