// Combining two people's changes to one checklist (lib/checklist-merge.mjs).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyChecklist, mergeChecklist, sameChecklist } from '../lib/checklist-merge.mjs';

const list = parts => ({ ...emptyChecklist(), ...parts });
const merge = (base, mine, theirs) => mergeChecklist(list(base), list(mine), list(theirs));
const same = (got, want) => assert.ok(sameChecklist(got, list(want)), JSON.stringify(got));

describe('merging two checklists', () => {
  test('marks on different items are all kept', () => {
    same(merge({ c: [0, 5] }, { c: [0, 1] }, { c: [0, 5], s: [2] }), { c: [0, 1], s: [2] });
  });
  test('on the same item, mine wins and it is never both checked and skipped', () => {
    same(merge({}, { s: [3] }, { c: [3] }), { s: [3] });
    same(merge({ c: [3] }, {}, { c: [3] }), {});
  });
  test('what I did not touch stays as they left it', () => {
    same(merge({ c: [1], notes: { 1: 'red' } }, { c: [1], notes: { 1: 'red' } }, { notes: { 1: 'green' } }), { notes: { 1: 'green' } });
  });
  test('notes, quantities and prices merge per item, and a price stays with its quantity', () => {
    same(merge({ qtys: { 0: 1 }, prices: { 0: 2 } }, { qtys: { 0: 3 }, prices: { 0: 6 }, notes: { 2: 'ripe' } },
      { qtys: { 0: 1 }, prices: { 0: 5, 1: 9 } }), { qtys: { 0: 3 }, prices: { 0: 6, 1: 9 }, notes: { 2: 'ripe' } });
    same(merge({ notes: { 1: 'a' } }, {}, { notes: { 1: 'a', 2: 'b' } }), { notes: { 2: 'b' } });
    same(merge({ prices: {} }, { prices: { 0: 0 } }, {}), { prices: { 0: 0 } }); // free is a price
  });
  test('added items: both kept, edits to one combined, removals respected', () => {
    const milk = { n: 'Milk', p: 4, st: '' }, ice = { n: 'Ice', p: null, st: '' }, tea = { n: 'Tea', p: 3, st: '' };
    same(merge({ x: [milk] }, { x: [milk, ice] }, { x: [milk, tea] }), { x: [milk, tea, ice] });
    same(merge({ x: [milk] }, { x: [{ ...milk, st: 'c' }] }, { x: [{ ...milk, note: 'oat' }] }), { x: [{ ...milk, st: 'c', note: 'oat' }] });
    same(merge({ x: [milk, tea] }, { x: [tea] }, { x: [milk, tea, ice] }), { x: [tea, ice] });
    same(merge({ x: [milk] }, { x: [{ ...milk, st: 'c' }] }, {}), {}); // they removed it
    same(merge({}, { x: [milk] }, { x: [{ ...milk, n: 'milk' }] }), { x: [{ ...milk, n: 'milk' }] }); // both added it
  });
  test('two added items with the same name stay separate', () => {
    const a = { n: 'Milk', st: '' };
    same(merge({ x: [a] }, { x: [a, { ...a, st: 'c' }] }, { x: [a] }), { x: [a, { ...a, st: 'c' }] });
  });
  test('sending the same changes again changes nothing', () => {
    const base = list({ c: [1] }), mine = list({ c: [2], x: [{ n: 'Ice', st: '' }], notes: { 2: 'x' } });
    const once = mergeChecklist(base, mine, list({ c: [1, 4] }));
    same(mergeChecklist(base, mine, once), once);
  });
  test('event prep lists, whose marks are text, merge too', () => {
    same(merge({ c: [] }, { c: ['0'] }, { c: ['3'] }), { c: ['3', '0'] });
  });
  test('missing parts are fine, and the inputs are not changed', () => {
    const base = {}, mine = { c: [1] }, theirs = { v: 1, c: [0] };
    assert.deepEqual(mergeChecklist(base, mine, theirs).c, [0, 1]);
    assert.deepEqual([base, mine, theirs], [{}, { c: [1] }, { v: 1, c: [0] }]);
  });
});
