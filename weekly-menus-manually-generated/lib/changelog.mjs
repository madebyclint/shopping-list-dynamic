// The "What's new" entries shown in Settings, newest first.
// Write for the people using the app: what changed for them and where to find
// it. Technical notes belong in CHANGELOG.md.
export const CHANGELOG = [
  {
    date: '2026-12-31',
    title: 'Renaming changes only the item you picked',
    items: [
      'Renaming an item in the Live Checklist no longer changes other items or meals with the same word in their name. Renaming “Rice” used to change “Rice vinegar” too.',
      'Renaming now works in event checklists. Before, the new name wasn’t saved.',
      'Pressing Escape while renaming cancels it, and you’ll see a message if a new name can’t be saved.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Checks stay with their items',
    items: [
      'When this week’s shopping list changes after you’ve started checking things off, your checks, notes, quantities and prices now stay with the right items. Before, they could end up on a different item. This covers changes made by Claude, moving an item to another store, and importing the same week again.',
      'If you have the Live Checklist open when the list changes, the new list now appears by itself.',
      'An item that’s taken off the list, or that Claude gives a new name, loses its check.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Shopping together no longer loses changes',
    items: [
      'If two of you change the Live Checklist at the same time, both changes are now kept. Before, one could disappear. If you both change the same item, the last change wins. Event checklists and prep lists work the same way.',
      'Changes you make without a signal, including unchecking something, are saved when you’re back online with the checklist open, or the next time you open it.',
      'You’ll be asked to update, because an older version could still overwrite the other person’s changes.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Planning remembers your recent meals',
    items: [
      'When you plan a week with Claude or Generate Prompt, it now knows what you had in your last six saved weeks, so it can avoid repeats. It had been looking at an old list.',
      'Past meal search in Planning → Prompt now finds meals from every saved week.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Last Week keeps up again',
    items: [
      'When you import a new week, the one you just finished now moves to the Last Week tab. It had been stuck on an old week.',
      'If an import goes wrong, your current week now stays exactly as it was, so you can simply try again.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Important updates now ask you to install them',
    items: [
      'When an update fixes something serious, a “Time to update” message appears and you’ll need to tap “Update now” to keep going. Your checklist and saved prices stay as they are.',
      'It won’t appear while you’re offline or in the middle of typing. Other updates still wait for you in Settings.',
    ],
  },
  {
    date: '2026-12-31',
    title: 'Your checklist stays put',
    items: [
      'Tapping “+ list” in the X-Ray or on a Pantry recipe no longer clears items you’d already checked or added.',
      'The X-Ray’s “pantry” and “to list” buttons now always change this week’s checklist, even if you were just looking at an event’s.',
      'Fixed a problem where changes could go missing after using “Fix dates” on the This Week tab.',
      'Names, notes and recipes now show symbols like < and " exactly as you typed them, and can’t contain hidden code.',
      'If the server has a problem, the app now shows the last week your phone saved instead of an error or an old menu.',
    ],
  },
  {
    date: '2026-12-30',
    title: 'Settings, updates and What’s new',
    items: [
      'There’s a new Settings tab. It shows which version you’re using and what has changed recently.',
      'When a newer version is ready, Settings shows an “Update now” button. Your checklist and saved prices stay as they are.',
    ],
  },
  {
    date: '2026-12-30',
    title: 'Set your own prices',
    items: [
      'The new Prices tab lets you save what an item really costs and how it’s sold, such as per lb, bunch or box. Saved prices fill in your checklist every week.',
      'You can also ask Claude to change a price, for example “ground beef is $6.99 a pound now”.',
      'The checklist now multiplies saved prices by how many you’re buying.',
      'The Audit and Price List tabs are hidden for now. Nothing in them was deleted.',
    ],
  },
  {
    date: '2026-11-07',
    title: 'Event checklists keep their place',
    items: [
      'When you edit an event’s shopping list, checked items, prices and notes now stay with the right items.',
    ],
  },
  {
    date: '2026-09-26',
    title: 'Ingredient X-Ray for events',
    items: [
      'Events can now show the ingredients for each dish and whether they’re on your list. Open an event’s Shopping List and tap X-Ray.',
    ],
  },
];

// 'YYYY-MM-DD' as a local date. new Date('2026-12-30') would mean UTC midnight,
// which shows as Dec 29 in New York.
export function formatEntryDate(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
