// The popup for updates people must install. A build is required when the live
// server's "requiredVersion" (from package.json) is newer than this page.
//
// It never appears offline, waits for half-typed text to be saved or cleared, and
// offers a way past once an update has been tried and failed, so nobody is locked
// out of their list in a shop.
import { BUILD, isRequired, fetchLiveBuild, applyUpdate } from './app-version.mjs';

const CHECK_EVERY = 10 * 60_000;
const TRIED = 'bk-update-tried'; // sessionStorage: the required version we tried to get

const $ = id => document.getElementById(id);
const typedIn = new Set();
let skipped = false;
let waiting = null;

const isTextField = el => el.matches?.('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit])');
const isSearch = el => /search/i.test(el.id);
// Text someone typed that is still on screen, so it may not be saved yet.
const isTyping = () => [...typedIn].some(el => el.isConnected && el.value && el.getClientRects().length > 0);

function tried(version) {
  try { return sessionStorage.getItem(TRIED) === version; } catch { return false; }
}

function show(version) {
  const popup = $('required-update');
  if (popup.open || skipped) return;
  if (isTyping()) {
    waiting ??= setInterval(() => { if (!isTyping()) { clearInterval(waiting); waiting = null; show(version); } }, 1000);
    return;
  }
  const failed = tried(version);
  $('required-update-failed').hidden = !failed;
  $('required-update-skip').hidden = !failed;
  popup.dataset.version = version;
  popup.showModal();
}

async function check() {
  const live = await fetchLiveBuild();
  if (isRequired(live)) show(live.requiredVersion);
}

export function initRequiredUpdate() {
  if (!BUILD) return;
  const popup = $('required-update');
  const button = $('required-update-btn');
  document.addEventListener('input', e => {
    if (isTextField(e.target) && !isSearch(e.target)) typedIn.add(e.target);
  });

  // Escape and Android's Back button close a dialog; put it back.
  popup.addEventListener('cancel', e => e.preventDefault());
  popup.addEventListener('close', () => { if (!skipped) popup.showModal(); });

  button.addEventListener('click', () => {
    button.disabled = true;
    button.textContent = 'Updating…';
    try { sessionStorage.setItem(TRIED, popup.dataset.version); } catch { /* private mode */ }
    applyUpdate();
  });
  $('required-update-skip').addEventListener('click', () => { skipped = true; popup.close(); });

  check();
  setInterval(() => { if (document.visibilityState === 'visible') check(); }, CHECK_EVERY);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  window.addEventListener('online', check);
}
