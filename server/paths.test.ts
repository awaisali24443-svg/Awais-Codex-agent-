/**
 * Guards for paths.ts — the module that decides which `web/` gets served and
 * which migrations run. The regressions pinned here:
 *
 *   1. A hostile/stale working directory must not shadow the real assets:
 *      code-relative locations are probed before `process.cwd()`.
 *   2. `findDir` must never return a file, and the marker must be a file
 *      inside the candidate (not a directory, not a symlink out of it).
 *   3. Absolute paths and `..` segments in the relative path or the marker
 *      are rejected, so a caller cannot point the server at an arbitrary
 *      directory.
 */
import test, { afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findDir, moduleDirs } from './paths.js';

const REPO_ROOT = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const ORIGINAL_CWD = process.cwd();
const ORIGINAL_WARN = console.warn;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-paths-'));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

/** Run `fn` with findDir's expected-failure warnings captured, not printed. */
function quietly<T>(fn: () => T): T {
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    return fn();
  } finally {
    console.warn = ORIGINAL_WARN;
  }
}

afterEach(() => {
  process.chdir(ORIGINAL_CWD);
  console.warn = ORIGINAL_WARN;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('moduleDirs', () => {
  test('cwd is probed last, after code-relative directories', () => {
    const hostile = makeTempDir();
    process.chdir(hostile);

    const dirs = moduleDirs();
    assert.equal(dirs[dirs.length - 1], hostile);
    assert.ok(dirs.length > 1, 'expected a code-relative directory before cwd');
    assert.ok(
      dirs.slice(0, -1).some((dir) => dir === path.join(REPO_ROOT, 'server')),
      `expected the entry script's directory in ${dirs.join(', ')}`,
    );
  });

  test('directories are absolute and deduplicated', () => {
    const dirs = moduleDirs();
    assert.ok(dirs.every((dir) => path.isAbsolute(dir)));
    assert.equal(new Set(dirs).size, dirs.length);
  });
});

describe('findDir', () => {
  test('finds the real web root and migrations from the repo layout', () => {
    assert.equal(findDir(['web'], 'index.html'), path.join(REPO_ROOT, 'web'));
    assert.equal(
      findDir(['server/migrations', 'migrations'], '001_init.sql'),
      path.join(REPO_ROOT, 'server', 'migrations'),
    );
  });

  test('a stray web/ in the working directory does not shadow the real one', () => {
    const hostile = makeTempDir();
    fs.mkdirSync(path.join(hostile, 'web'));
    fs.writeFileSync(path.join(hostile, 'web', 'index.html'), 'stale');
    fs.mkdirSync(path.join(hostile, 'server', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(hostile, 'server', 'migrations', '001_init.sql'), 'stale');
    process.chdir(hostile);

    assert.equal(findDir(['web'], 'index.html'), path.join(REPO_ROOT, 'web'));
    assert.equal(
      findDir(['server/migrations', 'migrations'], '001_init.sql'),
      path.join(REPO_ROOT, 'server', 'migrations'),
    );
  });

  test('cwd is still a fallback when nothing code-relative matches', () => {
    const fallback = makeTempDir();
    fs.mkdirSync(path.join(fallback, 'fixture-assets'));
    fs.writeFileSync(path.join(fallback, 'fixture-assets', 'marker.txt'), 'ok');
    process.chdir(fallback);

    assert.equal(
      findDir(['fixture-assets'], 'marker.txt'),
      path.join(fallback, 'fixture-assets'),
    );
  });

  test('the parent of the working directory is not probed', () => {
    const parent = makeTempDir();
    fs.mkdirSync(path.join(parent, 'fixture-assets'));
    fs.writeFileSync(path.join(parent, 'fixture-assets', 'marker.txt'), 'ok');
    const child = path.join(parent, 'launch-dir');
    fs.mkdirSync(child);
    process.chdir(child);

    assert.equal(quietly(() => findDir(['fixture-assets'], 'marker.txt')), null);
  });

  test('never returns a file, even when the marker would match', () => {
    process.chdir(makeTempDir());
    // repo/web/index.html exists but is a file, not a directory.
    assert.equal(quietly(() => findDir(['web/index.html'])), null);
  });

  test('the marker must be a file, not a directory of that name', () => {
    process.chdir(makeTempDir());
    // repo/server/migrations exists but is a directory.
    assert.equal(quietly(() => findDir(['server'], 'migrations')), null);
  });

  test('a marker symlink pointing outside the candidate does not count', () => {
    const fallback = makeTempDir();
    const assets = path.join(fallback, 'fixture-assets');
    fs.mkdirSync(assets);
    const outside = path.join(fallback, 'outside.txt');
    fs.writeFileSync(outside, 'not really inside');
    fs.symlinkSync(outside, path.join(assets, 'marker.txt'));
    process.chdir(fallback);

    assert.equal(quietly(() => findDir(['fixture-assets'], 'marker.txt')), null);
  });

  test('rejects absolute and traversing relative paths', () => {
    process.chdir(makeTempDir());
    for (const relative of ['/etc', '../web', 'web/../../etc', '..\\web', 'C:\\web', '\\\\host\\share', '']) {
      assert.equal(quietly(() => findDir([relative], 'index.html')), null, relative);
    }
  });

  test('rejects a traversing or absolute marker', () => {
    assert.equal(quietly(() => findDir(['web'], '../package.json')), null);
    assert.equal(quietly(() => findDir(['web'], '/etc/hostname')), null);
  });

  test('empty and NUL-bearing inputs return null instead of throwing', () => {
    assert.equal(quietly(() => findDir([])), null);
    assert.equal(quietly(() => findDir(['web\0'])), null);
    assert.equal(quietly(() => findDir(['no-such-dir-anywhere'], 'index.html')), null);
  });

  test('an unsafe entry does not poison the safe entries beside it', () => {
    assert.equal(
      findDir(['../../etc', 'web'], 'index.html'),
      path.join(REPO_ROOT, 'web'),
    );
  });
});
