#!/usr/bin/env node
// Stamp and assemble the browser app into dist/ (Railway runs this on deploy;
// server.mjs serves it in production). Development serves the source files
// directly and needs no build.
//
//   node scripts/build.mjs [outDir]
//
// Writes: the app's files with { version, requiredVersion, commit, builtAt } stamped into
// index.html, the same values in version.json, and a service worker that
// precaches exactly those files.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_FILES } from './app-files.mjs';
import { compareVersions } from '../lib/app-version.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(process.argv[2] || path.join(APP, 'dist'));

const NOT_PRECACHED = /\.(map|txt|webmanifest)$/;

function commitId() {
  // Railway builds without .git but provides the deployed commit.
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (sha) return sha.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: APP, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
  } catch {
    return '';
  }
}

function stamp(source, marker, replacement, file) {
  if (source.split(marker).length !== 2) throw new Error(`${file}: expected exactly one "${marker}"`);
  return source.replace(marker, () => replacement);
}

const read = f => readFileSync(path.join(APP, f), 'utf8');
const walk = dir => readdirSync(dir).flatMap(f => {
  const p = path.join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

// Phones older than requiredVersion must update before they can continue. If it
// were newer than this build, updating could never satisfy it.
const { version, requiredVersion } = JSON.parse(read('package.json'));
if (![version, requiredVersion].every(v => /^\d+\.\d+\.\d+$/.test(v)) || compareVersions(requiredVersion, version) > 0) {
  throw new Error(`package.json: requiredVersion (${requiredVersion}) must be a version no newer than ${version}`);
}

const build = {
  version,
  requiredVersion,
  commit: commitId(),
  builtAt: new Date().toISOString(),
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const f of APP_FILES) cpSync(path.join(APP, f), path.join(OUT, f), { recursive: true });

writeFileSync(path.join(OUT, 'index.html'),
  stamp(read('index.html'), 'window.APP_BUILD = null;', `window.APP_BUILD = ${JSON.stringify(build)};`, 'index.html'));

const files = walk(OUT).map(p => path.relative(OUT, p).split(path.sep).join('/'))
  .filter(f => !NOT_PRECACHED.test(f)).sort();
const hash = createHash('sha256');
for (const f of files) hash.update(f).update('\0').update(readFileSync(path.join(OUT, f)));
const cacheName = `brooklyn-kitchen-${hash.digest('hex').slice(0, 12)}`;
const urls = files.map(f => (f === 'index.html' ? '/' : `/${f}`));

let sw = read('service-worker.js');
sw = stamp(sw, "const SHELL_CACHE = 'brooklyn-kitchen-dev';", `const SHELL_CACHE = '${cacheName}';`, 'service-worker.js');
sw = stamp(sw, 'const SHELL_FILES = [];', `const SHELL_FILES = ${JSON.stringify(urls)};`, 'service-worker.js');
writeFileSync(path.join(OUT, 'service-worker.js'), sw);
writeFileSync(path.join(OUT, 'version.json'), JSON.stringify(build));

console.log(`Built v${build.version} (${build.commit || 'no commit'}) → ${path.relative(process.cwd(), OUT) || '.'}: ${urls.length} files, cache ${cacheName}`);
