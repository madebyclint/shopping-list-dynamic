// Settings tab: the What's new card and page, and the version footer with its
// "Update now" button.
import { BUILD, describeBuild, isNewer, fetchLiveBuild, applyUpdate } from './app-version.mjs';
import { CHANGELOG, formatEntryDate } from './changelog.mjs';

const $ = id => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
const isOpen = () => $('tab-settings').classList.contains('active');

async function checkForUpdate() {
  if (!BUILD) return;
  const live = await fetchLiveBuild();
  if (live && isNewer(live)) $('update-btn').hidden = false;
}

// Called by switchTab() whenever the Settings tab is shown.
export function openSettings() {
  checkForUpdate();
}

export function initSettings() {
  $('version-text').textContent = describeBuild(BUILD);

  const latest = CHANGELOG[0];
  $('whats-new-date').textContent = formatEntryDate(latest.date);
  $('whats-new-title').textContent = latest.title;
  $('changelog-list').replaceChildren(...CHANGELOG.map(entry => {
    const article = el('article', 'changelog-entry');
    const list = el('ul');
    list.append(...entry.items.map(item => el('li', '', item)));
    article.append(el('p', 'whats-new-date', formatEntryDate(entry.date)), el('h3', '', entry.title), list);
    return article;
  }));

  // A modal <dialog> handles focus, Escape and hiding the page behind it.
  const page = $('changelog-page');
  $('changelog-open').addEventListener('click', () => { page.showModal(); page.scrollTop = 0; });
  $('changelog-close').addEventListener('click', () => page.close());

  $('update-btn').addEventListener('click', () => {
    $('update-btn').disabled = true;
    $('update-btn').textContent = 'Updating…';
    applyUpdate();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isOpen()) checkForUpdate();
  });
  if (isOpen()) openSettings(); // opened from a #settings link before this module loaded
}
