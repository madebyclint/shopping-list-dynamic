import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, describeBuild, isNewer, isRequired } from '../lib/app-version.mjs';
import { CHANGELOG, formatEntryDate } from '../lib/changelog.mjs';

const build = { version: '1.0.0', commit: 'abc1234', builtAt: new Date(2026, 11, 30, 9, 15).toISOString() };

test('describeBuild names the version, commit and local build time', () => {
  assert.equal(describeBuild(build), 'Version 1.0.0 (abc1234) · updated Dec 30, 2026, 9:15 AM');
  assert.equal(describeBuild({ ...build, commit: '' }), 'Version 1.0.0 · updated Dec 30, 2026, 9:15 AM');
  assert.equal(describeBuild(null), 'Development build');
});

test('build time decides what is newer, not the version number', () => {
  assert.equal(isNewer({ ...build, builtAt: '2027-01-01T00:00:00Z' }, build), true);
  assert.equal(isNewer({ ...build, version: '9.9.9' }, build), false);
  assert.equal(isNewer({ ...build, builtAt: '2020-01-01T00:00:00Z' }, build), false);
  assert.equal(isNewer({ ...build, builtAt: null }, build), false);
  assert.equal(isNewer(null, build), false);
  assert.equal(isNewer({ ...build, builtAt: '2027-01-01T00:00:00Z' }, null), false);
});

test('an update is required only for versions older than requiredVersion', () => {
  assert.ok(compareVersions('1.0.9', '1.0.10') < 0);
  assert.ok(compareVersions('1.1.0', '1.0.99') > 0);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  const on = version => ({ ...build, version });
  assert.equal(isRequired({ requiredVersion: '1.0.10' }, on('1.0.9')), true);
  assert.equal(isRequired({ requiredVersion: '1.0.10' }, on('1.0.10')), false);
  assert.equal(isRequired({ requiredVersion: '1.0.10' }, on('1.0.11')), false);
  assert.equal(isRequired({ version: '9.9.9' }, on('1.0.9')), false); // an ordinary update
  assert.equal(isRequired(null, on('1.0.9')), false); // offline
  assert.equal(isRequired({ requiredVersion: '1.0.10' }, null), false); // development
});

test('a build that no phone could satisfy is refused', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bk-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ['index.html', 'styles.css', 'manifest.json', 'service-worker.js', 'lib', 'icons', 'scripts']) cpSync(f, path.join(dir, f), { recursive: true });
  const buildWith = pkg => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.10', ...pkg }));
    return spawnSync(process.execPath, ['scripts/build.mjs', path.join(dir, 'out')], { cwd: dir, encoding: 'utf8' });
  };
  assert.equal(buildWith({ requiredVersion: '1.0.10' }).status, 0);
  for (const requiredVersion of ['1.0.11', 'latest', undefined]) {
    const r = buildWith({ requiredVersion });
    assert.notEqual(r.status, 0, String(requiredVersion));
    assert.match(r.stderr, /requiredVersion/);
  }
});

test('changelog entries are complete and newest first', () => {
  const dates = CHANGELOG.map(e => e.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
  for (const e of CHANGELOG) {
    assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(e.title && e.items.length);
  }
});

test('changelog dates are local, not shifted by UTC', () => {
  assert.equal(formatEntryDate('2026-12-30'), 'Dec 30, 2026');
});

test('the deploy script refuses uncommitted changes and other branches', t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'bk-deploy-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' });
  const check = () => spawnSync(process.execPath, ['scripts/deploy.mjs', '--check'], { cwd: repo, encoding: 'utf8' });
  mkdirSync(path.join(repo, 'scripts'));
  cpSync('scripts/deploy.mjs', path.join(repo, 'scripts/deploy.mjs'));
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
  assert.equal(check().status, 0);
  writeFileSync(path.join(repo, 'new.txt'), 'x');
  assert.equal(check().status, 1);
  assert.match(check().stderr, /new\.txt/);
  rmSync(path.join(repo, 'new.txt'));
  git('switch', '-c', 'other');
  assert.match(check().stderr, /"other"/);
});

test('the deploy script pushes only when the tests pass', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bk-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), origin = path.join(dir, 'origin.git');
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const pushed = () => execFileSync('git', ['ls-remote', origin, 'main'], { encoding: 'utf8' }) !== '';
  const deployWith = script => {
    writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: script } }));
    git('add', '.'); git('commit', '-m', 'x');
    return spawnSync(process.execPath, ['scripts/deploy.mjs'], { cwd: repo, encoding: 'utf8' });
  };
  cpSync('scripts/deploy.mjs', path.join(repo, 'scripts/deploy.mjs'));
  writeFileSync(path.join(repo, 'scripts/wait-for-deploy.mjs'), '');
  git('init', '-b', 'main'); git('init', '--bare', '-b', 'main', origin); git('remote', 'add', 'origin', origin);

  const failed = deployWith('exit 1');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /tests did not pass/);
  assert.equal(pushed(), false);
  assert.equal(deployWith('exit 0').status, 0);
  assert.equal(pushed(), true);
});
