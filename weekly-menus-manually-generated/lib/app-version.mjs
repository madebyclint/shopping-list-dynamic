// Which build this page is, whether a newer one is live, and how to switch to it.

// Stamped into index.html by scripts/build.mjs; null in development.
export const BUILD = globalThis.window?.APP_BUILD ?? null;

export function describeBuild(build = BUILD) {
  if (!build) return 'Development build';
  const updated = new Date(build.builtAt).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).replace(/\u202f/g, ' ');
  return `Version ${build.version}${build.commit ? ` (${build.commit})` : ''} · updated ${updated}`;
}

// Build time decides, so an update is noticed even if the version wasn't bumped.
export function isNewer(live, build = BUILD) {
  return !!build && Date.parse(live?.builtAt) > Date.parse(build.builtAt);
}

// Negative when a is older than b, e.g. compareVersions('1.0.9', '1.0.10') < 0.
export function compareVersions(a, b) {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// Whether the live build says this one is too old to keep using.
export function isRequired(live, build = BUILD) {
  return !!build && !!live?.requiredVersion && compareVersions(build.version, live.requiredVersion) < 0;
}

// The live build, or null when offline or unavailable.
export async function fetchLiveBuild() {
  try {
    const r = await fetch('/api/version', { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export async function registerServiceWorker() {
  if (!BUILD || !('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' });
  } catch (err) {
    console.warn('Offline support unavailable:', err.message); // the app still works online
  }
}

// A plain reload can still show the old cached build, so let the new service
// worker take over first. Only call this from a tap: it reloads the page.
export async function applyUpdate() {
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => null);
  if (reg) {
    // Listen before update(): the new worker can take over while it resolves.
    const tookOver = new Promise(resolve => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    });
    await reg.update().catch(() => {});
    if (reg.installing || reg.waiting) {
      await Promise.race([tookOver, new Promise(resolve => setTimeout(resolve, 8000))]);
    }
  }
  window.location.reload();
}
