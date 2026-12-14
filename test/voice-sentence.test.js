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
