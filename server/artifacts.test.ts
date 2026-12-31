/**
 * Artifact tests.
 *
 * Two halves, tested separately because they fail for different reasons: the
 * *record* (does the product know what a mission built) and the *bytes* (can it
 * actually hand the file over). The interesting cases are the unhappy ones —
 * an expired sandbox, a file that was never built, and agent/DB-supplied
 * values that try to climb out of the artifacts root.
 *
 * Isolation (bug-report finding 75): `artifactsRoot()` is `<cwd>/data/artifacts`,
 * so this file chdirs into a unique mkdtemp sandbox before touching anything
 * and only ever removes that sandbox (plus temp dirs it created itself).
 * It never wipes the real deployment root, and parallel test files each get
 * their own cwd/sandbox, so they cannot wipe each other's state. Snapshot
 * caches are keyed by environment id, so every materialize test uses a
 * unique environment id instead of clearing a shared root between tests.
 */
import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { createRun } from './runs.js';
import {
  artifactName,
  artifactsRoot,
  downloadEnvironmentArchive,
  extractArchive,
  findFileByBasename,
  getArtifact,
  listArtifacts,
  materializeArtifact,
  mimeFor,
  pruneArtifacts,
  recordArtifact,
} from './artifacts.js';

let db: Db;
let runId: string;

const originalCwd = process.cwd();
let sandbox = '';
const tempDirs: string[] = [];
let envCounter = 0;

/** Every temp dir this file creates is tracked and removed in `after`. */
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Remove only directories this file created under the OS temp dir. */
function removeOwnTempDir(dir: string): void {
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
    throw new Error(`refusing to remove non-temp dir ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** Unique per test: snapshot caches must never leak between tests. */
function uniqueEnv(label = 'env'): string {
  envCounter += 1;
  return `${label}_${process.pid}_${envCounter}`;
}

const CAP_VARS = [
  'ARTIFACT_MAX_DOWNLOAD_BYTES',
  'ARTIFACT_MAX_EXTRACT_BYTES',
  'ARTIFACT_MAX_EXTRACT_FILES',
  'ARTIFACT_SNAPSHOT_TTL_MS',
] as const;
const savedCapVars = new Map<string, string | undefined>();

/** Run `fn` with artifact cap env vars set, restoring them afterwards. */
async function withCapEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

before(async () => {
  for (const key of CAP_VARS) {
    savedCapVars.set(key, process.env[key]);
    delete process.env[key]; // caps under test are set explicitly per test
  }
  sandbox = tempDir('codex-artifacts-test-');
  process.chdir(sandbox);
  assert.equal(
    artifactsRoot(),
    path.join(sandbox, 'data', 'artifacts'),
    'tests must run against the sandbox artifacts root, never the real cwd',
  );
  db = await createDb('');
  await migrate(db);
});

after(async () => {
  await db.close();
  process.chdir(originalCwd);
  for (const key of CAP_VARS) {
    const value = savedCapVars.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) removeOwnTempDir(dir);
});

beforeEach(async () => {
  await db.query('DELETE FROM artifacts');
  await db.query('DELETE FROM runs');
  await db.query('DELETE FROM conversations');
  const run = await createRun(db, { prompt: 'build an android app', engine: 'scripted' });
  runId = run.id;
  // No filesystem wipe here: unique environment/artifact ids isolate tests.
});

describe('naming', () => {
  test('takes the basename of an agent-supplied path', () => {
    assert.equal(artifactName('app/build/outputs/apk/debug/app-debug.apk'), 'app-debug.apk');
    assert.equal(artifactName('C:\\builds\\release.aab'), 'release.aab');
    assert.equal(artifactName('  /tmp/out.zip  '), 'out.zip');
  });

  test('refuses a path with nothing usable in it', () => {
    assert.equal(artifactName(''), null);
    assert.equal(artifactName('   '), null);
    assert.equal(artifactName('/'), null);
    assert.equal(artifactName('../..'), null);
    assert.equal(artifactName('out/app\u0000.apk'), null);
  });

  test('maps well-known extensions to content types', () => {
    assert.equal(mimeFor('app-debug.apk'), 'application/vnd.android.package-archive');
    assert.equal(mimeFor('bundle.tar.gz'), 'application/gzip');
    assert.equal(mimeFor('report.pdf'), 'application/pdf');
    assert.equal(mimeFor('mystery.bin'), 'application/octet-stream');
  });
});

describe('the record', () => {
  test('records a produced file, once per path', async () => {
    const first = await recordArtifact(db, runId, 'app/build/outputs/apk/debug/app-debug.apk');
    const again = await recordArtifact(db, runId, 'app/build/outputs/apk/debug/app-debug.apk');

    assert.ok(first);
    assert.equal(first.name, 'app-debug.apk');
    assert.equal(first.mime, 'application/vnd.android.package-archive');
    assert.equal(again?.id, first.id, 'the same path must not produce a second row');

    const all = await listArtifacts(db, runId);
    assert.equal(all.length, 1);
  });

  test('path variants of the same file dedupe to one row', async () => {
    const variants = [
      'out/app.apk',
      './out/app.apk',
      'out//app.apk',
      'out/./app.apk',
      'out/app.apk/',
      'out\\app.apk',
      'x/../out/app.apk',
      '  out/app.apk  ',
    ];
    const ids = new Set<string>();
    for (const variant of variants) {
      const artifact = await recordArtifact(db, runId, variant);
      assert.ok(artifact, `variant ${JSON.stringify(variant)} should record`);
      ids.add(artifact.id);
    }
    assert.equal(ids.size, 1, 'every spelling of one path is one artifact');
    const all = await listArtifacts(db, runId);
    assert.equal(all.length, 1);
    assert.equal(all[0].path, 'out/app.apk', 'the stored path is normalised');
  });

  test('concurrent duplicate mentions produce one row', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => recordArtifact(db, runId, 'out/concurrent.apk')),
    );
    const ids = new Set(results.map((a) => a?.id));
    assert.equal(ids.size, 1);
    assert.equal((await listArtifacts(db, runId)).length, 1);
  });

  test('records two different files from the same mission', async () => {
    await recordArtifact(db, runId, '/tmp/app-debug.apk');
    await recordArtifact(db, runId, '/tmp/workspace.zip');

    const names = (await listArtifacts(db, runId)).map((a) => a.name).sort();
    assert.deepEqual(names, ['app-debug.apk', 'workspace.zip']);
  });

  test('starts with no bytes attached', async () => {
    const artifact = await recordArtifact(db, runId, '/tmp/app-debug.apk');
    assert.equal(artifact?.storageKey, null);
    assert.equal(artifact?.size, null);
    assert.equal((await getArtifact(db, artifact?.id ?? ''))?.sha256, null);
  });

  test('ignores a file path it cannot name', async () => {
    assert.equal(await recordArtifact(db, runId, '   '), null);
    assert.equal(await listArtifacts(db, runId).then((a) => a.length), 0);
  });

  test('rejects traversal-shaped ids instead of querying or recording with them', async () => {
    assert.equal(await recordArtifact(db, '../../evil', 'out/app.apk'), null);
    assert.equal(await recordArtifact(db, 'run/evil', 'out/app.apk'), null);
    assert.equal(await getArtifact(db, '../../evil'), null);
    assert.equal(await getArtifact(db, '..%2f..%2fevil'), null);
    assert.deepEqual(await listArtifacts(db, '../../evil'), []);
    assert.equal((await listArtifacts(db, runId)).length, 0);
  });

  test('prunes old rows and their cached files', async () => {
    const artifact = await recordArtifact(db, runId, '/tmp/app-debug.apk');
    assert.ok(artifact);
    const cached = path.join(artifactsRoot(), artifact.id, 'app-debug.apk');
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, 'bytes');
    await db.query(`UPDATE artifacts SET storage_key = $2, created_at = now() - interval '30 days' WHERE id = $1`, [
      artifact.id,
      `${artifact.id}/app-debug.apk`,
    ]);

    assert.equal(await pruneArtifacts(db, 7), 1);
    assert.equal(fs.existsSync(cached), false, 'the cached bytes go with the row');
    assert.equal(await listArtifacts(db, runId).then((a) => a.length), 0);
  });

  test('prune never deletes through a hostile storage_key', async () => {
    const victim = path.join(sandbox, 'prune-victim.txt');
    fs.writeFileSync(victim, 'keep me');
    const artifact = await recordArtifact(db, runId, '/tmp/app-debug.apk');
    assert.ok(artifact);
    await db.query(`UPDATE artifacts SET storage_key = $2, created_at = now() - interval '30 days' WHERE id = $1`, [
      artifact.id,
      '../../prune-victim.txt',
    ]);

    assert.equal(await pruneArtifacts(db, 7), 1, 'the row still prunes');
    assert.equal(fs.readFileSync(victim, 'utf-8'), 'keep me', 'the file outside the root is untouched');
  });

  test('prune removes stale snapshot dirs but keeps fresh ones', async () => {
    const stale = path.join(artifactsRoot(), '_env', uniqueEnv('env_stale'));
    const fresh = path.join(artifactsRoot(), '_env', uniqueEnv('env_fresh'));
    for (const dir of [stale, fresh]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'snapshot.tar'), 'x');
    }
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    fs.utimesSync(path.join(stale, 'snapshot.tar'), old, old);
    fs.utimesSync(stale, old, old);

    await pruneArtifacts(db, 7);
    assert.equal(fs.existsSync(stale), false, 'stale snapshot bytes do not leak forever');
    assert.equal(fs.existsSync(fresh), true);
  });
});

// ---------------------------------------------------------------------------
// archive fixtures
// ---------------------------------------------------------------------------

/** Build a real tar.gz the way the sandbox snapshot arrives. */
function makeArchive(files: Record<string, string>): Buffer {
  const staging = tempDir('codex-art-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(staging, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  // The archive is written beside the staging directory, never inside it —
  // tar fails with "file changed as we read it" otherwise.
  const archive = path.join(tempDir('codex-tar-'), 'snapshot.tgz');
  execFileSync('tar', ['-czf', archive, '-C', staging, '.']);
  return fs.readFileSync(archive);
}

interface RawEntry {
  name: string;
  type?: string;
  linkname?: string;
  content?: string | Buffer;
  mode?: number;
  /** Declare a size in the header without providing that many bytes. */
  sizeOverride?: number;
}

/** Minimal ustar writer for hostile archives system tar refuses to create. */
function makeRawTar(entries: RawEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const octal = (value: number, length: number): string =>
    value.toString(8).padStart(length - 1, '0') + '\0';
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? '', 'utf-8');
    const size = entry.sizeOverride ?? content.length;
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf-8');
    header.write(octal(entry.mode ?? 0o644, 8), 100, 8, 'ascii');
    header.write(octal(0, 8), 108, 8, 'ascii');
    header.write(octal(0, 8), 116, 8, 'ascii');
    header.write(octal(size, 12), 124, 12, 'ascii');
    header.write(octal(0, 12), 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum field counts as spaces
    header.write(entry.type ?? '0', 156, 1, 'ascii');
    if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf-8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (entry.sizeOverride === undefined && content.length > 0) {
      blocks.push(content);
      const padding = (512 - (content.length % 512)) % 512;
      if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // end-of-archive marker
  return Buffer.concat(blocks);
}

/** Write `archive` into a fresh temp dir; returns { dir, archivePath, out }. */
function stageArchive(archive: Buffer): { dir: string; archivePath: string; out: string } {
  const dir = tempDir('codex-extract-');
  const archivePath = path.join(dir, 'snapshot.tar');
  fs.writeFileSync(archivePath, archive);
  return { dir, archivePath, out: path.join(dir, 'out') };
}

function fakeDownload(body: Buffer | null, status = 200): typeof fetch {
  return (async () =>
    body
      ? new Response(new Uint8Array(body), { status })
      : new Response('gone', { status })) as unknown as typeof fetch;
}

describe('the bytes', () => {
  test('extracts the requested file out of a snapshot', async () => {
    const archive = makeArchive({
      'app/build/outputs/apk/debug/app-debug.apk': 'APK-BYTES',
      'app/src/main.js': 'console.log(1)',
    });
    const { archivePath, out } = stageArchive(archive);

    await extractArchive(archivePath, out);

    const found = findFileByBasename(out, 'app-debug.apk');
    assert.ok(found, 'the file should be found by basename');
    assert.equal(fs.readFileSync(found as string, 'utf-8'), 'APK-BYTES');
  });

  test('does not find a file that is not in the archive', async () => {
    const { archivePath, out } = stageArchive(makeArchive({ 'app/src/main.js': 'x' }));
    await extractArchive(archivePath, out);

    assert.equal(findFileByBasename(out, 'app-debug.apk'), null);
  });

  test('a traversal attempt in the requested name finds nothing', () => {
    const parent = tempDir('codex-root-parent-');
    const root = path.join(parent, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(parent, 'secret.txt'), 'not yours');

    // Only the basename is ever used, so climbing out is not merely blocked —
    // there is nothing to climb with.
    assert.equal(findFileByBasename(root, '../../secret.txt'), null);
    assert.equal(findFileByBasename(root, '..'), null);
  });

  test('basename lookup never follows symlinks and prefers exact case', () => {
    const parent = tempDir('codex-lookup-');
    const root = path.join(parent, 'root');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(path.join(root, 'a'), { recursive: true });
    fs.mkdirSync(path.join(root, 'z'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'app.apk'), 'SECRET');
    fs.writeFileSync(path.join(root, 'a', 'App.apk'), 'CASE-VARIANT');
    fs.writeFileSync(path.join(root, 'z', 'app.apk'), 'EXACT');
    fs.symlinkSync(outside, path.join(root, 'linked-dir'));
    fs.symlinkSync(path.join(outside, 'app.apk'), path.join(root, 'only-link.apk'));

    assert.equal(
      fs.readFileSync(findFileByBasename(root, 'app.apk') as string, 'utf-8'),
      'EXACT',
      'exact-case match wins, symlinked dir is not followed',
    );
    assert.equal(findFileByBasename(root, 'only-link.apk'), null, 'a symlinked file is never served');
  });

  test('basename lookup ties break deterministically (shallowest, then lexicographic)', () => {
    const root = tempDir('codex-lookup-tie-');
    for (const dir of ['b', 'a', 'a/deep']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, 'app.apk'), dir);
    }
    assert.equal(fs.readFileSync(findFileByBasename(root, 'app.apk') as string, 'utf-8'), 'a');
  });

  test('downloads, extracts and caches on the first request', async () => {
    const archive = makeArchive({ 'out/app-release.apk': 'RELEASE' });
    const artifact = await recordArtifact(db, runId, '/workspace/out/app-release.apk');
    assert.ok(artifact);

    const result = await materializeArtifact(
      { db, apiKey: 'test-key', environmentId: uniqueEnv(), fetchImpl: fakeDownload(archive) },
      artifact,
    );

    assert.ok(result, 'the artifact should materialize');
    assert.equal(fs.readFileSync(result.absolutePath, 'utf-8'), 'RELEASE');
    assert.equal(result.fetched, true);
    assert.equal(result.size, 7);
    assert.ok(
      result.absolutePath.startsWith(artifactsRoot() + path.sep),
      'materialized bytes live under the (sandbox) artifacts root',
    );

    const stored = await getArtifact(db, artifact.id);
    assert.ok(stored?.storageKey, 'the row remembers where the bytes went');
    assert.equal(stored?.size, 7);
    assert.match(stored?.sha256 ?? '', /^[0-9a-f]{64}$/);
  });

  test('the second request is served from the cache, not the sandbox', async () => {
    const archive = makeArchive({ 'out/app-release.apk': 'RELEASE' });
    const artifact = await recordArtifact(db, runId, '/workspace/out/app-release.apk');
    assert.ok(artifact);
    const options = { db, apiKey: 'k', environmentId: uniqueEnv() };

    await materializeArtifact({ ...options, fetchImpl: fakeDownload(archive) }, artifact);

    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(new Uint8Array(archive), { status: 200 });
    }) as unknown as typeof fetch;

    const second = await materializeArtifact({ ...options, fetchImpl: counting }, artifact);
    assert.ok(second);
    assert.equal(second.fetched, false);
    assert.equal(calls, 0, 'a cached artifact must not re-download the workspace');
  });

  test('an expired sandbox is a null, not an exception', async () => {
    const artifact = await recordArtifact(db, runId, '/workspace/out/app-debug.apk');
    assert.ok(artifact);

    const result = await materializeArtifact(
      { db, apiKey: 'k', environmentId: uniqueEnv('env_gone'), fetchImpl: fakeDownload(null, 404) },
      artifact,
    );
    assert.equal(result, null);
  });

  test('a file recorded but never built yields nothing, honestly', async () => {
    const archive = makeArchive({ 'src/index.js': 'nothing to see' });
    const artifact = await recordArtifact(db, runId, '/workspace/out/app-debug.apk');
    assert.ok(artifact);

    const result = await materializeArtifact(
      { db, apiKey: 'k', environmentId: uniqueEnv(), fetchImpl: fakeDownload(archive) },
      artifact,
    );
    assert.equal(result, null, 'a missing file must not be invented');
  });

  test('with no key or environment there is nothing to fetch from', async () => {
    const artifact = await recordArtifact(db, runId, '/workspace/out/app-debug.apk');
    assert.ok(artifact);

    assert.equal(
      await materializeArtifact({ db, apiKey: '', environmentId: uniqueEnv() }, artifact),
      null,
    );
    assert.equal(await materializeArtifact({ db, apiKey: 'k', environmentId: '' }, artifact), null);
  });

  test('exact recorded path wins over same-basename files elsewhere', async () => {
    const archive = makeArchive({
      'aaa/app.apk': 'RIGHT',
      'zzz/app.apk': 'WRONG',
      'app.apk': 'ROOT',
      'aaa/App.apk': 'CASE',
    });
    const environmentId = uniqueEnv();
    const fetchImpl = fakeDownload(archive);

    const right = await recordArtifact(db, runId, 'aaa/app.apk');
    assert.ok(right);
    const first = await materializeArtifact({ db, apiKey: 'k', environmentId, fetchImpl }, right);
    assert.equal(first && fs.readFileSync(first.absolutePath, 'utf-8'), 'RIGHT');

    const other = await recordArtifact(db, runId, 'zzz/app.apk');
    assert.ok(other);
    const second = await materializeArtifact({ db, apiKey: 'k', environmentId, fetchImpl }, other);
    assert.equal(
      second && fs.readFileSync(second.absolutePath, 'utf-8'),
      'WRONG',
      'the other recorded path gets its own file, not the first match',
    );
  });

  test('concurrent materialize of one artifact downloads once', async () => {
    const archive = makeArchive({ 'out/app.apk': 'CONCURRENT' });
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    let calls = 0;
    const slow = (async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response(new Uint8Array(archive), { status: 200 });
    }) as unknown as typeof fetch;
    const options = { db, apiKey: 'k', environmentId: uniqueEnv(), fetchImpl: slow };

    const results = await Promise.all(
      Array.from({ length: 4 }, () => materializeArtifact(options, artifact)),
    );
    for (const result of results) {
      assert.ok(result);
      assert.equal(fs.readFileSync(result.absolutePath, 'utf-8'), 'CONCURRENT');
    }
    assert.equal(calls, 1, 'per-environment serialization prevents duplicate downloads');
  });
});

describe('traversal-shaped inputs never escape the root', () => {
  test('a traversing environment id is refused before any fetch', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(new Uint8Array(makeArchive({ 'out/app.apk': 'X' })), { status: 200 });
    }) as unknown as typeof fetch;

    for (const environmentId of ['../../evil-env', 'a/b', '..', '/abs', 'env\\evil']) {
      assert.equal(
        await materializeArtifact({ db, apiKey: 'k', environmentId, fetchImpl: counting }, artifact),
        null,
        `environment id ${JSON.stringify(environmentId)} must be refused`,
      );
    }
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(path.join(sandbox, 'evil-env')), false);
  });

  test('a traversing artifact id or name is refused', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const archive = makeArchive({ 'out/app.apk': 'X' });

    assert.equal(
      await materializeArtifact(
        { db, apiKey: 'k', environmentId: uniqueEnv(), fetchImpl: fakeDownload(archive) },
        { ...artifact, id: '../../evil-art' },
      ),
      null,
    );
    assert.equal(fs.existsSync(path.join(sandbox, 'evil-art')), false);

    await db.query(`UPDATE artifacts SET name = '../../evil.apk' WHERE id = $1`, [artifact.id]);
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(new Uint8Array(archive), { status: 200 });
    }) as unknown as typeof fetch;
    assert.equal(
      await materializeArtifact(
        { db, apiKey: 'k', environmentId: uniqueEnv(), fetchImpl: counting },
        artifact,
      ),
      null,
    );
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(path.join(sandbox, 'evil.apk')), false);
  });

  test('a hostile storage_key is never served from cache', async () => {
    const secret = path.join(sandbox, 'outside-secret.txt');
    fs.writeFileSync(secret, 'SECRET-BYTES');
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);

    for (const storageKey of [
      '../../outside-secret.txt',
      '/outside-secret.txt',
      'other-artifact/app.apk',
      `${artifact.id}/../outside-secret.txt`,
      `${artifact.id}//app.apk`,
    ]) {
      await db.query(`UPDATE artifacts SET storage_key = $2, size = $3 WHERE id = $1`, [
        artifact.id,
        storageKey,
        'SECRET-BYTES'.length,
      ]);
      assert.equal(
        await materializeArtifact({ db, apiKey: '', environmentId: '' }, artifact),
        null,
        `storage_key ${JSON.stringify(storageKey)} must not be served`,
      );
    }
    assert.equal(fs.readFileSync(secret, 'utf-8'), 'SECRET-BYTES');
  });

  test('a symlinked cache file is never served', async () => {
    const secret = path.join(sandbox, 'cache-secret.txt');
    fs.writeFileSync(secret, 'SECRET-BYTES');
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const cached = path.join(artifactsRoot(), artifact.id, 'app.apk');
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.symlinkSync(secret, cached);
    await db.query(`UPDATE artifacts SET storage_key = $2, size = $3 WHERE id = $1`, [
      artifact.id,
      `${artifact.id}/app.apk`,
      'SECRET-BYTES'.length,
    ]);

    const archive = makeArchive({ 'out/app.apk': 'REAL' });
    const result = await materializeArtifact(
      { db, apiKey: 'k', environmentId: uniqueEnv(), fetchImpl: fakeDownload(archive) },
      artifact,
    );
    assert.ok(
      result === null || fs.readFileSync(result.absolutePath, 'utf-8') === 'REAL',
      'either refuse or refetch the real bytes — never serve the symlink target',
    );
    assert.equal(fs.readFileSync(secret, 'utf-8'), 'SECRET-BYTES');
  });
});

describe('hostile tar archives', () => {
  test('rejects traversing and absolute entries, writing nothing outside', async () => {
    const parent = tempDir('codex-tar-escape-');
    for (const name of ['../escape.txt', 'a/../../escape.txt', path.join(parent, 'abs-escape.txt')]) {
      const { archivePath, out } = stageArchive(
        makeRawTar([{ name: 'ok.txt', content: 'ok' }, { name, content: 'pwned' }]),
      );
      await assert.rejects(extractArchive(archivePath, out), /tar|escape|absolute|travers/i);
      assert.equal(fs.existsSync(path.join(parent, 'escape.txt')), false);
      assert.equal(fs.existsSync(path.join(parent, 'abs-escape.txt')), false);
      assert.equal(fs.existsSync(out), false, 'a rejected archive leaves no partial tree');
    }
  });

  test('rejects symlinks that escape, absolute links, and writes through links', async () => {
    const parent = tempDir('codex-tar-link-');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(outside);

    const escaping = stageArchive(
      makeRawTar([
        { name: 'link', type: '2', linkname: '../outside' },
        { name: 'link/pwned.txt', content: 'pwned' },
      ]),
    );
    await assert.rejects(extractArchive(escaping.archivePath, escaping.out));
    assert.equal(fs.existsSync(path.join(outside, 'pwned.txt')), false);

    const absolute = stageArchive(
      makeRawTar([{ name: 'link', type: '2', linkname: outside }]),
    );
    await assert.rejects(extractArchive(absolute.archivePath, absolute.out));

    // Even an inside-pointing symlinked directory must not be written through:
    // entry order could otherwise redirect later files.
    const through = stageArchive(
      makeRawTar([
        { name: 'real/keep.txt', content: 'keep' },
        { name: 'link', type: '2', linkname: 'real' },
        { name: 'link/evil.txt', content: 'evil' },
      ]),
    );
    await assert.rejects(extractArchive(through.archivePath, through.out));
    assert.equal(fs.existsSync(through.out), false);
  });

  test('rejects hardlinks that escape or point at non-files', async () => {
    const parent = tempDir('codex-tar-hardlink-');
    fs.writeFileSync(path.join(parent, 'secret.txt'), 'SECRET');

    for (const linkname of ['../secret.txt', path.join(parent, 'secret.txt'), 'missing.txt']) {
      const { archivePath, out } = stageArchive(
        makeRawTar([{ name: 'stolen.txt', type: '1', linkname }]),
      );
      await assert.rejects(extractArchive(archivePath, out));
      assert.equal(fs.existsSync(path.join(out, 'stolen.txt')), false);
    }
  });

  test('allows internal symlinks and hardlinks, but never serves through them', async () => {
    const { archivePath, out } = stageArchive(
      makeRawTar([
        { name: 'real/app.apk', content: 'APK' },
        { name: 'linkdir', type: '2', linkname: 'real' },
        { name: 'copy.apk', type: '1', linkname: 'real/app.apk' },
      ]),
    );
    await extractArchive(archivePath, out);
    assert.equal(fs.readFileSync(path.join(out, 'copy.apk'), 'utf-8'), 'APK');
    const found = findFileByBasename(out, 'app.apk');
    assert.equal(found, path.join(out, 'real', 'app.apk'));
  });

  test('rejects device, fifo, and other special entries', async () => {
    for (const type of ['3', '4', '6']) {
      const { archivePath, out } = stageArchive(makeRawTar([{ name: 'special', type }]));
      await assert.rejects(extractArchive(archivePath, out), /unsupported|special|rejected/i);
      assert.equal(fs.existsSync(out), false);
    }
  });

  test('enforces the extracted file-count cap', async () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({
      name: `file-${i}.txt`,
      content: 'x',
    }));
    const { archivePath, out } = stageArchive(makeRawTar(entries));
    await withCapEnv({ ARTIFACT_MAX_EXTRACT_FILES: '5' }, async () => {
      await assert.rejects(extractArchive(archivePath, out), /cap/i);
    });
    assert.equal(fs.existsSync(out), false);
  });

  test('enforces the extracted byte cap, including gzip bombs', async () => {
    const plain = stageArchive(makeRawTar([{ name: 'big.bin', content: 'x'.repeat(64) }]));
    await withCapEnv({ ARTIFACT_MAX_EXTRACT_BYTES: '32' }, async () => {
      await assert.rejects(extractArchive(plain.archivePath, plain.out), /cap/i);
    });
    assert.equal(fs.existsSync(plain.out), false);

    // 256 KiB of zeros compresses to almost nothing; the cap is on the
    // extracted bytes, so the bomb is stopped while streaming.
    const bomb = stageArchive(
      zlib.gzipSync(makeRawTar([{ name: 'bomb.bin', content: Buffer.alloc(256 * 1024, 0) }])),
    );
    await withCapEnv({ ARTIFACT_MAX_EXTRACT_BYTES: '4096' }, async () => {
      await assert.rejects(extractArchive(bomb.archivePath, bomb.out), /cap/i);
    });
    assert.equal(fs.existsSync(bomb.out), false);
  });

  test('a header declaring a huge size is rejected by the cap, not written', async () => {
    const { archivePath, out } = stageArchive(
      makeRawTar([{ name: 'huge.bin', sizeOverride: 1024 * 1024 }]),
    );
    await withCapEnv({ ARTIFACT_MAX_EXTRACT_BYTES: '4096' }, async () => {
      await assert.rejects(extractArchive(archivePath, out), /cap/i);
    });
    assert.equal(fs.existsSync(out), false);
  });

  test('duplicate entries replace, and byte accounting follows the final file', async () => {
    const { archivePath, out } = stageArchive(
      makeRawTar([
        { name: 'app.apk', content: '12345678' },
        { name: 'app.apk', content: 'ABCDEFGH' },
      ]),
    );
    await withCapEnv({ ARTIFACT_MAX_EXTRACT_BYTES: '10' }, async () => {
      await extractArchive(archivePath, out);
    });
    assert.equal(fs.readFileSync(path.join(out, 'app.apk'), 'utf-8'), 'ABCDEFGH');
  });

  test('setuid/setgid bits from the archive are stripped', async () => {
    const { archivePath, out } = stageArchive(
      makeRawTar([{ name: 'tool', content: '#!/bin/sh\n', mode: 0o4755 }]),
    );
    await extractArchive(archivePath, out);
    assert.equal(fs.statSync(path.join(out, 'tool')).mode & 0o7000, 0);
  });

  test('a failed extraction preserves the previous tree and leaves no staging dirs', async () => {
    const { dir, archivePath, out } = stageArchive(
      makeRawTar([{ name: '../escape.txt', content: 'pwned' }]),
    );
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'keep.txt'), 'previous good tree');

    await assert.rejects(extractArchive(archivePath, out));
    assert.equal(fs.readFileSync(path.join(out, 'keep.txt'), 'utf-8'), 'previous good tree');
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      ['out', 'snapshot.tar'],
      'no temp/staging siblings are left behind',
    );
  });

  test('a successful extraction replaces stale contents', async () => {
    const { archivePath, out } = stageArchive(makeArchive({ 'new.txt': 'new' }));
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'stale.txt'), 'stale');

    await extractArchive(archivePath, out);
    assert.equal(fs.existsSync(path.join(out, 'stale.txt')), false);
    assert.equal(fs.readFileSync(path.join(out, 'new.txt'), 'utf-8'), 'new');
  });

  test('refuses to extract through a symlinked destination', async () => {
    const parent = tempDir('codex-tar-dest-');
    const real = path.join(parent, 'real');
    fs.mkdirSync(real);
    const link = path.join(parent, 'link');
    fs.symlinkSync(real, link);
    const { archivePath } = stageArchive(makeArchive({ 'app.apk': 'APK' }));

    await assert.rejects(extractArchive(archivePath, link), /symlink/i);
    assert.equal(fs.existsSync(path.join(real, 'app.apk')), false);
  });
});

describe('partial cache and atomic download', () => {
  test('a corrupt snapshot does not poison the cache: the retry re-downloads', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const environmentId = uniqueEnv();
    const good = makeArchive({ 'out/app.apk': 'RECOVERED' });
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      return calls === 1
        ? new Response(new Uint8Array(Buffer.from('<html>proxy error</html>')), { status: 200 })
        : new Response(new Uint8Array(good), { status: 200 });
    }) as unknown as typeof fetch;
    const options = { db, apiKey: 'k', environmentId, fetchImpl: flaky };

    assert.equal(await materializeArtifact(options, artifact), null, 'corrupt bytes yield null');
    const retry = await materializeArtifact(options, artifact);
    assert.ok(retry, 'the next request must re-download, not reuse the poisoned cache');
    assert.equal(fs.readFileSync(retry.absolutePath, 'utf-8'), 'RECOVERED');
    assert.equal(calls, 2);
  });

  test('a download that dies mid-stream leaves no partial cache; retry succeeds', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const environmentId = uniqueEnv();
    const good = makeArchive({ 'out/app.apk': 'WHOLE' });
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      if (calls > 1) return new Response(new Uint8Array(good), { status: 200 });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(good.subarray(0, 16)));
          controller.error(new Error('connection reset'));
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const options = { db, apiKey: 'k', environmentId, fetchImpl: flaky };

    assert.equal(await materializeArtifact(options, artifact), null);
    const retry = await materializeArtifact(options, artifact);
    assert.ok(retry);
    assert.equal(fs.readFileSync(retry.absolutePath, 'utf-8'), 'WHOLE');
    assert.equal(calls, 2);
  });

  test('a pre-seeded poisoned snapshot cache is not trusted', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const environmentId = uniqueEnv();
    // Simulate the old partial-download state in both layouts.
    for (const envDir of [
      path.join(artifactsRoot(), '_env', environmentId),
      path.join(artifactsRoot(), environmentId),
    ]) {
      fs.mkdirSync(path.join(envDir, 'extracted'), { recursive: true });
      fs.writeFileSync(path.join(envDir, 'snapshot.tar'), 'partial garbage');
      fs.writeFileSync(path.join(envDir, 'snapshot.meta.json'), 'not json');
    }

    const good = makeArchive({ 'out/app.apk': 'FRESH' });
    const result = await materializeArtifact(
      { db, apiKey: 'k', environmentId, fetchImpl: fakeDownload(good) },
      artifact,
    );
    assert.ok(result);
    assert.equal(fs.readFileSync(result.absolutePath, 'utf-8'), 'FRESH');
  });

  test('a truncated cached artifact is detected by size and refetched', async () => {
    const artifact = await recordArtifact(db, runId, 'out/app.apk');
    assert.ok(artifact);
    const environmentId = uniqueEnv();
    const archive = makeArchive({ 'out/app.apk': 'FULL-BYTES' });
    const first = await materializeArtifact(
      { db, apiKey: 'k', environmentId, fetchImpl: fakeDownload(archive) },
      artifact,
    );
    assert.ok(first);
    fs.truncateSync(first.absolutePath, 2); // partial copy on disk

    const second = await materializeArtifact(
      { db, apiKey: 'k', environmentId, fetchImpl: fakeDownload(archive) },
      artifact,
    );
    assert.ok(second);
    assert.equal(second.fetched, true, 'a size-mismatched cache entry is not served');
    assert.equal(fs.readFileSync(second.absolutePath, 'utf-8'), 'FULL-BYTES');
  });

  test('downloadEnvironmentArchive is atomic: failures leave no target or temp file', async () => {
    const dir = tempDir('codex-download-');
    const target = path.join(dir, 'snapshot.tar');
    const environmentId = uniqueEnv();

    // Non-OK: null, nothing written.
    assert.equal(
      await downloadEnvironmentArchive(
        { apiKey: 'k', environmentId, fetchImpl: fakeDownload(null, 404) },
        target,
      ),
      null,
    );
    assert.deepEqual(fs.readdirSync(dir), []);

    // Mid-stream failure: rejects, and the partial bytes never land at target.
    const dying = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from('partial')));
            controller.error(new Error('connection reset'));
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await assert.rejects(
      downloadEnvironmentArchive({ apiKey: 'k', environmentId, fetchImpl: dying }, target),
    );
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(dir), [], 'no temp sibling left behind');

    // Invalid environment id: refused before fetching.
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(new Uint8Array(Buffer.from('x')), { status: 200 });
    }) as unknown as typeof fetch;
    assert.equal(
      await downloadEnvironmentArchive(
        { apiKey: 'k', environmentId: '../../evil', fetchImpl: counting },
        target,
      ),
      null,
    );
    assert.equal(calls, 0);
  });

  test('downloadEnvironmentArchive enforces the download byte cap', async () => {
    const dir = tempDir('codex-download-cap-');
    const target = path.join(dir, 'snapshot.tar');
    const environmentId = uniqueEnv();

    await withCapEnv({ ARTIFACT_MAX_DOWNLOAD_BYTES: '4' }, async () => {
      // Declared content-length over the cap: refused outright.
      const declared = (async () =>
        new Response(new Uint8Array(Buffer.from('12345678')), {
          status: 200,
          headers: { 'content-length': '8' },
        })) as unknown as typeof fetch;
      assert.equal(
        await downloadEnvironmentArchive({ apiKey: 'k', environmentId, fetchImpl: declared }, target),
        null,
      );
      assert.equal(fs.existsSync(target), false);

      // Streamed body with no content-length: stopped at the cap, no partial.
      const streaming = (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from('1234')));
              controller.enqueue(new Uint8Array(Buffer.from('5678')));
              controller.close();
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch;
      await assert.rejects(
        downloadEnvironmentArchive({ apiKey: 'k', environmentId, fetchImpl: streaming }, target),
        /cap/i,
      );
      assert.equal(fs.existsSync(target), false);
      assert.deepEqual(fs.readdirSync(dir), []);
    });
  });
});
