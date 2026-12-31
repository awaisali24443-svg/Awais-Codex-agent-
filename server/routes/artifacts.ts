/**
 * Artifact routes.
 *
 *   GET /api/runs/:id/artifacts      what this mission produced (the record)
 *   GET /api/artifacts/:id/download  the bytes, fetched from the sandbox on demand
 *
 * The download is lazy on purpose. Pulling a whole workspace snapshot when
 * nobody has asked for the file wastes bandwidth, disk and time — and on the
 * free tier all three are scarce. First request materialises it; every request
 * after that is served from the local copy.
 *
 * When the bytes cannot be produced the route says why, in words, with a 404.
 * A missing artifact is a fact about the world (the sandbox expired, the build
 * never ran), not a server error, and definitely not an empty file.
 *
 * The sandbox download is authorised with the Gemini key from Settings when
 * one is stored there, falling back to the environment key — the same
 * resolution the engine uses. (Previously only the env key was passed, so
 * downloads 404'd for exactly the paste-your-key-in-Settings setup the UI
 * promotes.)
 *
 * Express 4 does not catch async handler rejections, so every handler is
 * wrapped: a DB error becomes a 500 JSON response instead of a hung socket.
 */
import { Router, type Request, type Response } from 'express';

import type { AppConfig } from '../config.js';
import type { Db } from '../db.js';
import { getArtifact, listArtifacts, materializeArtifact } from '../artifacts.js';
import { getRun } from '../runs.js';
import { createStores, type SecretsStore } from '../settings.js';

export interface ArtifactRouteDeps {
  db: Db;
  config: AppConfig;
  /**
   * Live secrets store, when the caller has one. Optional: without it the
   * download builds a store from `db` + `config` and loads it fresh, so a
   * Settings-stored key is honoured either way with no wiring change needed.
   */
  secrets?: SecretsStore;
  /** Injected in tests, which point the sandbox download at a local fake. */
  fetchImpl?: typeof fetch;
}

/** Generated ids are `run_<base64url>` / `art_<base64url>`; stay lenient. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** A stored mime is only trusted as a header value if it looks like one. */
const MIME_PATTERN = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;

/** Content-Disposition needs a filename that cannot break the header. */
function safeFilename(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
    .replace(/\.+$/, '');
  return cleaned || 'artifact';
}

function safeMime(mime: string | null): string {
  return mime && MIME_PATTERN.test(mime) ? mime : 'application/octet-stream';
}

/** Wrap an async handler so a rejection becomes a 500 instead of a hung socket. */
function handle(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => void {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => {
      console.error('[artifacts] request failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res
          .status(500)
          .json({ error: 'artifact_failed', message: 'The artifact request failed.' });
      } else {
        res.destroy(err instanceof Error ? err : undefined);
      }
    });
  };
}

export function createArtifactRoutes({ db, config, secrets, fetchImpl }: ArtifactRouteDeps): Router {
  const router = Router();

  /**
   * The Gemini key as Settings currently holds it. A fresh store is loaded
   * per download when no live store was injected, so a key pasted into
   * Settings after boot works without a restart. Any failure to read the
   * store falls back to the environment key rather than failing a download
   * that may already be materialised locally.
   */
  async function geminiApiKey(): Promise<string> {
    try {
      if (secrets) return secrets.get('gemini_api_key') || config.geminiApiKey;
      const store = createStores(db, config).secrets;
      await store.load();
      return store.get('gemini_api_key') || config.geminiApiKey;
    } catch (err) {
      console.warn(
        '[artifacts] could not read the stored Gemini key, using the environment key:',
        err instanceof Error ? err.message : err,
      );
      return config.geminiApiKey;
    }
  }

  router.get(
    '/runs/:id/artifacts',
    handle(async (req: Request, res: Response) => {
      if (!ID_PATTERN.test(req.params.id)) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      const run = await getRun(db, req.params.id);
      if (!run) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }

      const artifacts = await listArtifacts(db, run.id);
      res.json({
        artifacts: artifacts.map((artifact) => ({
          id: artifact.id,
          name: artifact.name,
          path: artifact.path,
          mime: artifact.mime,
          size: artifact.size,
          createdAt: artifact.createdAt,
          downloadUrl: `/api/artifacts/${encodeURIComponent(artifact.id)}/download`,
          /** False until someone has downloaded it once. */
          stored: artifact.storageKey !== null,
          // The sandbox is the only source of the bytes, so this is what makes a
          // download possible at all.
          environmentId: run.environmentId,
        })),
      });
    }),
  );

  router.get(
    '/artifacts/:id/download',
    handle(async (req: Request, res: Response) => {
      if (!ID_PATTERN.test(req.params.id)) {
        res.status(404).json({ error: 'artifact_not_found' });
        return;
      }
      const artifact = await getArtifact(db, req.params.id);
      if (!artifact) {
        res.status(404).json({ error: 'artifact_not_found' });
        return;
      }

      const run = await getRun(db, artifact.runId);
      const materialized = await materializeArtifact(
        {
          db,
          apiKey: await geminiApiKey(),
          environmentId: run?.environmentId ?? '',
          fetchImpl,
        },
        artifact,
      );

      if (!materialized) {
        res.status(404).json({
          error: 'artifact_unavailable',
          message: run?.environmentId
            ? `"${artifact.name}" is recorded for this mission but is not in the sandbox snapshot any more. ` +
              'Remote environments expire, and a file that was never built cannot be collected.'
            : `"${artifact.name}" is recorded, but the mission that produced it no longer has a sandbox to read it from.`,
          artifact: { id: artifact.id, name: artifact.name, path: artifact.path },
        });
        return;
      }

      res.setHeader('Content-Type', safeMime(artifact.mime));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      if (Number.isSafeInteger(materialized.size) && materialized.size >= 0) {
        res.setHeader('Content-Length', String(materialized.size));
      }
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeFilename(artifact.name)}"`,
      );
      res.sendFile(materialized.absolutePath, (err) => {
        if (!err) return;
        console.error('[artifacts] sendFile failed:', err.message);
        if (!res.headersSent) {
          // Drop the download headers so the JSON error is not mislabelled.
          res.removeHeader('Content-Disposition');
          res.removeHeader('Content-Length');
          res.status(500).json({ error: 'artifact_read_failed' });
        } else {
          res.destroy(err);
        }
      });
    }),
  );

  return router;
}
