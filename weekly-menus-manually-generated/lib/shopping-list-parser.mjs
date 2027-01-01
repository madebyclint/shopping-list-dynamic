// Pure parsing logic for turning a week's shopping-list markdown into the
// item list the Live Checklist renders. No DOM, no fetch, no module-level
// state — everything the parser needs comes in through arguments, so it can
// be unit tested directly (see test/shopping-list-parser.test.mjs) and
// exercised against every file in shopping-lists/ as a data-integrity check
// (see test/shopping-list-data-integrity.test.mjs).
//
// This is loaded into the browser too (index.html imports it as an ES
// module and hangs it off `window.ShoppingListParser`) so the app runs the
// exact same code this file's tests cover — no separate copy to drift out
// of sync with what actually ships.

export function clNorm(text) {
  // The /i flag matters: without it this strips every UPPERCASE letter (not
  // just punctuation) as if it weren't alphanumeric, silently mangling any
  // name that isn't already lowercase (e.g. "Ground Beef" -> "round eef").
  // server.mjs's MCP tools import this directly (via findItemIndex) so their
  // item-index matching can't drift from the client's.
  return text
    .replace(/\*?\(.*?\)\*?/g, '')
    .replace(/\s*—.*$/, '')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .toLowerCase().trim().replace(/\s+/g, ' ');
}

export function clNormMeal(meal) {
  // If item spans multiple meals (e.g. "Persian Kofta Bowls / Lomo Saltado"), take first
  meal = meal.split(/\s*\/\s*/)[0];
  // Also take first from " + " separated list for grouping purposes
  meal = meal.split(/\s*\+\s*/)[0];
  // Strip trailing single-word fillers after " & " (e.g. "Grilled Cheese & Soup")
  meal = meal.replace(/\s*&\s+(\S+)\s*$/, (match, w) => {
    const fillers = ['soup', 'side', 'sides', 'extra', 'extras', 'sauce', 'dessert', 'drink', 'snack', 'topping', 'toppings'];
    return fillers.includes(w.toLowerCase()) ? '' : match;
  });
  // Strip trailing adjectival suffixes (e.g. "Simple Maggi Beef Ribs side")
  meal = meal.replace(/\s+(side|sides|extra|extras|addition|topping|toppings)\s*$/i, '');
  return meal.trim();
}

// Parse a raw meal string like "Seattle Dogs + Pancit Bihon" or "Maggi Ribs (kale chips)"
// into an array of { display, nameForLink } objects for rendering as chips.
export function clParseMeals(rawMeal) {
  if (!rawMeal) return [];
  const parts = rawMeal.split(/\s*[+/]\s*/);
  return parts.map(part => {
    part = part.trim();
    if (!part) return null;
    const nameForLink = part.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return { display: part, nameForLink };
  }).filter(Boolean);
}

// ── Ingredient X-Ray matching ────────────────────────────────────────────────
// Ported from xrayCheck()/xrayFindClItem() in index.html (the weekly X-Ray),
// shared here so the event X-Ray's server-side checks agree with the drawer.
const xrayNorm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const XRAY_SKIP = new Set(['with','from','each','some','the','and','for','cup','cups','tbsp','tsp','pkg','can','pack','slice','sliced','bunch','bag','jar']);
const XRAY_SKIP_MATCH = new Set([...XRAY_SKIP, 'lbs', 'oz']);

// Significant words of an X-Ray item: 4+ letters, not a unit/filler word.
function xrayTokens(item, skip = XRAY_SKIP) {
  return xrayNorm(item).split(' ').filter(t => t.length >= 4 && !skip.has(t));
}

// Loose "is this ingredient anywhere on the list" check: any significant word
// appearing in the list text counts. Deliberately generous — the drawer labels
// misses "Verify / missing", not "missing".
export function xrayOnList(item, listText) {
  const tokens = xrayTokens(item);
  const haystack = xrayNorm(listText);
  return tokens.length > 0 && tokens.some(t => haystack.includes(t));
}

// Index of the parsed checklist item sharing the most significant words with
// an X-Ray item (at least half of them), or -1. Stricter than xrayOnList
// because it decides which checklist row gets checked/unchecked.
export function xrayFindItemIndex(items, name) {
  const tokens = xrayTokens(name, XRAY_SKIP_MATCH);
  if (!tokens.length || !items.length) return -1;
  let bestIdx = -1, bestScore = 0;
  items.forEach((item, i) => {
    const hay = xrayNorm(item.name);
    const score = tokens.filter(t => hay.includes(t)).length;
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  });
  return bestScore >= Math.ceil(tokens.length / 2) ? bestIdx : -1;
}

// Find the index of the parsed item best matching a free-text name: an exact
// normalized match wins, otherwise the longest substring overlap either way.
// Used by server.mjs's MCP tools (edit_shopping_list_item, event checklist
// tools) to map a name onto the same indices the Live Checklist stores in
// cart_state.c/s/qtys/prices. Returns -1 if nothing matches.
export function findItemIndex(items, name) {
  const target = clNorm(String(name || ''));
  if (!target) return -1;
  let bestIdx = -1, bestScore = 0;
  items.forEach((it, i) => {
    const hay = clNorm(String(it.displayName || ''));
    let score = 0;
    if (hay === target) score = 1000;
    else if (hay && (hay.includes(target) || target.includes(hay))) score = Math.min(hay.length, target.length);
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  });
  return bestIdx;
}

// Rename one item on a shopping list, on every line that is for that item (it can
// be in both the detailed and the by-trip section). Amounts, meals and other items
// whose names contain it stay as they are.
export function renameListItem(md, oldName, newName) {
  const target = clNorm(oldName);
  return md.split('\n').map(line => {
    const [, bullet, text] = line.match(/^(\s*[-*]\s+)(.*)$/) || [];
    if (!bullet) return line;
    // The name ends at the amount in brackets or the dash before the meal.
    const ends = rest => /^\s*($|\*?\(|—)/.test(rest);
    if (text.startsWith(oldName) && ends(text.slice(oldName.length))) return bullet + newName + text.slice(oldName.length);
    const name = text.match(/^.*?(?=\s*(?:$|\*?\(|—))/)[0];
    return target && clNorm(name) === target ? bullet + newName + text.slice(name.length) : line;
  }).join('\n');
}

// Rename an item where it is mentioned in other text, as a whole word with the same
// capitals. `keep` lists longer names that may contain it and must not change.
export function renameInText(text, oldName, newName, keep = []) {
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const longer = keep.filter(k => k && k.length > oldName.length && k.toLowerCase().includes(oldName.toLowerCase()));
  const any = [...longer.sort((a, b) => b.length - a.length), oldName].map(escape).join('|');
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, 'giu'), m => (m === oldName ? newName : m));
}

const UNIT_ALIASES = {
  ea: 'each', ct: 'each', count: 'each', piece: 'each', pc: 'each',
  pound: 'lb', ounce: 'oz', pkg: 'pack', package: 'pack', pk: 'pack',
  gal: 'gallon', loave: 'loaf',
};

// Canonical form of a unit so "lbs", "Pounds" and "lb" compare equal.
// Returns '' for an empty/missing unit.
export function normUnit(unit) {
  let u = String(unit || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, ' ');
  if (/(?:ch|sh|x|ss)es$/.test(u)) u = u.slice(0, -2);
  else if (/[^s]s$/.test(u)) u = u.slice(0, -1);
  return UNIT_ALIASES[u] || u;
}

// The master price saved for exactly this item, as { price, unit }, or null.
// Deliberately no prefix matching: a saved price is permanent, so "almond milk"
// must never end up pricing "almond flour".
function savedPriceFor(name, persistedPrices) {
  const key = clNorm(name);
  const saved = Object.hasOwn(persistedPrices, key) ? persistedPrices[key] : null;
  if (saved == null) return null;
  return typeof saved === 'object' ? saved : { price: saved, unit: null };
}

// Look up an item's price in the map built from this week's own markdown.
function lookupPrice(name, priceMap) {
  const words = clNorm(name).split(' ').filter(Boolean);
  for (let len = Math.min(words.length, 4); len >= 1; len--) {
    const prefix = words.slice(0, len).join(' ');
    if (prefix.length < 3) continue;
    for (const [k, p] of Object.entries(priceMap)) {
      if (k.split(' ').slice(0, len).join(' ') === prefix) return p;
    }
  }
  return null;
}

// Work out an item's unit and LINE TOTAL. Saved prices are per unit, so they
// are multiplied by the quantity, but only when the list counts the item in
// the same unit; otherwise the list's own estimate stands.
function priceItem({ name, qtyStr, qtyN, unit }, priceMap, persistedPrices) {
  const saved = savedPriceFor(name, persistedPrices);
  if (!saved) return { unit, price: lookupPrice(name, priceMap) };
  // Saved before units existed: it may be a line total, so don't multiply it.
  if (!saved.unit) return { unit, price: saved.price };
  const savedUnit = normUnit(saved.unit);
  if (!qtyStr) unit = savedUnit === 'each' ? '' : saved.unit; // list gives no quantity: use the default unit
  // "(3)" counts pieces; "(1¼ lb)" has a unit the parser couldn't read.
  const listUnit = normUnit(unit) || (/[a-z]/i.test(qtyStr) ? null : 'each');
  if (listUnit !== savedUnit) return { unit, price: lookupPrice(name, priceMap) };
  return { unit, price: parseFloat((saved.price * qtyN).toFixed(2)) };
}

/**
 * Parse a week's shopping-list markdown into checklist items.
 *
 * @param {string} md - the full shopping-list markdown
 * @param {{persistedPrices?: Record<string, number | {price: number, unit: string|null}>}} [opts] -
 *   master prices keyed by clNorm(name); a bare number is a price with no unit
 * @returns {{items: object[], priceMap: Record<string, number>, hasStoreSections: boolean}}
 */
export function parseShoppingList(md, opts = {}) {
  const persistedPrices = opts.persistedPrices || {};
  const priceMap = {};
  const items = [];
  const mealMap = {};
  const rawMealMap = {}; // raw (unsimplified) meal text keyed by normalised item name

  // Build price+meal map from the detailed section (before ## Shopping List by Trip)
  const detailed = md.split(/^## Shopping List by Trip/m)[0];
  detailed.split('\n').forEach(line => {
    const t = line.trim();
    if (!t.startsWith('- ') && !t.startsWith('* ')) return;
    // Matches both the current documented format
    // ("Item — Meal — qty unit — $unit — $total") and the older bold-total format
    // ("Item — Meal — ~$unit ea — **~$total**") — take the LAST $amount on the
    // line as the price either way, since that's always the line total.
    const lm = t.match(/^[-*]\s+(.+?)\s*—\s*([^—]+?)\s*—/);
    if (!lm) return;
    const k = clNorm(lm[1]);
    const meal = lm[2].trim();
    const priceMatches = [...t.matchAll(/\$([\d.]+)/g)];
    const p = priceMatches.length ? parseFloat(priceMatches[priceMatches.length - 1][1]) : NaN;
    if (k) {
      // Same normalized item name can appear on more than one line when a shared
      // ingredient is broken out per-meal instead of combined into one line — sum
      // those instances instead of letting the later line silently overwrite the earlier one.
      if (!isNaN(p)) priceMap[k] = (priceMap[k] || 0) + p;
      mealMap[k] = clNormMeal(meal);
      rawMealMap[k] = rawMealMap[k] ? `${rawMealMap[k]} + ${meal}` : meal; // keep raw for multi-meal display
    }
  });

  // Parse store-grouped items from ## Shopping List by Trip
  const tripMatch = md.match(/## Shopping List by Trip([\s\S]*)/);
  const hasStoreSections = !!tripMatch;

  if (!tripMatch) {
    // Fallback: event-style shopping list with emoji+bold category headers and bullet items
    // Ignore any ## section headers that come after items (like "## Shopping by Store" or
    // "## Totals", which hold summaries, not individual items). A "## " heading before any
    // items have been found is the document's own title line, not a trailing summary — don't
    // let it swallow the whole list.
    let subgroup = '';
    let inSummarySection = false;
    let foundItem = false;
    md.split('\n').forEach(line => {
      const t = line.trim();
      if (!t || t === '---') return;
      if (t.startsWith('## ')) { if (foundItem) inSummarySection = true; return; }
      if (inSummarySection) return;
      if (t.startsWith('>')) return;
      // Emoji category header: "🥬 **PRODUCE & FRESH**" / "**Category**" (bold), or a plain
      // all-caps line like "🥬 PRODUCE" (no bold markers).
      const catMatch = t.match(/^(?:\S+\s+)?\*\*([^*]+)\*\*\s*$/)
        || t.match(/^\S+\s+([A-Z][A-Z0-9&/]*(?:\s+[A-Z0-9&/]+)*)\s*$/);
      if (catMatch) { subgroup = catMatch[1].trim(); return; }
      if (!t.startsWith('- ') && !t.startsWith('* ')) return;
      const raw = t.replace(/^[-*]\s+/, '');
      if (!raw) return;
      // displayName = text before " — ", strip italic sub notes like *(sub: ...)*
      const displayName = raw.replace(/\s*—.*$/, '').replace(/\s*\*\(.*?\)\*/g, '').trim();
      // Extract meal from the line: text between first and second " — " that starts with a letter
      const mealFromLine = raw.match(/—\s*([A-Za-z][^—]{0,80}?)\s*—/)?.[1]?.trim() || '';
      const rawMealStr = mealFromLine || rawMealMap[clNorm(displayName)] || '';
      // Extract qty from first parenthetical (e.g. "Ground beef (1 lb)" -> qtyN=1, unit="lb")
      const qtyMatch = raw.match(/\(([^)]+)\)/);
      const qtyStr = qtyMatch ? qtyMatch[1] : '';
      const qtyNumM = qtyStr.match(/(\d+\.?\d*)/);
      const qtyN = qtyNumM ? parseFloat(qtyNumM[1]) : 1;
      let unit = qtyStr.replace(/^[\d.\s–—~-]+/, '').match(/^([\w]+)/)?.[1] || '';
      // Extract price: take the last $amount on the line (handles trailing bold totals like "~$3.00 ea — **~$6.00**")
      const priceMatches = [...raw.matchAll(/\$([\d.]+)/g)];
      let price;
      if (priceMatches.length) price = parseFloat(priceMatches[priceMatches.length - 1][1]);
      else ({ price, unit } = priceItem({ name: displayName, qtyStr, qtyN, unit }, priceMap, persistedPrices));
      const unitCost = (price != null && qtyN > 0) ? price / qtyN : null;
      items.push({ name: raw, displayName, qtyStr, qtyN, unit, unitCost, price,
        meal: clNormMeal(rawMealStr), meals: clParseMeals(rawMealStr), store: 'Groceries', subgroup });
      foundItem = true;
    });
    return { items, priceMap, hasStoreSections };
  }

  const seenNames = new Set();
  tripMatch[1].split(/\n### /).filter(Boolean).forEach(block => {
    const lines = block.split('\n');
    const store = lines[0].trim();
    let subgroup = '';
    lines.slice(1).forEach(line => {
      const t = line.trim();
      // Detect **Category** or **— Category —** subgroup headers
      const sgMatch = t.match(/^\*\*(?:—\s*)?([^*]+?)(?:\s*—)?\*\*$/);
      if (sgMatch && !t.startsWith('- ') && !t.startsWith('* ')) {
        subgroup = sgMatch[1].trim();
        return;
      }
      if (!t.startsWith('- ') && !t.startsWith('* ')) return;
      const name = t.replace(/^[-*]\s+/, '').trim();
      if (name.startsWith('*(')) return;
      const clean = name.replace(/\s*\*?\(.*?\)\*?/g, '').replace(/\s*—.*$/, '').trim();
      const normClean = clNorm(clean);
      // Extract qty from first parenthetical (e.g. "Eggs (1 dozen)" → qtyN=1, unit="dozen")
      const qtyMatch = name.match(/\(([^)]+)\)/);
      const qtyStr = qtyMatch ? qtyMatch[1] : '';
      // Take first number in range like "2–3"
      const qtyNumM = qtyStr.match(/(\d+\.?\d*)/);
      const qtyN = qtyNumM ? parseFloat(qtyNumM[1]) : 1;
      // Unit: first word(s) after the number
      let unit = qtyStr.replace(/^[\d.\s–—~-]+/, '').match(/^([\w]+)/)?.[1] || '';
      // Display name: clean name without parenthetical or meal annotation
      const displayName = name.replace(/\s*\(.*?\)/g, '').replace(/\s*—.*$/, '').trim();
      // Extract meal directly from the line (e.g. "Beef short ribs — Maggi Ribs") falling back to map
      const mealFromLine = name.match(/—\s*(.+)$/)?.[1]?.trim() || '';
      const rawMealStr = mealFromLine || rawMealMap[normClean] || '';
      let price;
      ({ price, unit } = priceItem({ name: clean, qtyStr, qtyN, unit }, priceMap, persistedPrices));
      const unitCost = (price != null && qtyN > 0) ? price / qtyN : null;
      if (seenNames.has(normClean)) return; // skip duplicate from alt-store sections
      seenNames.add(normClean);
      items.push({ name, displayName, qtyStr, qtyN, unit, unitCost, price,
        meal: clNormMeal(rawMealStr) || mealMap[normClean] || '',
        meals: clParseMeals(rawMealStr),
        store, subgroup });
    });
  });

  return { items, priceMap, hasStoreSections };
}
