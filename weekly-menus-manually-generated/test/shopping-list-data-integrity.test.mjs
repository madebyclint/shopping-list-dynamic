// Integration-flavored guardrail: run the real parser against every
// shopping-list markdown file actually checked into the repo. This is
// exactly the class of bug that shipped twice in a row — a shopping list
// whose format the parser didn't expect, silently producing zero (or
// mis-grouped) checklist items. A unit test with hand-written fixtures can't
// catch a *future* format drift; this test re-checks the real archived
// files every run, so a format change that breaks parsing fails CI instead
// of showing up as "the checklist is blank" after a deploy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseShoppingList } from '../lib/shopping-list-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listsDir = path.join(__dirname, '..', 'shopping-lists');

const files = readdirSync(listsDir).filter(f => /^\d{4}-\d{2}-\d{2}-shopping-list\.md$/.test(f));

// Sanity check on the test itself: if this ever drops to 0, the glob above
// broke (e.g. the directory got renamed), not that every list is fine.
test('found at least one archived shopping-list file to check', () => {
  assert.ok(files.length > 0, `no *-shopping-list.md files found in ${listsDir}`);
});

for (const file of files) {
  test(`${file} parses to a non-empty checklist`, () => {
    const md = readFileSync(path.join(listsDir, file), 'utf8');
    const { items } = parseShoppingList(md);
    assert.ok(items.length > 0, `${file} parsed to 0 items — this is the "blank checklist" bug`);
  });

  test(`${file} — every item has a non-empty display name`, () => {
    const md = readFileSync(path.join(listsDir, file), 'utf8');
    const { items } = parseShoppingList(md);
    for (const item of items) {
      assert.ok(item.displayName && item.displayName.trim().length > 0,
        `${file} produced an item with a blank displayName: ${JSON.stringify(item)}`);
    }
  });
}
