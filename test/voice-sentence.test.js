const { test } = require('node:test');
const assert = require('node:assert');
const { loadApp } = require('./harness');
const app = loadApp();
const N = (x) => JSON.parse(JSON.stringify(app.ClientCommand.parseNew('νέος πελάτης ' + x, ['Μαθηματικά'])));

test('one sentence gives name, address, phone and the only-these-days limits', () => {
  const d = N('Μαρία Παπαδοπούλου Κορίνθου 12 Πάτρα Τρίτη και Πέμπτη μετά τις 5 δύο φορές την εβδομάδα 45 λεπτά 694 123 4567');
  assert.equal(d.name, 'Μαρία Παπαδοπούλου');
  assert.equal(d.address, 'Κορίνθου 12 Πάτρα', 'days do not leak into the address');
  assert.equal(d.phone, '6941234567');
  assert.deepStrictEqual(d.canDays, [2, 4]);
  assert.deepStrictEqual(d.cannot, [{ days: [2, 4], start: 0, end: 17 * 60 }]);
  assert.equal(d.perWeek, 2); assert.equal(d.minutes, 45);
});
test('"μπορεί … από τις 4 μέχρι τις 8" limits both ends', () => {
  const d = N('Γιάννης Νικολάου Μαιζώνος 45 Πάτρα μπορεί Δευτέρα Τετάρτη από τις 4 μέχρι τις 8 μία ώρα');
  assert.deepStrictEqual(d.canDays, [1, 3]);
  assert.deepStrictEqual(d.cannot, [{ days: [1, 3], start: 0, end: 16 * 60 }, { days: [1, 3], start: 20 * 60, end: 1439 }]);
  assert.equal(d.address, 'Μαιζώνος 45 Πάτρα');
});
test('"Σάββατο πρωί 10 με 12" means 10 to 12, not the whole morning', () => {
  const d = N('Κώστας Ιωάννου Γούναρη 100 Πάτρα Σάββατο πρωί 10 με 12 μια φορά 90 λεπτά');
  assert.deepStrictEqual(d.cannot, [{ days: [6], start: 0, end: 600 }, { days: [6], start: 720, end: 1439 }]);
});
test('"δεν μπορεί" still works and is not read as "can"', () => {
  const d = N('Ελένη Γεωργίου Αγίου Νικολάου 8 Ρίο δεν μπορεί Παρασκευή');
  assert.equal(d.canDays, undefined);
  assert.deepStrictEqual(d.cannot, [{ days: [5], start: null, end: null }]);
});

// "Never" and "can" said together, in any order — each part keeps its own meaning.
const has = (d, days, start, end) => d.cannot.some(c => JSON.stringify(c.days) === JSON.stringify(days) && c.start === start && c.end === end);
const ALL = [1, 2, 3, 4, 5, 6, 7];

test('"can" and "cannot" in one sentence: each keeps its own meaning', () => {
  const d = N('Γιώργος Κωστόπουλος, Αρέθα 12 Πάτρα, 6912345678, μπορεί Δευτέρα και Τετάρτη μετά τις 5, δεν μπορεί Παρασκευή');
  assert.deepStrictEqual(d.canDays, [1, 3]);
  assert.ok(has(d, [5], null, null), 'Friday: the whole day');
  assert.ok(has(d, [1, 3], 0, 1020), 'Monday and Wednesday: not before 17:00');
});

test('"ποτέ Σάββατο" is a cannot, never a can-day (it used to become the opposite)', () => {
  const d = N('Νίκος Ιωάννου, ποτέ Σάββατο, μπορεί μόνο απογεύματα, μία ώρα');
  assert.ok(has(d, [6], null, null));
  assert.ok(!(d.canDays || []).includes(6));
  assert.ok(has(d, ALL, 0, 780), 'afternoons only: nothing before 13:00 on any day');
  assert.equal(d.minutes, 60);
});

test('"ποτέ το πρωί" blocks the morning of every day; "ποτέ δεν μπορεί Τρίτη" blocks Tuesday', () => {
  const d = N('Μαρία Παππά Ερμού 45, δύο φορές, ποτέ δεν μπορεί Τρίτη, ποτέ το πρωί, μπορεί Πέμπτη 5 με 7');
  assert.ok(has(d, [2], null, null));
  assert.ok(has(d, ALL, 0, 780));
  assert.deepStrictEqual(d.canDays, [4]);
  assert.ok(has(d, [4], 0, 1020) && has(d, [4], 1140, 1439), 'Thursday only 17–19');
});

test('"δεν μπορεί Δευτέρα και Τρίτη πριν τις 4": the time is kept, not turned into the whole day', () => {
  const d = N('Ελένη Δημητρίου, δεν μπορεί Δευτέρα και Τρίτη πριν τις 4, μπορεί Τετάρτη όλη μέρα');
  assert.ok(has(d, [1, 2], 0, 960));
  assert.deepStrictEqual(d.canDays, [3]);
});

test('a list of can-days followed by "ποτέ Πέμπτη" keeps Thursday out of the can-days', () => {
  const d = N('Κώστας, μπορεί Δευτέρα, Τετάρτη, Παρασκευή, ποτέ Πέμπτη');
  assert.deepStrictEqual(d.canDays, [1, 3, 5]);
  assert.ok(has(d, [4], null, null));
});
test('comments said with a client are kept as notes, nothing lost', () => {
  const d = N('Κώστας Βαλουξής Αράτου 55 Πάτρα 2 ώρες δεν μπορεί Τρίτη, έχει σκύλο και θέλει βοήθεια στα κλάσματα');
  assert.equal(d.note, 'έχει σκύλο και θέλει βοήθεια στα κλάσματα');
  assert.equal(d.cannot.length, 1); assert.equal(d.address, 'Αράτου 55 Πάτρα');
  const m = N('Μαρία Παππά Ερμού 12 μιάμιση ώρα 2 φορές την εβδομάδα σημείωση κουδούνι Παππά 3ος όροφος');
  assert.equal(m.note, 'κουδούνι Παππά 3ος όροφος', 'after "σημείωση": read as said, not as an address');
  assert.equal(m.address, 'Ερμού 12'); assert.equal(m.minutes, 90);
  assert.equal(N('Γιώργος Κολυμπήτρας Κορίνθου 5 μία ώρα ποτέ Σάββατο').note, undefined, 'nothing left, no note');
  const st = app.App.clientFromDraft(d, null);
  assert.equal(st.notes, 'έχει σκύλο και θέλει βοήθεια στα κλάσματα');
  assert.ok(app.App._draftLines(d, st, true).some(([k, v]) => v === d.note), 'the card shows the note');
});
test('"καινούριος πελάτης" starts a new client like "νέος πελάτης"', () => {
  const d = JSON.parse(JSON.stringify(app.ClientCommand.parseNew('καινούριος πελάτης Σπύρος Μαργαρίτης Ακρωτηρίου 47 Πάτρα μία ώρα', [])));
  assert.equal(d.name, 'Σπύρος Μαργαρίτης'); assert.equal(d.address, 'Ακρωτηρίου 47 Πάτρα');
});
