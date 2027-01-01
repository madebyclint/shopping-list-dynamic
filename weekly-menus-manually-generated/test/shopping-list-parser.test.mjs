import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renameListItem, renameInText, parseShoppingList, normUnit, clNorm, clNormMeal, clParseMeals, findItemIndex, xrayOnList, xrayFindItemIndex } from '../lib/shopping-list-parser.mjs';

describe('parseShoppingList — plain-caps category format (regression: blank checklist)', () => {
  // This is the exact shape that shipped 2026-09 and broke the Live
  // Checklist twice: an "## " title line before any items (bug #1, fixed in
  // 8f0650f) and plain all-caps "🥬 PRODUCE" headers instead of bold ones
  // (bug #2, fixed in b35b347).
  const md = `## Shopping List — Week of Sep 22, 2026 — $185.17

🥬 PRODUCE
- Scallions — Hot Pot — 1 bunch — $1.29 — $1.29
- Shiitake mushrooms — Hot Pot — 1 pack — $3.49 — $3.49

Category Subtotal: $84.59

---

🥩 REFRIGERATED / PROTEIN
- Cheddar cheese, sliced — Beef Sliders — 8 oz — $3.49 — $3.49

Category Subtotal: $24.45

---
**Total: $185.17**`;

  test('does not go blank on a leading H2 title line', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.length, 3);
  });

  test('recognizes plain all-caps headers as subgroups', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.find(i => i.displayName === 'Scallions').subgroup, 'PRODUCE');
    assert.equal(items.find(i => i.displayName === 'Cheddar cheese, sliced').subgroup, 'REFRIGERATED / PROTEIN');
  });

  test('takes the last $amount on the line as price (the line total)', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.find(i => i.displayName === 'Shiitake mushrooms').price, 3.49);
  });

  test('is not organized by store ("### Store" trip sections)', () => {
    const { hasStoreSections } = parseShoppingList(md);
    assert.equal(hasStoreSections, false);
  });
});

describe('parseShoppingList — bold-category format (older weeks)', () => {
  const md = `# Shopping List — Aug 3–7, 2026

> Spaghetti, wings & artichokes.

---

🥩 **MEAT & SEAFOOD**

- Ground beef (1 lb) — Mon spaghetti — ~$6.00
- Beef short ribs (2 lb) — Wed Maggi ribs — ~$14.00

Meat & Seafood Subtotal: **~$20.00**

---

🥬 **PRODUCE**

- Lemon (1) — ~$0.75

Produce Subtotal: **~$0.75**

---

**Estimated Total: ~$20.75**`;

  test('parses all items across bold-category sections', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.length, 3);
  });

  test('extracts quantity and unit from a leading parenthetical', () => {
    // displayName in this format keeps the parenthetical (only the
    // "meal" — everything after " — " — is stripped); qtyN/unit are parsed
    // from it separately.
    const { items } = parseShoppingList(md);
    const beef = items.find(i => i.displayName === 'Ground beef (1 lb)');
    assert.ok(beef, 'expected a "Ground beef (1 lb)" item');
    assert.equal(beef.qtyN, 1);
    assert.equal(beef.unit, 'lb');
  });

  test('strips the ~ and takes the price after the last dash', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.find(i => i.displayName === 'Ground beef (1 lb)').price, 6.00);
  });

  test('a trailing "## " (H1 here, but same idea) heading after items does not affect parsing', () => {
    // The doc's own H1 title comes before any items, and no "## " heading
    // ever appears, so subgroup grouping should still work end-to-end.
    const { items } = parseShoppingList(md);
    assert.equal(items.find(i => i.displayName === 'Lemon (1)').subgroup, 'PRODUCE');
  });
});

describe('parseShoppingList — "## Shopping List by Trip" store format', () => {
  const md = `## Shopping List by Trip

### Trader Joe's

**Produce**

- Eggs (1 dozen) — Mon omelets — $4.00

### Costco

- Paper towels (1 pack) — household — $12.00
`;

  test('groups items under their store', () => {
    const { items, hasStoreSections } = parseShoppingList(md);
    assert.equal(hasStoreSections, true);
    assert.equal(items.find(i => i.displayName === 'Eggs').store, "Trader Joe's");
    assert.equal(items.find(i => i.displayName === 'Paper towels').store, 'Costco');
  });

  test('captures a bold subgroup header inside a store section', () => {
    const { items } = parseShoppingList(md);
    assert.equal(items.find(i => i.displayName === 'Eggs').subgroup, 'Produce');
  });

  test('deduplicates the same item repeated across store sections', () => {
    const dupeMd = `## Shopping List by Trip

### Store A
- Eggs (1 dozen) — Mon omelets — $4.00

### Store B
- Eggs (1 dozen) — Mon omelets — $4.00
`;
    const { items } = parseShoppingList(dupeMd);
    assert.equal(items.length, 1);
  });
});

describe('parseShoppingList — edge cases', () => {
  test('empty markdown produces an empty item list, not an error', () => {
    const { items } = parseShoppingList('');
    assert.deepEqual(items, []);
  });

  test('markdown with no bullet items produces an empty item list', () => {
    const { items } = parseShoppingList('# Shopping List\n\nNothing to buy this week.');
    assert.deepEqual(items, []);
  });

  test('a "## " summary heading after items truncates everything after it', () => {
    const md = `**GROCERIES**

- Milk — weekly — $4.00

## Totals

- This should not be parsed as an item — $999.00`;
    const { items } = parseShoppingList(md);
    assert.equal(items.length, 1);
    assert.equal(items[0].displayName, 'Milk');
  });

  test('falls back to a persisted master price when the line has no $amount', () => {
    const md = `**PANTRY**

- Rice`;
    const { items } = parseShoppingList(md, { persistedPrices: { rice: 2.5 } });
    assert.equal(items[0].price, 2.5);
  });
});

describe('parseShoppingList — saved (permanent) prices', () => {
  // Same shape as the real weekly lists: an estimate section, then the trip section.
  const list = (estimate, trip) => `## Shopping List — Week of Dec 28, 2026 — $10.00

🥬 PRODUCE
${estimate}

## Shopping List by Trip

### Brooklyn market

${trip}`;
  const first = (md, persistedPrices) => parseShoppingList(md, { persistedPrices }).items[0];
  const grapes = list('- Grapes — Ragu — 2 lb — $3.50/lb — $7.00', '- Grapes (2 lb) — Ragu');

  test('multiplies a per-unit price by the quantity (regression: qty was ignored)', () => {
    const item = first(grapes, { grapes: { price: 4, unit: 'lb' } });
    assert.equal(item.price, 8);
    assert.equal(item.unitCost, 4);
  });

  test('treats unit spellings as the same unit', () => {
    const md = list('- Green onions — Noodles — 2 bunches — $1.50 — $3.00', '- Green onions (2 bunches) — Noodles');
    assert.equal(first(md, { 'green onions': { price: 2, unit: 'bunch' } }).price, 4);
  });

  test('keeps the list estimate when the units differ', () => {
    assert.equal(first(grapes, { grapes: { price: 4, unit: 'bag' } }).price, 7);
  });

  test('counts a bare number as "each"', () => {
    const md = list('- Eggplant — Satay — 2 — $3.00 — $6.00', '- Eggplant (2) — Satay');
    assert.equal(first(md, { eggplant: { price: 2.5, unit: 'each' } }).price, 5);
    assert.equal(first(md, { eggplant: { price: 2.5, unit: 'lb' } }).price, 6);
  });

  test('does not guess when the quantity has a unit it cannot read', () => {
    const md = list('- Green beans — Pie — 1¼ lb — $3.99/lb — $4.99', '- Green beans (1¼ lb) — Pie');
    assert.equal(first(md, { 'green beans': { price: 9, unit: 'each' } }).price, 4.99);
  });

  test('fills in the default unit when the list gives no quantity', () => {
    const item = first(list('', '- Grapes — Ragu'), { grapes: { price: 4, unit: 'lb' } });
    assert.equal(item.unit, 'lb');
    assert.equal(item.price, 4);
  });

  test('never multiplies a legacy price that has no unit', () => {
    assert.equal(first(grapes, { grapes: { price: 9, unit: null } }).price, 9);
    assert.equal(first(grapes, { grapes: 9 }).price, 9);
  });

  test('does not leak onto a similarly named item (regression: prefix match)', () => {
    const md = list('- Almond flour — Cake — 1 bag — $11.00 — $11.00', '- Almond flour (1 bag) — Cake');
    assert.equal(first(md, { 'almond milk': { price: 6.49, unit: 'bag' } }).price, 11);
  });

  test('normUnit canonicalizes common spellings', () => {
    const cases = { lbs: 'lb', Pounds: 'lb', bunches: 'bunch', boxes: 'box', loaves: 'loaf', ea: 'each', ct: 'each', packages: 'pack', bags: 'bag', '': '' };
    for (const [input, want] of Object.entries(cases)) assert.equal(normUnit(input), want, input);
  });
});

describe('clNorm / clNormMeal / clParseMeals', () => {
  test('clNorm lowercases and strips punctuation, parens, and trailing meal notes', () => {
    assert.equal(clNorm('Ground Beef (1 lb) — Mon spaghetti'), 'ground beef');
  });

  test('clNormMeal takes the first of a "+" or "/" separated meal list', () => {
    assert.equal(clNormMeal('Seattle Dogs + Pancit Bihon'), 'Seattle Dogs');
    assert.equal(clNormMeal('Persian Kofta Bowls / Lomo Saltado'), 'Persian Kofta Bowls');
  });

  test('clNormMeal strips a trailing filler word after "&"', () => {
    assert.equal(clNormMeal('Grilled Cheese & Soup'), 'Grilled Cheese');
  });

  test('clNormMeal keeps a non-filler word after "&"', () => {
    assert.equal(clNormMeal('Rice & Beans'), 'Rice & Beans');
  });

  test('clParseMeals splits on "+"/"/" and strips trailing parenthetical notes', () => {
    assert.deepEqual(clParseMeals('Seattle Dogs + Pancit Bihon (kale chips)'), [
      { display: 'Seattle Dogs', nameForLink: 'Seattle Dogs' },
      { display: 'Pancit Bihon (kale chips)', nameForLink: 'Pancit Bihon' },
    ]);
  });

  test('clParseMeals returns an empty array for an empty string', () => {
    assert.deepEqual(clParseMeals(''), []);
  });
});

describe('findItemIndex (MCP edit_shopping_list_item / event checklist matcher)', () => {
  const items = [
    { displayName: 'Ground Beef' },
    { displayName: 'Beef short ribs' },
    { displayName: 'Milk' },
    { displayName: '' },
  ];

  test('exact normalized match wins over substring matches', () => {
    assert.equal(findItemIndex(items, 'ground beef'), 0);
    assert.equal(findItemIndex(items, 'MILK!'), 2);
  });

  test('falls back to the longest substring overlap', () => {
    assert.equal(findItemIndex(items, 'short ribs'), 1);
    assert.equal(findItemIndex(items, 'whole milk (1 gal)'), 2);
  });

  test('returns -1 for no match or an empty name, and never matches an empty displayName', () => {
    assert.equal(findItemIndex(items, 'avocado'), -1);
    assert.equal(findItemIndex(items, ''), -1);
    assert.equal(findItemIndex(items, '()'), -1);
  });

  test('indices line up with the Live Checklist when the list has a leading H2 title', () => {
    // Regression: server.mjs used to keep its own parser mirror that treated
    // ANY "## " line as a trailing summary, so a leading title made it find
    // zero items (or, with items before a later title, shifted indices) and
    // edit_shopping_list_item could check off the wrong cart_state index.
    const md = `## Shopping List — Week of Sep 22, 2026

🥬 PRODUCE
- Scallions — Hot Pot — 1 bunch — $1.29 — $1.29
- Shiitake mushrooms — Hot Pot — 1 pack — $3.49 — $3.49

🥩 PROTEIN
- Cheddar cheese, sliced — Beef Sliders — 8 oz — $3.49 — $3.49

## Totals
- Grand total — $8.27`;
    const { items: parsed } = parseShoppingList(md);
    assert.deepEqual(parsed.map(i => i.displayName), ['Scallions', 'Shiitake mushrooms', 'Cheddar cheese, sliced']);
    assert.equal(findItemIndex(parsed, 'cheddar cheese'), 2);
    assert.equal(parsed[2].subgroup, 'PROTEIN');
    assert.equal(findItemIndex(parsed, 'grand total'), -1);
  });
});

describe('Ingredient X-Ray matching (xrayOnList / xrayFindItemIndex)', () => {
  const md = `## Party — Shopping List

🥩 **PROTEINS**
- Chicken thighs (2 lbs)
- Pork belly (1 lb)

🥬 PRODUCE
- Green onions (1 bunch)
- Limes (6)
`;
  const { items } = parseShoppingList(md);

  test('xrayOnList finds an ingredient when any significant word is on the list', () => {
    assert.equal(xrayOnList('Boneless chicken thighs (3 lbs)', md), true);
    assert.equal(xrayOnList('Fresh limes', md), true);
  });

  test('xrayOnList ignores unit/filler words and short words', () => {
    assert.equal(xrayOnList('1 bunch cilantro', md), false); // "bunch" alone must not count
    assert.equal(xrayOnList('Soy', md), false);              // nothing 4+ letters to match on
    assert.equal(xrayOnList('', md), false);
  });

  test('xrayFindItemIndex needs at least half the significant words to match', () => {
    assert.equal(xrayFindItemIndex(items, 'Chicken thighs, boneless'), 0); // 2 of 3
    assert.equal(xrayFindItemIndex(items, 'Pork belly'), 1);
    assert.equal(xrayFindItemIndex(items, 'Chicken stock cubes'), -1);    // 1 of 3
    assert.equal(xrayFindItemIndex(items, 'Garlic'), -1);
  });

  test('xrayFindItemIndex skips weight units so "2 lbs" doesn\'t match everything', () => {
    assert.equal(xrayFindItemIndex(items, 'Limes 2 lbs'), 3);
  });
});

describe('renaming an item', () => {
  const md = 'AISLES\n- Rice — Rice Bowls — 1 bag — $3.00 — $3.00\n- Rice vinegar — Satay — $3.00\n\n## Shopping List by Trip\n\n### Rice Market\n- Rice (1 bag)\n- rice\n- Brown rice\n- **Rice** *(big)*\nRice is on sale';
  test('changes only the lines for that item, in both sections', () => {
    assert.equal(renameListItem(md, 'Rice', 'Quinoa'),
      'AISLES\n- Quinoa — Rice Bowls — 1 bag — $3.00 — $3.00\n- Rice vinegar — Satay — $3.00\n\n## Shopping List by Trip\n\n### Rice Market\n- Quinoa (1 bag)\n- Quinoa\n- Brown rice\n- Quinoa *(big)*\nRice is on sale');
  });
  test('a name shown with its amount is replaced whole, and $ or brackets are fine', () => {
    assert.equal(renameListItem('- Beef (1 lb) — Tacos — $9', 'Beef (1 lb)', 'Turkey (2 lb)'), '- Turkey (2 lb) — Tacos — $9');
    assert.equal(renameListItem('- Beef — Tacos', 'Beef', '$& $1'), '- $& $1 — Tacos');
    assert.equal(renameListItem('- Beef', 'Pork', 'Ham'), '- Beef');
  });
  test('in other text, only the whole word changes, and longer names are kept', () => {
    assert.equal(renameInText('Rice and Rice vinegar, rice, Ricecakes. Rice Bowls', 'Rice', 'Quinoa', ['Rice vinegar', 'Rice Bowls', 'Limes']),
      'Quinoa and Rice vinegar, rice, Ricecakes. Rice Bowls');
    assert.equal(renameInText('Crème (fresh)', 'Crème (fresh)', 'Yogurt'), 'Crème (fresh)'.replace('Crème (fresh)', 'Yogurt'));
  });
});
