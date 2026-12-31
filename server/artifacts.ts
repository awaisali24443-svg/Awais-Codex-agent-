/**
 * Artifacts — the files a mission produced.
 *
 * v2 recorded nothing: the engine noticed an `.apk` in a tool call, wrote a log
 * line, and the file itself was unreachable. This module closes that gap in two
 * halves, because they fail for different reasons and must be separable:
 *
 *   THE RECORD  (`artifacts` table)
 *     What a mission says it built. Written from the durable event stream, so
 *     it survives the process that produced it and is readable while the run is
 *     still going.
 *
 *   THE BYTES   (the sandbox tarball)
 *     The remote environment is the only place the file actually exists. It is
 *     fetched lazily, on the first download, because pulling a whole workspace
 *     snapshot for a run nobody asks about is pure waste — and a snapshot can
 *     be hundreds of megabytes.
 *
 * A record without bytes is a normal, explainable state: the sandbox expired,
 * or the build never ran. The download route says exactly that instead of
 * serving an empty file, which is the v1 behaviour worth keeping.
 *
 * Path handling is deliberately paranoid, because three of the inputs are
 * attacker/agent-controlled: the environment id, the artifact id/name, and
 * the `storage_key` read back from the database. Every one is validated
 * against a strict shape, and every filesystem operation is preceded by an
 * assertion that the resolved path is under the artifacts root and that no
 * existing ancestor is a symlink escaping it. The sandbox tarball is
 * untrusted too: it is extracted by the small parser below (not `tar -xf`,
 * whose link/traversal behaviour varies by variant), which rejects absolute
 * or traversing entries, links that escape the root, special files, and
 * archives over the extracted-size / file-count caps, then re-verifies the
 * extracted tree before it is swapped into place.
 *
 * Caching is versioned and atomic: downloads land in a temp file and are
 * renamed into place only when complete; a `snapshot.meta.json` records the
 * archive hash, fetch time, and which archive hash the extracted tree came
 * from, so a partial download/extraction is never mistaken for a complete
 * one and a rebuilt sandbox file is picked up after the snapshot TTL.
 * Materialization is serialized per environment so concurrent requests for
 * one sandbox cannot race on the same paths.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { Db } from './db.js';
import { newId } from './runs.js';

export const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** A workspace snapshot can be large; the read timeout has to allow for it. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Caps, overridable per deployment. Defaults sized for a small instance. */
function capFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
const maxDownloadBytes = (): number => capFromEnv('ARTIFACT_MAX_DOWNLOAD_BYTES', 2 * 1024 ** 3);
const maxExtractBytes = (): number => capFromEnv('ARTIFACT_MAX_EXTRACT_BYTES', 2 * 1024 ** 3);
const maxExtractFiles = (): number => capFromEnv('ARTIFACT_MAX_EXTRACT_FILES', 100_000);
/** How long a cached sandbox snapshot is trusted before re-fetching. */
const snapshotTtlMs = (): number => capFromEnv('ARTIFACT_SNAPSHOT_TTL_MS', 10 * 60_000);

const MAX_NAME_LENGTH = 255;
const MAX_RECORDED_PATH_LENGTH = 4096;
const MAX_WALK_ENTRIES = 200_000;
const MAX_WALK_DEPTH = 64;

export interface Artifact {
  id: string;
  runId: string;
  name: string;
  path: string | null;
  mime: string | null;
  size: number | null;
  sha256: string | null;
  storageKey: string | null;
  createdAt: string;
}

interface ArtifactRow {
  id: string;
  run_id: string;
  name: string;
  path: string | null;
  mime: string | null;
  size: string | number | null;
  sha256: string | null;
  storage_key: string | null;
  created_at: Date | string;
}

const ARTIFACT_COLUMNS = 'id, run_id, name, path, mime, size, sha256, storage_key, created_at';

function mapArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    runId: row.run_id,
    name: row.name,
    path: row.path,
    mime: row.mime,
    size: row.size === null || row.size === undefined ? null : Number(row.size),
    sha256: row.sha256,
    storageKey: row.storage_key,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

/** Where extracted sandbox snapshots live, on the ephemeral disk. */
export function artifactsRoot(): string {
  return path.join(process.cwd(), 'data', 'artifacts');
}

/** Content type for the download route. Anything unknown is a binary stream. */
export function mimeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.apk')) return 'application/vnd.android.package-archive';
  if (lower.endsWith('.aab')) return 'application/octet-stream';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.tar')) return 'application/x-tar';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'application/gzip';
  if (lower.endsWith('.ipa')) return 'application/octet-stream';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.md') || lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// validation + safe paths
// ---------------------------------------------------------------------------

/**
 * Ids (artifact, run, environment) become single path segments, so they must
 * be single-segment shaped: no separators, no dot segments, bounded length.
 * Covers `art_…`/`run_…` base64url ids and provider environment ids.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value) && !value.includes('..');
}

/** A single filename segment: no separators, no controls, not `.`/`..`. */
export function isValidArtifactName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\\0-\x1f\x7f]/.test(value)
  );
}

/**
 * A storage key is exactly `<artifactId>/<name>` in POSIX form — the only
 * shape this module writes. Anything else from the DB is treated as hostile
 * and never reaches the filesystem.
 */
function parseStorageKey(key: unknown): { id: string; name: string } | null {
  if (typeof key !== 'string' || key.length > MAX_NAME_LENGTH + 130) return null;
  const parts = key.split('/');
  if (parts.length !== 2) return null;
  const [id, name] = parts as [string, string];
  if (!isValidId(id) || !isValidArtifactName(name)) return null;
  return { id, name };
}

function isUnderRoot(rootResolved: string, targetResolved: string): boolean {
  return targetResolved === rootResolved || targetResolved.startsWith(rootResolved + path.sep);
}

/**
 * Resolve `segments` under `root`, asserting containment. Throws on escape —
 * callers either validate first (so this cannot fire) or catch and fail safe.
 */
function resolveUnder(root: string, ...segments: string[]): string {
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, ...segments);
  if (!isUnderRoot(rootResolved, target)) {
    throw new Error(`path escapes artifacts root: ${segments.join('/')}`);
  }
  return target;
}

/**
 * Assert that no existing component of `target` (below `root`) is a symlink
 * whose real target leaves `root`, and — when `finalMustNotBeLink` — that the
 * final component is not a symlink at all. Missing components are fine: they
 * will be created as real directories/files by us.
 */
function assertNoSymlinkEscape(root: string, target: string, finalMustNotBeLink = true): void {
  const rootResolved = path.resolve(root);
  if (!isUnderRoot(rootResolved, target)) throw new Error('path escapes artifacts root');
  let rootReal = rootResolved;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    return; // root does not exist yet; nothing under it can be a symlink
  }
  const relative = path.relative(rootResolved, target);
  if (!relative) return;
  const parts = relative.split(path.sep);
  let current = rootResolved;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i] as string);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return; // does not exist; deeper components cannot exist either
    }
    if (stat.isSymbolicLink()) {
      if (i === parts.length - 1 && finalMustNotBeLink) {
        throw new Error('refusing to follow symlinked artifact path');
      }
      const real = fs.realpathSync(current);
      if (!isUnderRoot(rootReal, real)) throw new Error('symlink escapes artifacts root');
    }
  }
}

/** mkdir -p a directory that must stay under `root`, symlink-checked. */
function ensureDirUnder(root: string, dir: string): void {
  const target = resolveUnder(root, path.relative(path.resolve(root), path.resolve(dir)));
  assertNoSymlinkEscape(root, target, false);
  fs.mkdirSync(target, { recursive: true });
  assertNoSymlinkEscape(root, target, false);
}

/** Remove a file/dir under `root` after containment + symlink checks. */
function removeUnder(root: string, target: string, recursive = false): void {
  const resolved = resolveUnder(root, path.relative(path.resolve(root), path.resolve(target)));
  if (resolved === path.resolve(root)) throw new Error('refusing to remove artifacts root');
  assertNoSymlinkEscape(root, resolved, true);
  fs.rmSync(resolved, { force: true, recursive });
}

function tempSibling(target: string): string {
  return `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
}

/** Write a small file atomically (temp + rename) under `root`. */
function writeFileAtomicUnder(root: string, target: string, data: string): void {
  ensureDirUnder(root, path.dirname(target));
  assertNoSymlinkEscape(root, target, true);
  const tmp = tempSibling(target);
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* best effort */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// in-process locks (per environment, per recorded path)
// ---------------------------------------------------------------------------

const locks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  locks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

// ---------------------------------------------------------------------------
// the record
// ---------------------------------------------------------------------------

/** Basename of an agent-supplied path, normalised. Null when there is none. */
export function artifactName(filePath: string): string | null {
  const cleaned = String(filePath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return null;
  const name = cleaned.slice(cleaned.lastIndexOf('/') + 1);
  return isValidArtifactName(name) ? name : null;
}

/**
 * Normalise a recorded path for dedup and later exact lookup: POSIX
 * separators, duplicate slashes and `.` segments collapsed, `..` resolved
 * lexically (never against the real filesystem). Null when unusable.
 */
function normaliseRecordedPath(filePath: string): string | null {
  const raw = String(filePath ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw.length > MAX_RECORDED_PATH_LENGTH || /[\0-\x1f\x7f]/.test(raw)) return null;
  const absolute = raw.startsWith('/');
  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!absolute) segments.push('..');
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  const name = segments[segments.length - 1] as string;
  if (!isValidArtifactName(name)) return null;
  return (absolute ? '/' : '') + segments.join('/');
}

/**
 * Remember that a mission produced a file.
 *
 * Idempotent per (run, path): the agent can mention the same output on every
 * build step, and the table should hold one row, not fifteen. Concurrent
 * mentions in this process are serialized on (run, path) so the
 * check-then-insert cannot duplicate; cross-process safety still needs a
 * unique index on `artifacts(run_id, path)` in the schema (the
 * `ON CONFLICT DO NOTHING` below then becomes the real guard).
 */
export async function recordArtifact(
  db: Db,
  runId: string,
  filePath: string,
): Promise<Artifact | null> {
  if (!isValidId(runId)) return null;
  const normalisedPath = normaliseRecordedPath(filePath);
  if (!normalisedPath) return null;
  const name = artifactName(normalisedPath);
  if (!name) return null;

  return withLock(`record:${runId}\0${normalisedPath}`, async () => {
    const existing = await db.query<ArtifactRow>(
      `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE run_id = $1 AND path = $2 LIMIT 1`,
      [runId, normalisedPath],
    );
    if (existing[0]) return mapArtifact(existing[0]);

    const rows = await db.query<ArtifactRow>(
      `INSERT INTO artifacts (id, run_id, name, path, mime)
            VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
         RETURNING ${ARTIFACT_COLUMNS}`,
      [newId('art'), runId, name, normalisedPath, mimeFor(name)],
    );
    if (rows[0]) return mapArtifact(rows[0]);

    // A concurrent insert of the same path won; read it back.
    const raced = await db.query<ArtifactRow>(
      `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE run_id = $1 AND path = $2 LIMIT 1`,
      [runId, normalisedPath],
    );
    return raced[0] ? mapArtifact(raced[0]) : null;
  });
}

export async function listArtifacts(db: Db, runId: string): Promise<Artifact[]> {
  if (!isValidId(runId)) return [];
  const rows = await db.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE run_id = $1 ORDER BY created_at ASC`,
    [runId],
  );
  return rows.map(mapArtifact);
}

export async function getArtifact(db: Db, id: string): Promise<Artifact | null> {
  if (!isValidId(id)) return null;
  const rows = await db.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id = $1`,
    [id],
  );
  return rows[0] ? mapArtifact(rows[0]) : null;
}

async function markStored(
  db: Db,
  id: string,
  stored: { size: number; sha256: string; storageKey: string },
): Promise<void> {
  if (!isValidId(id) || !parseStorageKey(stored.storageKey)) return;
  await db.query(
    `UPDATE artifacts SET size = $2, sha256 = $3, storage_key = $4 WHERE id = $1`,
    [id, stored.size, stored.sha256, stored.storageKey],
  );
}

/** Clear a cache pointer whose bytes are gone/corrupt, so it refetches. */
async function clearStored(db: Db, id: string, storageKey: string): Promise<void> {
  try {
    await db.query(
      `UPDATE artifacts SET size = NULL, sha256 = NULL, storage_key = NULL
        WHERE id = $1 AND storage_key = $2`,
      [id, storageKey],
    );
  } catch { /* best effort; the refetch below rewrites it anyway */ }
}

/**
 * Retention: files live on an ephemeral disk, so this is hygiene rather than
 * real storage. Rows older than the window go, their cached bytes with them,
 * and stale sandbox snapshot directories (which otherwise leak forever) are
 * pruned by age too. Every deletion is containment- and symlink-checked; a
 * hostile `storage_key` deletes nothing.
 */
export async function pruneArtifacts(db: Db, keepDays = 7): Promise<number> {
  const days = Number.isFinite(keepDays) ? Math.min(3650, Math.max(0, keepDays)) : 7;
  const rows = await db.query<{ id: string; storage_key: string | null }>(
    `DELETE FROM artifacts
      WHERE created_at < now() - ($1 || ' days')::interval
      RETURNING id, storage_key`,
    [String(days)],
  );

  const root = artifactsRoot();
  for (const row of rows) {
    const parsed = parseStorageKey(row.storage_key);
    if (!parsed) continue;
    try {
      removeUnder(root, resolveUnder(root, parsed.id, parsed.name));
      // Drop the per-artifact directory if it is now empty.
      try {
        fs.rmdirSync(resolveUnder(root, parsed.id));
      } catch { /* not empty / already gone */ }
    } catch {
      /* best effort: the row is gone, which is what matters */
    }
  }

  pruneSnapshots(root, Date.now() - days * 24 * 60 * 60_000);
  return rows.length;
}

/** Age-prune snapshot dirs (`_env/<envId>` and legacy `<envId>`) and temps. */
function pruneSnapshots(root: string, cutoffMs: number): void {
  const candidates: string[] = [];
  const scan = (dir: string, legacy: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!isValidId(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (legacy) {
        // Legacy snapshot dirs sit beside per-artifact dirs; only touch one
        // that actually holds snapshot state, never an artifact cache dir.
        const looksLikeSnapshot = ['snapshot.tar', 'extracted', 'snapshot.meta.json'].some((marker) =>
          fs.existsSync(path.join(full, marker)),
        );
        if (!looksLikeSnapshot) continue;
      }
      candidates.push(full);
    }
  };
  scan(path.join(root, '_env'), false);
  scan(root, true);

  for (const dir of candidates) {
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      // Age by the snapshot metadata/archive when present, else the dir.
      let mtime = stat.mtimeMs;
      for (const marker of ['snapshot.meta.json', 'snapshot.tar']) {
        try {
          mtime = Math.max(mtime, fs.lstatSync(path.join(dir, marker)).mtimeMs);
        } catch { /* absent */ }
      }
      if (mtime >= cutoffMs) continue;
      if (locks.has(`env:${path.basename(dir)}`)) continue; // in use
      removeUnder(root, dir, true);
    } catch { /* best effort hygiene */ }
  }
}

// ---------------------------------------------------------------------------
// the bytes: download
// ---------------------------------------------------------------------------

export interface DownloadDeps {
  apiKey: string;
  environmentId: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Stream the environment's workspace snapshot to a local file.
 *
 * Streamed rather than buffered: a snapshot is a whole Linux workspace, and
 * reading it into a Buffer is how a 512 MB instance dies. The body is capped
 * (`ARTIFACT_MAX_DOWNLOAD_BYTES`), written to a temp sibling, and atomically
 * renamed over `targetPath` only when complete — a partial download can
 * never be mistaken for a cached snapshot. Non-OK / oversized bodies are
 * cancelled, not left dangling. Returns the local path, or null when the
 * sandbox is gone (404 is ordinary) or the response is unusable.
 */
export async function downloadEnvironmentArchive(
  deps: DownloadDeps,
  targetPath: string,
): Promise<string | null> {
  const environmentId = deps.environmentId?.trim();
  if (!isValidId(environmentId) || !deps.apiKey) return null;

  let url: string;
  try {
    const base = new URL(deps.apiBase ?? DEFAULT_API_BASE);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
    url = `${base.toString().replace(/\/+$/, '')}/files/environment-${encodeURIComponent(environmentId)}:download?alt=media`;
  } catch {
    return null;
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const target = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    const parentStat = fs.lstatSync(path.dirname(target));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return null;
    const existing = fs.existsSync(target) ? fs.lstatSync(target) : null;
    if (existing?.isSymbolicLink()) return null;
  } catch {
    return null;
  }

  const response = await fetchImpl(url, {
    headers: { 'x-goog-api-key': deps.apiKey },
    signal: AbortSignal.timeout(deps.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
  });

  const cap = maxDownloadBytes();
  const declared = Number(response.headers?.get?.('content-length'));
  if (!response.ok || !response.body || (Number.isFinite(declared) && declared > cap)) {
    try {
      await response.body?.cancel();
    } catch { /* already closed */ }
    return null;
  }

  const tmp = tempSibling(target);
  let total = 0;
  try {
    const reader = response.body.getReader();
    const out = fs.createWriteStream(tmp, { flags: 'wx' });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`snapshot exceeds ${cap} byte download cap`);
        }
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
        }
      }
    } finally {
      out.end();
      await new Promise<void>((resolve) => out.once('close', resolve));
    }
    if (total === 0) throw new Error('snapshot download was empty');
    const fd = fs.openSync(tmp, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target); // atomic: readers see old or new, never partial
    return target;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* best effort */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// the bytes: safe tar extraction
// ---------------------------------------------------------------------------

/**
 * Minimal streaming ustar/pax/GNU-longname reader. Writing our own is the
 * point: every entry is validated *before* anything touches disk, links are
 * policy-checked, and size/count caps are enforced while streaming, so a
 * decompression bomb is stopped at the cap instead of after it fills disk.
 */

class TarReader {
  private iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private exhausted = false;

  constructor(stream: AsyncIterable<Buffer>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async fill(minimum: number): Promise<void> {
    while (this.buffer.length < minimum && !this.exhausted) {
      const { done, value } = await this.iterator.next();
      if (done) {
        this.exhausted = true;
        break;
      }
      if (value?.length) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, value]) : Buffer.from(value);
      }
    }
  }

  /** Exactly `n` bytes, or null at a clean EOF before the first byte. */
  async readExact(n: number): Promise<Buffer | null> {
    await this.fill(n);
    if (this.buffer.length === 0) return null;
    if (this.buffer.length < n) throw new Error('truncated tar archive');
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return Buffer.from(out);
  }

  /** Up to `n` bytes (at least 1 unless EOF). */
  async readUpTo(n: number): Promise<Buffer | null> {
    await this.fill(1);
    if (this.buffer.length === 0) return null;
    const take = Math.min(n, this.buffer.length);
    const out = Buffer.from(this.buffer.subarray(0, take));
    this.buffer = this.buffer.subarray(take);
    return out;
  }

  async skip(n: number): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      const chunk = await this.readUpTo(Math.min(remaining, 64 * 1024));
      if (!chunk) throw new Error('truncated tar archive');
      remaining -= chunk.length;
    }
  }
}

function tarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? length : nul).toString('utf-8');
}

function tarNumber(block: Buffer, start: number, length: number): number {
  const first = block[start] as number;
  if (first & 0x80) {
    // Base-256 (binary) encoding, used for very large sizes.
    let value = BigInt(first & 0x7f);
    for (let i = start + 1; i < start + length; i++) {
      value = (value << 8n) | BigInt(block[i] as number);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('tar entry size too large');
    return Number(value);
  }
  const text = tarString(block, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('invalid tar numeric field');
  return parseInt(text, 8);
}

function verifyTarChecksum(block: Buffer): void {
  const storedText = tarString(block, 148, 8).trim();
  const stored = /^[0-7]+$/.test(storedText) ? parseInt(storedText, 8) : NaN;
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : (block[i] as number);
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  if (stored !== unsigned && stored !== signed) throw new Error('tar header checksum mismatch');
}

/** Parse pax extended-header records (`<len> <key>=<value>\n`). */
function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.subarray(offset, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) {
      throw new Error('invalid pax header');
    }
    const record = data.subarray(space + 1, offset + length).toString('utf-8').replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    offset += length;
  }
  return out;
}

/**
 * Validate an archive member name and return its safe relative segments.
 * Absolute paths, drive prefixes, NULs, and any `..` segment reject the
 * whole archive — a snapshot that tries to climb out is not partially
 * trusted.
 */
function safeEntrySegments(name: string): string[] {
  if (!name || name.length > MAX_RECORDED_PATH_LENGTH || /[\0-\x1f\x7f]/.test(name)) {
    throw new Error(`unsafe tar entry name: ${JSON.stringify(name.slice(0, 80))}`);
  }
  const posix = name.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw new Error(`absolute tar entry rejected: ${name.slice(0, 80)}`);
  }
  const segments: string[] = [];
  for (const segment of posix.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw new Error(`traversing tar entry rejected: ${name.slice(0, 80)}`);
    if (segment.length > MAX_NAME_LENGTH) throw new Error('tar entry segment too long');
    segments.push(segment);
  }
  if (segments.length > MAX_WALK_DEPTH) throw new Error('tar entry nested too deeply');
  return segments;
}

/** A link target must resolve inside the extraction root. */
function assertLinkInside(root: string, linkDirSegments: string[], target: string): string[] {
  if (!target || target.length > MAX_RECORDED_PATH_LENGTH || /[\0-\x1f\x7f]/.test(target)) {
    throw new Error('unsafe tar link target');
  }
  const posix = target.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw new Error('absolute tar link target rejected');
  }
  const resolved = [...linkDirSegments];
  for (const segment of posix.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) throw new Error('tar link escapes extraction root');
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  // Belt and braces on the resolved filesystem path.
  resolveUnder(root, ...resolved);
  return resolved;
}

interface ExtractStats {
  entries: number;
  files: number;
  bytes: number;
}

async function extractTarStream(
  archivePath: string,
  intoDir: string,
): Promise<ExtractStats> {
  const root = path.resolve(intoDir);
  const byteCap = maxExtractBytes();
  const fileCap = maxExtractFiles();

  // Detect gzip by magic bytes; plain tar otherwise.
  const fd = fs.openSync(archivePath, 'r');
  const magic = Buffer.alloc(2);
  const read = fs.readSync(fd, magic, 0, 2, 0);
  fs.closeSync(fd);
  const source = fs.createReadStream(archivePath);
  let stream: AsyncIterable<Buffer> = source;
  if (read === 2 && magic[0] === 0x1f && magic[1] === 0x8b) {
    const gunzip = zlib.createGunzip();
    source.on('error', (err) => gunzip.destroy(err));
    stream = source.pipe(gunzip);
  }
  const reader = new TarReader(stream);

  const stats: ExtractStats = { entries: 0, files: 0, bytes: 0 };
  const symlinkPaths = new Set<string>(); // posix relative paths that are links
  const fileSizes = new Map<string, number>(); // for duplicate-entry accounting
  let paxPath: string | null = null;
  let paxLink: string | null = null;
  let paxSize: number | null = null;
  let longName: string | null = null;
  let longLink: string | null = null;

  const ensureParentDirs = (segments: string[]): void => {
    let current = root;
    const walked: string[] = [];
    for (const segment of segments.slice(0, -1)) {
      walked.push(segment);
      if (symlinkPaths.has(walked.join('/'))) {
        throw new Error('tar entry writes through a symlinked directory');
      }
      current = path.join(current, segment);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(current);
      } catch { /* create below */ }
      if (stat) {
        if (stat.isSymbolicLink()) throw new Error('tar entry writes through a symlinked directory');
        if (!stat.isDirectory()) throw new Error('tar entry parent is not a directory');
      } else {
        fs.mkdirSync(current);
      }
    }
  };

  for (;;) {
    const block = await reader.readExact(512);
    if (!block) break; // clean EOF
    if (block.every((byte) => byte === 0)) break; // end-of-archive marker
    verifyTarChecksum(block);

    const type = String.fromCharCode(block[156] as number);
    const headerSize = tarNumber(block, 124, 12);
    const size = paxSize ?? headerSize;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid tar entry size');
    const padding = (512 - (size % 512)) % 512;

    // Metadata entries describe the *next* entry; consume and continue.
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (size > 1024 * 1024) throw new Error('tar metadata entry too large');
      const data = size > 0 ? await reader.readExact(size) : Buffer.alloc(0);
      if (!data && size > 0) throw new Error('truncated tar archive');
      await reader.skip(padding);
      if (type === 'x') {
        const pax = parsePax(data as Buffer);
        paxPath = pax.get('path') ?? null;
        paxLink = pax.get('linkpath') ?? null;
        const paxSizeText = pax.get('size');
        paxSize = paxSizeText !== undefined ? Number(paxSizeText) : null;
        if (paxSize !== null && (!Number.isSafeInteger(paxSize) || paxSize < 0)) {
          throw new Error('invalid pax size');
        }
        // Sparse-file pax keys mean the stored bytes are not the file bytes.
        for (const key of pax.keys()) {
          if (key.startsWith('GNU.sparse')) throw new Error('sparse tar entries are not accepted');
        }
      } else if (type === 'L') {
        longName = (data as Buffer).toString('utf-8').replace(/\0.*$/s, '');
      } else if (type === 'K') {
        longLink = (data as Buffer).toString('utf-8').replace(/\0.*$/s, '');
      }
      continue;
    }

    stats.entries += 1;
    if (stats.entries > fileCap) throw new Error(`tar archive exceeds ${fileCap} entry cap`);

    const prefix = tarString(block, 345, 155);
    const headerName = tarString(block, 0, 100);
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${headerName}` : headerName);
    const linkName = paxLink ?? longLink ?? tarString(block, 157, 100);
    paxPath = null;
    paxLink = null;
    paxSize = null;
    longName = null;
    longLink = null;

    const segments = safeEntrySegments(name);
    if (segments.length === 0) {
      // The archive root itself ('.' entry); nothing to create.
      await reader.skip(size + padding);
      continue;
    }
    const relativePosix = segments.join('/');
    const target = resolveUnder(root, ...segments);

    if (type === '5') {
      // Directory.
      await reader.skip(size + padding);
      ensureParentDirs([...segments, '.keep']);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(target);
      } catch { /* create below */ }
      if (stat?.isSymbolicLink()) throw new Error('tar directory entry replaces a symlink');
      if (stat && !stat.isDirectory()) throw new Error('tar directory entry over a file');
      if (!stat) fs.mkdirSync(target);
      continue;
    }

    if (type === '2') {
      // Symlink: only relative targets that stay inside the root.
      await reader.skip(size + padding);
      assertLinkInside(root, segments.slice(0, -1), linkName);
      ensureParentDirs(segments);
      const existing = fs.existsSync(target) || isSymlink(target) ? fs.lstatSync(target) : null;
      if (existing?.isDirectory()) throw new Error('tar symlink entry over a directory');
      if (existing) {
        fs.rmSync(target, { force: true });
        const previousSize = fileSizes.get(relativePosix) ?? 0;
        stats.bytes -= previousSize;
        fileSizes.delete(relativePosix);
      }
      fs.symlinkSync(linkName.replace(/\\/g, '/'), target);
      symlinkPaths.add(relativePosix);
      continue;
    }

    if (type === '1') {
      // Hardlink: only to an already-extracted regular file inside the root.
      await reader.skip(size + padding);
      const targetSegments = safeEntrySegments(linkName);
      const linkSource = resolveUnder(root, ...targetSegments);
      if (symlinkPaths.has(targetSegments.join('/'))) {
        throw new Error('tar hardlink to a symlink rejected');
      }
      ensureParentDirs(segments);
      const sourceStat = fs.lstatSync(linkSource); // throws if not extracted yet
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        throw new Error('tar hardlink source is not a regular file');
      }
      const existing = fs.existsSync(target) || isSymlink(target) ? fs.lstatSync(target) : null;
      if (existing?.isDirectory()) throw new Error('tar hardlink entry over a directory');
      if (existing) fs.rmSync(target, { force: true });
      fs.linkSync(linkSource, target);
      symlinkPaths.delete(relativePosix);
      stats.files += 1;
      continue;
    }

    if (type !== '0' && type !== '\0' && type !== '7') {
      // Character/block devices, FIFOs, sparse files, etc. never belong in
      // a workspace snapshot we are about to serve files from.
      throw new Error(`unsupported tar entry type ${JSON.stringify(type)} rejected`);
    }

    // Regular file. Enforce caps *before* writing the bytes.
    const previousSize = fileSizes.get(relativePosix) ?? 0;
    if (stats.bytes - previousSize + size > byteCap) {
      throw new Error(`tar archive exceeds ${byteCap} byte extracted cap`);
    }
    ensureParentDirs(segments);
    const existing = fs.existsSync(target) || isSymlink(target) ? fs.lstatSync(target) : null;
    if (existing?.isSymbolicLink()) throw new Error('tar file entry replaces a symlink');
    if (existing?.isDirectory()) throw new Error('tar file entry over a directory');

    const mode = tarNumber(block, 100, 8);
    const out = fs.createWriteStream(target, { flags: 'w', mode: mode & 0o111 ? 0o755 : 0o644 });
    let remaining = size;
    try {
      while (remaining > 0) {
        const chunk = await reader.readUpTo(Math.min(remaining, 64 * 1024));
        if (!chunk) throw new Error('truncated tar archive');
        remaining -= chunk.length;
        if (!out.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
        }
      }
    } finally {
      out.end();
      await new Promise<void>((resolve) => out.once('close', resolve));
    }
    await reader.skip(padding);
    // Strip any setuid/setgid/sticky bits a hostile archive requested.
    try {
      fs.chmodSync(target, mode & 0o111 ? 0o755 : 0o644);
    } catch { /* mode is cosmetic here */ }
    stats.bytes = stats.bytes - previousSize + size;
    fileSizes.set(relativePosix, size);
    stats.files += 1;
    symlinkPaths.delete(relativePosix);
  }

  return stats;
}

function isSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Post-extraction verification: walk the tree (async, no symlink following)
 * and confirm caps, no special files, and no symlink resolving outside.
 */
async function verifyExtractedTree(root: string): Promise<void> {
  const rootResolved = path.resolve(root);
  const rootReal = fs.realpathSync(rootResolved);
  const byteCap = maxExtractBytes();
  const fileCap = maxExtractFiles();
  let entries = 0;
  let bytes = 0;
  const seenInodes = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootResolved, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    if (depth > MAX_WALK_DEPTH) throw new Error('extracted tree nested too deeply');
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      entries += 1;
      if (entries > fileCap) throw new Error('extracted tree exceeds entry cap');
      const full = path.join(dir, dirent.name);
      const stat = await fs.promises.lstat(full);
      if (stat.isSymbolicLink()) {
        const target = await fs.promises.readlink(full);
        if (path.isAbsolute(target)) throw new Error('extracted symlink is absolute');
        const resolved = path.resolve(path.dirname(full), target);
        if (!isUnderRoot(rootResolved, resolved) && !isUnderRoot(rootReal, resolved)) {
          throw new Error('extracted symlink escapes root');
        }
        continue;
      }
      if (stat.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!stat.isFile()) throw new Error('extracted tree contains a special file');
      const inodeKey = `${stat.dev}:${stat.ino}`;
      if (!seenInodes.has(inodeKey)) {
        seenInodes.add(inodeKey);
        bytes += stat.size;
        if (bytes > byteCap) throw new Error('extracted tree exceeds byte cap');
      }
    }
  }
}

/**
 * Extract an archive safely into `intoDir`, replacing any previous contents.
 *
 * Extraction happens in a temp sibling directory; only after the whole
 * archive validates and the tree re-verifies is it swapped into place, so a
 * hostile or truncated archive never leaves a partial tree that later code
 * mistakes for a complete snapshot.
 */
export async function extractArchive(archivePath: string, intoDir: string): Promise<void> {
  const archive = path.resolve(archivePath);
  const destination = path.resolve(intoDir);
  const archiveStat = fs.lstatSync(archive);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) {
    throw new Error('archive is not a regular file');
  }
  if (archiveStat.size > maxDownloadBytes()) throw new Error('archive exceeds size cap');
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true });
  if (isSymlink(parent) || isSymlink(destination)) {
    throw new Error('refusing to extract through a symlink');
  }

  const staging = tempSibling(destination);
  fs.mkdirSync(staging, { recursive: false });
  try {
    await extractTarStream(archive, staging);
    await verifyExtractedTree(staging);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  // Swap staging into place; keep the old tree until the new one is in.
  const trash = tempSibling(destination);
  let movedOld = false;
  try {
    if (fs.existsSync(destination)) {
      fs.renameSync(destination, trash);
      movedOld = true;
    }
    fs.renameSync(staging, destination);
  } catch (err) {
    if (movedOld && !fs.existsSync(destination)) {
      try {
        fs.renameSync(trash, destination);
      } catch { /* leave trash for prune */ }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  if (movedOld) fs.rmSync(trash, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// the bytes: lookup + materialize
// ---------------------------------------------------------------------------

interface Candidate {
  absolutePath: string;
  relativePosix: string;
  depth: number;
  exactCase: boolean;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.exactCase !== b.exactCase) return a.exactCase ? -1 : 1;
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.relativePosix < b.relativePosix ? -1 : a.relativePosix > b.relativePosix ? 1 : 0;
}

/**
 * Find a file by basename anywhere in the extracted tree.
 *
 * Only the basename is ever used, so a path from the agent cannot climb out
 * of the extraction root; symlinks are never followed, the walk is bounded,
 * exact-case matches win over case-insensitive ones, and ties break
 * deterministically (shallowest, then lexicographic) instead of by readdir
 * order. Prefer the recorded-path-aware lookup in `materializeArtifact`;
 * this stays for API compatibility.
 */
export function findFileByBasename(root: string, basename: string): string | null {
  const wanted = artifactName(String(basename ?? '').replace(/\\/g, '/'));
  if (!wanted) return null;
  const rootResolved = path.resolve(root);
  try {
    const stat = fs.lstatSync(rootResolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  } catch {
    return null;
  }

  const matches: Candidate[] = [];
  let scanned = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootResolved, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    if (depth > MAX_WALK_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_WALK_ENTRIES) return matches.sort(compareCandidates)[0]?.absolutePath ?? null;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue; // symlinks/special files are never served
      if (entry.name.toLowerCase() !== wanted.toLowerCase()) continue;
      const resolved = path.resolve(full);
      if (!isUnderRoot(rootResolved, resolved)) continue;
      matches.push({
        absolutePath: resolved,
        relativePosix: path.relative(rootResolved, resolved).split(path.sep).join('/'),
        depth: depth + 1,
        exactCase: entry.name === wanted,
      });
    }
  }
  return matches.sort(compareCandidates)[0]?.absolutePath ?? null;
}

/**
 * Async recorded-path-aware lookup. The recorded path is matched as a suffix
 * of the extracted relative path (the snapshot root rarely equals the
 * agent's cwd), longest suffix first — so `out/app.apk` beats an unrelated
 * same-named file elsewhere. Basename matching (exact case, then
 * case-insensitive, deterministic ties) is only the fallback.
 */
async function findRecordedFile(
  root: string,
  recordedPath: string | null,
  name: string,
): Promise<string | null> {
  const rootResolved = path.resolve(root);
  const rootStat = await fs.promises.lstat(rootResolved).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return null;

  const recordedSegments = (normaliseRecordedPath(recordedPath ?? '') ?? name)
    .replace(/^\//, '')
    .split('/')
    .filter((segment) => segment && segment !== '..');

  const candidates: Candidate[] = [];
  let scanned = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootResolved, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    if (depth > MAX_WALK_DEPTH) continue;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_WALK_ENTRIES) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.toLowerCase() !== name.toLowerCase()) continue;
      const resolved = path.resolve(full);
      if (!isUnderRoot(rootResolved, resolved)) continue;
      candidates.push({
        absolutePath: resolved,
        relativePosix: path.relative(rootResolved, resolved).split(path.sep).join('/'),
        depth: depth + 1,
        exactCase: entry.name === name,
      });
    }
  }
  if (candidates.length === 0) return null;

  // Longest recorded-path suffix match wins; a single-segment (basename)
  // suffix only counts when the recorded path itself was a bare basename.
  let best: Candidate | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const relativeSegments = candidate.relativePosix.split('/');
    const maxK = Math.min(relativeSegments.length, recordedSegments.length);
    let score = 0;
    for (let k = maxK; k >= 1; k--) {
      const recordedSuffix = recordedSegments.slice(-k).join('/');
      const relativeSuffix = relativeSegments.slice(-k).join('/');
      if (recordedSuffix === relativeSuffix) {
        score = k;
        break;
      }
    }
    if (score < 2 && recordedSegments.length > 1) score = 0;
    if (
      score > bestScore ||
      (score === bestScore && score > 0 && best !== null && compareCandidates(candidate, best) < 0)
    ) {
      best = candidate;
      bestScore = score;
    }
  }
  if (best && bestScore > 0) return best.absolutePath;
  return candidates.sort(compareCandidates)[0]?.absolutePath ?? null;
}

/** Streaming SHA-256 — never loads the file into memory. */
async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Copy while hashing, to a temp file, then atomically rename into place. */
async function copyAtomicWithHash(
  root: string,
  source: string,
  target: string,
): Promise<{ size: number; sha256: string }> {
  ensureDirUnder(root, path.dirname(target));
  assertNoSymlinkEscape(root, target, true);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const tmp = tempSibling(target);
  try {
    await pipeline(fs.createReadStream(source), meter, fs.createWriteStream(tmp, { flags: 'wx' }));
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* best effort */ }
    throw err;
  }
  return { size, sha256: hash.digest('hex') };
}

export interface MaterializeDeps extends DownloadDeps {
  db: Db;
}

export interface MaterializeResult {
  absolutePath: string;
  size: number;
  /** True when the bytes were copied out of a fresh sandbox download. */
  fetched: boolean;
}

interface SnapshotMeta {
  version: 2;
  archiveSha256: string;
  archiveSize: number;
  fetchedAt: number;
  /** Archive hash the current `extracted/` tree was built from. */
  extractedSha256: string | null;
}

function readSnapshotMeta(metaPath: string): SnapshotMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Partial<SnapshotMeta>;
    if (
      parsed.version !== 2 ||
      typeof parsed.archiveSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed.archiveSha256) ||
      typeof parsed.archiveSize !== 'number' ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    return {
      version: 2,
      archiveSha256: parsed.archiveSha256,
      archiveSize: parsed.archiveSize,
      fetchedAt: parsed.fetchedAt,
      extractedSha256:
        typeof parsed.extractedSha256 === 'string' ? parsed.extractedSha256 : null,
    };
  } catch {
    return null;
  }
}

/**
 * Serve from the per-artifact cache when it is provably intact: storage key
 * strictly valid, path contained and not a symlink, regular file, and size
 * matching the record. A size mismatch means a partial/corrupt cache entry:
 * delete the bytes and clear the pointer so the caller refetches.
 */
async function cachedArtifact(
  deps: MaterializeDeps,
  artifact: Artifact,
  root: string,
): Promise<MaterializeResult | null> {
  const parsed = parseStorageKey(artifact.storageKey);
  if (!parsed || parsed.id !== artifact.id) return null;
  const cached = resolveUnder(root, parsed.id, parsed.name);
  let stat: fs.Stats;
  try {
    assertNoSymlinkEscape(root, cached, true);
    stat = fs.lstatSync(cached);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  if (artifact.size !== null && artifact.size !== stat.size) {
    try {
      removeUnder(root, cached);
    } catch { /* refetch will overwrite atomically */ }
    await clearStored(deps.db, artifact.id, artifact.storageKey as string);
    return null;
  }
  return { absolutePath: cached, size: stat.size, fetched: false };
}

/**
 * Get an artifact's bytes onto this disk, from cache or from the sandbox.
 *
 * Cache first: the second download of a file from the same environment must
 * not pull the whole workspace again. The snapshot itself is versioned by
 * archive hash and refreshed after `ARTIFACT_SNAPSHOT_TTL_MS`, so a rebuilt
 * file is eventually picked up; a failed refresh falls back to the stale
 * snapshot rather than failing a download that used to work. All of this is
 * serialized per environment.
 */
export async function materializeArtifact(
  deps: MaterializeDeps,
  artifact: Artifact,
): Promise<MaterializeResult | null> {
  const root = artifactsRoot();
  if (!isValidId(artifact?.id)) return null;

  // Re-read the row first. Callers hold whatever they loaded before the
  // previous download wrote `storage_key`, and trusting that stale copy makes
  // the cache invisible — which turns every second request into another
  // workspace download.
  const fresh = (await getArtifact(deps.db, artifact.id)) ?? artifact;
  if (!isValidId(fresh.id) || !isValidArtifactName(fresh.name)) return null;

  const hit = await cachedArtifact(deps, fresh, root);
  if (hit) return hit;

  const environmentId = deps.environmentId?.trim();
  if (!isValidId(environmentId) || !deps.apiKey) return null;

  return withLock(`env:${environmentId}`, async () => {
    try {
      // Double-check the cache: a concurrent request for this environment
      // may have materialized the same artifact while we waited.
      const reread = (await getArtifact(deps.db, fresh.id)) ?? fresh;
      const hitAfterWait = await cachedArtifact(deps, reread, root);
      if (hitAfterWait) return hitAfterWait;

      const envDir = resolveUnder(root, '_env', environmentId);
      ensureDirUnder(root, envDir);
      const archivePath = resolveUnder(root, '_env', environmentId, 'snapshot.tar');
      const extractDir = resolveUnder(root, '_env', environmentId, 'extracted');
      const metaPath = resolveUnder(root, '_env', environmentId, 'snapshot.meta.json');
      for (const p of [archivePath, extractDir, metaPath]) {
        assertNoSymlinkEscape(root, p, true);
      }

      let meta = readSnapshotMeta(metaPath);
      const archiveStat = fs.existsSync(archivePath) ? fs.lstatSync(archivePath) : null;
      const archiveUsable =
        archiveStat?.isFile() && !archiveStat.isSymbolicLink() && archiveStat.size > 0;
      // Without matching metadata an on-disk archive may be a legacy partial
      // download; it is only a fallback, never trusted as fresh.
      const metaMatchesArchive =
        meta !== null && archiveUsable && archiveStat !== null && meta.archiveSize === archiveStat.size;
      const snapshotFresh =
        metaMatchesArchive && Date.now() - (meta as SnapshotMeta).fetchedAt < snapshotTtlMs();

      if (!snapshotFresh) {
        let downloaded: string | null = null;
        try {
          downloaded = await downloadEnvironmentArchive(
            { ...deps, environmentId },
            archivePath,
          );
        } catch (err) {
          console.warn(
            `[artifacts] snapshot refresh failed for ${environmentId}:`,
            (err as Error).message,
          );
        }
        if (downloaded) {
          const stat = fs.lstatSync(archivePath);
          const archiveSha256 = await sha256File(archivePath);
          meta = {
            version: 2,
            archiveSha256,
            archiveSize: stat.size,
            fetchedAt: Date.now(),
            // Keep the extracted tree only if it came from identical bytes.
            extractedSha256:
              meta?.extractedSha256 === archiveSha256 ? archiveSha256 : null,
          };
          writeFileAtomicUnder(root, metaPath, JSON.stringify(meta));
        } else if (!archiveUsable) {
          return null; // sandbox gone and nothing cached: an honest null
        }
        // Refresh failed but a snapshot exists: serve stale, update nothing.
      }

      const currentArchive = fs.lstatSync(archivePath);
      const archiveSha256 =
        meta && meta.archiveSize === currentArchive.size
          ? meta.archiveSha256
          : await sha256File(archivePath);
      const extractedReady =
        meta?.extractedSha256 === archiveSha256 &&
        fs.existsSync(extractDir) &&
        fs.lstatSync(extractDir).isDirectory() &&
        !isSymlink(extractDir);

      if (!extractedReady) {
        try {
          await extractArchive(archivePath, extractDir);
        } catch (err) {
          // Corrupt/hostile archive: invalidate the partial cache so the
          // next request re-downloads instead of retrying the same bytes.
          try {
            removeUnder(root, archivePath);
            removeUnder(root, metaPath);
          } catch { /* best effort */ }
          throw err;
        }
        meta = {
          version: 2,
          archiveSha256,
          archiveSize: currentArchive.size,
          fetchedAt: meta?.fetchedAt ?? Date.now(),
          extractedSha256: archiveSha256,
        };
        writeFileAtomicUnder(root, metaPath, JSON.stringify(meta));
      }

      const found = await findRecordedFile(extractDir, reread.path, reread.name);
      if (!found) return null;
      const foundStat = fs.lstatSync(found);
      if (!foundStat.isFile() || foundStat.isSymbolicLink()) return null;
      assertNoSymlinkEscape(extractDir, found, true);

      // Copy into a per-artifact location so the cache key is the artifact,
      // not a path inside a tree that a later extraction may replace.
      const storageKey = `${reread.id}/${reread.name}`;
      const target = resolveUnder(root, reread.id, reread.name);
      const { size, sha256 } = await copyAtomicWithHash(root, found, target);
      try {
        await markStored(deps.db, reread.id, { size, sha256, storageKey });
      } catch (err) {
        // Bytes are on disk and servable; a failed pointer update only
        // costs a refetch next time, not this download.
        console.warn(`[artifacts] could not record storage for ${reread.id}:`, (err as Error).message);
      }
      return { absolutePath: target, size, fetched: true };
    } catch (err) {
      console.warn(`[artifacts] could not materialize ${fresh.name}:`, (err as Error).message);
      return null;
    }
  });
}
