// Combines two people's changes to the same checklist. Used by the app and the
// server, so both agree on the result. A checklist is stored as:
//   c / s                  indices of checked / skipped items
//   qtys / prices / notes  by item index
//   x                      added items: { n: name, st: '' | 'c' | 's', qty, p, unitP, note }
// An index only means something for one version of the shopping list, so while a
// checklist is in use it also has `names`, the itemNames() its indices refer to.
import { parseShoppingList, clNorm } from './shopping-list-parser.mjs';

export const emptyChecklist = () => ({ v: 1, c: [], s: [], x: [], prices: {}, qtys: {}, notes: {} });

// Fields that only make sense together (a price is the total for its quantity),
// so they are always taken from the same person.
const ITEM_FIELDS = [['qtys', 'prices'], ['notes']];
const ADDED_FIELDS = [['st'], ['note'], ['qty', 'p', 'unitP']];

const MARKS = ['c', 's'];
const list = v => (Array.isArray(v) ? v : []);
const markOf = (state, i) => (list(state.c).includes(i) ? 'c' : list(state.s).includes(i) ? 's' : '');
// Missing, null and '' all mean "not set"; 0 is a real value (a free item).
const value = v => (v === '' ? null : v ?? null);
const pick = (fields, get) => JSON.stringify(fields.map(f => value(get(f))));

// The name of each item on a shopping list, in order; a repeated one gets a number.
export function itemNames(md) {
  const seen = {};
  return parseShoppingList(md || '').items.map(({ displayName }) => {
    const name = clNorm(displayName) || displayName.toLowerCase().trim();
    seen[name] = (seen[name] || 0) + 1;
    return seen[name] > 1 ? `${name}#${seen[name]}` : name;
  });
}

export const sameNames = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The same checklist for another version of the list: every mark, quantity, price
// and note moves with its item, and is dropped if the item isn't on that version.
export function alignChecklist(state, names) {
  if (!names || !state.names || sameNames(state.names, names)) return names ? { ...state, names } : state;
  const at = new Map(names.map((name, i) => [name, i]));
  const moved = i => at.get(state.names[i]);
  const out = { ...state, names };
  for (const k of MARKS) out[k] = list(state[k]).map(moved).filter(i => i !== undefined);
  for (const k of ITEM_FIELDS.flat()) {
    out[k] = Object.fromEntries(Object.entries(state[k] || {}).map(([i, v]) => [moved(i), v]).filter(([i]) => i !== undefined));
  }
  return out;
}

// Added items have no id, so they are matched by name; a repeated name is told
// apart by its order.
function addedByName(state) {
  const seen = {}, out = new Map();
  for (const item of list(state.x)) {
    const name = String(item.n || '').toLowerCase().trim();
    seen[name] = (seen[name] || 0) + 1;
    out.set(`${name}#${seen[name]}`, item);
  }
  return out;
}

// Returns `theirs` with the changes made between `base` and `mine` applied. If
// both changed the same thing, mine wins. Applying the same changes twice is safe.
// The result uses their version of the list.
export function mergeChecklist(base, mine, theirs) {
  base = alignChecklist(base, theirs.names);
  mine = alignChecklist(mine, theirs.names);
  const out = structuredClone({ ...emptyChecklist(), ...theirs });

  for (const i of new Set([base, mine].flatMap(s => [...list(s.c), ...list(s.s)]))) {
    const mark = markOf(mine, i);
    if (mark === markOf(base, i) || mark === markOf(out, i)) continue;
    out.c = list(out.c).filter(n => n !== i);
    out.s = list(out.s).filter(n => n !== i);
    if (mark) out[mark].push(i);
  }

  for (const fields of ITEM_FIELDS) {
    for (const i of new Set([base, mine].flatMap(s => fields.flatMap(f => Object.keys(s[f] || {}))))) {
      if (pick(fields, f => mine[f]?.[i]) === pick(fields, f => base[f]?.[i])) continue;
      for (const f of fields) {
        out[f] ??= {};
        if (mine[f]?.[i] != null) out[f][i] = mine[f][i];
        else delete out[f][i];
      }
    }
  }

  const before = addedByName(base), after = addedByName(mine), added = addedByName(out);
  for (const [key, item] of after) {
    const was = before.get(key), now = added.get(key);
    if (!now) {
      if (!was) added.set(key, structuredClone(item)); // otherwise they removed it
      continue;
    }
    for (const fields of ADDED_FIELDS) {
      if (was && pick(fields, f => item[f]) === pick(fields, f => was[f])) continue;
      for (const f of fields) {
        if (item[f] === undefined) delete now[f];
        else now[f] = item[f];
      }
    }
  }
  for (const key of before.keys()) if (!after.has(key)) added.delete(key);
  out.x = [...added.values()];
  return out;
}

// Whether two checklists show the same thing. Postgres reorders keys, so their
// JSON can't be compared directly.
export function sameChecklist(a, b) {
  const sorted = v => list(v).map(String).sort();
  const entries = v => Object.entries(v || {}).sort(([x], [y]) => (x < y ? -1 : 1));
  const view = s => JSON.stringify([
    sorted(s.c), sorted(s.s), entries(s.qtys), entries(s.prices), entries(s.notes),
    list(s.x).map(it => [it.n, ...ADDED_FIELDS.flat().map(f => value(it[f]))]),
  ]);
  return view(a) === view(b);
}
