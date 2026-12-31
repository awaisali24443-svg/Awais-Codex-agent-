/**
 * Memory routes — what the operator can see and correct.
 *
 * Recall and learning happen automatically inside every mission; these
 * endpoints exist so the store is never a black box. Anything the agent
 * remembers can be read, corrected and deleted here, which is the difference
 * between a feature and a haunting.
 *
 * All of it is behind `requireSession` (mounted in app.ts), so the only caller
 * is the operator.
 *
 * Route order matters: the literal `/memory/profile`, `/memory/search` and
 * `/memory/clear` routes are registered BEFORE `/memory/:id`, and `:id` is
 * additionally constrained so a literal segment can never be captured as an
 * id. (Previously `PUT /memory/:id` shadowed `PUT /memory/profile`, so every
 * profile update 404'd as a missing memory.)
 *
 * Express 4 does not catch async handler rejections, so every handler is
 * wrapped: a DB error becomes a 500 JSON response instead of a hung socket.
 */
import { Router, type Request, type Response } from 'express';

import type { Db } from '../db.js';
import {
  MEMORY_CATEGORIES,
  addMemory,
  clearMemories,
  countMemories,
  deleteMemory,
  getProfile,
  isMemoryCategory,
  isMemorySource,
  listMemories,
  recallMemories,
  updateMemory,
  updateProfile,
  type ProfilePatch,
} from '../memory.js';

export interface MemoryRouteDeps {
  db: Db;
}

const MAX_CONTENT_CHARS = 1_000;
const MAX_PROMPT_CHARS = 8_000;
const MAX_KEY_CHARS = 200;
const MAX_TAGS = 20;
const MAX_TAG_CHARS = 64;
const MAX_PROFILE_FIELD_CHARS = 200;
const MAX_LANGUAGE_CHARS = 64;
const MAX_ENVIRONMENT_CHARS = 1_000;
const MAX_FRAMEWORKS = 50;
const MAX_FRAMEWORK_CHARS = 100;
const MAX_DIRECTIVES = 50;
const MAX_DIRECTIVE_CHARS = 1_000;
const MAX_ATTRIBUTE_KEYS = 100;
const MAX_ATTRIBUTE_KEY_CHARS = 128;
const MAX_ATTRIBUTES_JSON_CHARS = 16_384;

/** Literal segments that must never be treated as a memory id. */
const RESERVED_IDS = new Set(['profile', 'search', 'clear']);
/** Generated ids are `mem_<base64url>`; stay lenient for legacy rows. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isValidId(id: string): boolean {
  return ID_PATTERN.test(id) && !RESERVED_IDS.has(id);
}

/** Wrap an async handler so a rejection becomes a 500 instead of a hung socket. */
function handle(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => void {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => {
      console.error('[memory] request failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'memory_failed', message: 'The memory request failed.' });
      }
    });
  };
}

type Body = Record<string, unknown>;

/** The JSON body as a plain object, or null when it is some other JSON shape. */
function asBody(req: Request): Body | null {
  const body: unknown = req.body ?? {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  return body as Body;
}

function badBody(res: Response): void {
  res.status(400).json({ error: 'bad_body', message: 'request body must be a JSON object' });
}

function badField(res: Response, error: string, message: string): void {
  res.status(400).json({ error, message });
}

function tooLong(res: Response, error: string, field: string, length: number, limit: number): void {
  res.status(413).json({
    error,
    message: `${field} is ${length} characters; the limit is ${limit}`,
  });
}

/**
 * Validate a tags value. Returns the cleaned list (trimmed, empties dropped,
 * deduped — an empty array legitimately clears tags), or null after sending
 * a 400/413.
 */
function parseTags(res: Response, value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    badField(res, 'bad_tags', 'tags must be an array of strings');
    return null;
  }
  if (value.length > MAX_TAGS) {
    tooLong(res, 'too_many_tags', 'tags', value.length, MAX_TAGS);
    return null;
  }
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      badField(res, 'bad_tags', 'tags must be an array of strings');
      return null;
    }
    const tag = entry.trim();
    if (tag.length > MAX_TAG_CHARS) {
      tooLong(res, 'tag_too_long', 'tag', tag.length, MAX_TAG_CHARS);
      return null;
    }
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * Validate a key value: a string (trimmed; empty clears) or null (clears).
 * Returns `{ key }`, or null after sending a 400/413.
 */
function parseKey(res: Response, value: unknown): { key: string | null } | null {
  if (value === null) return { key: null };
  if (typeof value !== 'string') {
    badField(res, 'bad_key', 'key must be a string or null');
    return null;
  }
  const key = value.trim();
  if (key.length > MAX_KEY_CHARS) {
    tooLong(res, 'key_too_long', 'key', key.length, MAX_KEY_CHARS);
    return null;
  }
  return { key: key || null };
}

/** Validate memory content for create/update. Returns it trimmed, or null. */
function parseContent(res: Response, value: unknown): string | null {
  const content = typeof value === 'string' ? value.trim() : '';
  if (!content) {
    badField(res, 'content_required', 'content must be a non-empty string');
    return null;
  }
  if (content.length > MAX_CONTENT_CHARS) {
    tooLong(res, 'content_too_long', 'content', content.length, MAX_CONTENT_CHARS);
    return null;
  }
  return content;
}

export function createMemoryRoutes({ db }: MemoryRouteDeps): Router {
  const router = Router();

  // ---- read ---------------------------------------------------------------

  router.get(
    '/memory',
    handle(async (_req: Request, res: Response) => {
      const [profile, memories, total] = await Promise.all([
        getProfile(db),
        listMemories(db, 200),
        countMemories(db),
      ]);
      res.json({ profile, memories, total, categories: MEMORY_CATEGORIES });
    }),
  );

  /**
   * Ranked recall for a prompt, without storing anything or bumping usage.
   * Useful for answering "why did it think that?" before sending a mission.
   */
  router.post(
    '/memory/search',
    handle(async (req: Request, res: Response) => {
      const body = asBody(req);
      if (!body) return badBody(res);
      const prompt = body.prompt;
      if (typeof prompt !== 'string' || !prompt.trim()) {
        badField(res, 'prompt_required', 'prompt must be a non-empty string');
        return;
      }
      if (prompt.length > MAX_PROMPT_CHARS) {
        tooLong(res, 'prompt_too_long', 'prompt', prompt.length, MAX_PROMPT_CHARS);
        return;
      }
      let limit = 8;
      if (body.limit !== undefined) {
        const parsed =
          typeof body.limit === 'number' || typeof body.limit === 'string'
            ? Number(body.limit)
            : Number.NaN;
        if (!Number.isFinite(parsed)) {
          badField(res, 'bad_limit', 'limit must be a number');
          return;
        }
        limit = Math.min(Math.max(Math.floor(parsed), 1), 25);
      }
      const memories = await recallMemories(db, prompt, { limit, track: false });
      res.json({ memories });
    }),
  );

  // ---- profile (literal routes BEFORE /memory/:id) ------------------------

  router.get(
    '/memory/profile',
    handle(async (_req: Request, res: Response) => {
      res.json({ profile: await getProfile(db) });
    }),
  );

  router.put(
    '/memory/profile',
    handle(async (req: Request, res: Response) => {
      const body = asBody(req);
      if (!body) return badBody(res);

      const patch: ProfilePatch = {};
      // Fields the caller explicitly cleared (null or empty string). The
      // store's COALESCE update cannot clear a column, so clears are applied
      // with a direct UPDATE below — route-local, no store change needed.
      const clears: Array<'name' | 'role' | 'preferred_language' | 'environment'> = [];
      let recognised = 0;

      const stringField = (
        field: 'name' | 'role' | 'preferredLanguage' | 'environment',
        column: (typeof clears)[number],
        maxChars: number,
      ): boolean => {
        if (!(field in body)) return true;
        recognised += 1;
        const value = body[field];
        if (value === null || (typeof value === 'string' && !value.trim())) {
          clears.push(column);
          return true;
        }
        if (typeof value !== 'string') {
          badField(res, 'bad_profile_field', `${field} must be a string or null`);
          return false;
        }
        const trimmed = value.trim();
        if (trimmed.length > maxChars) {
          tooLong(res, 'profile_field_too_long', field, trimmed.length, maxChars);
          return false;
        }
        patch[field] = trimmed;
        return true;
      };

      if (!stringField('name', 'name', MAX_PROFILE_FIELD_CHARS)) return;
      if (!stringField('role', 'role', MAX_PROFILE_FIELD_CHARS)) return;
      if (!stringField('preferredLanguage', 'preferred_language', MAX_LANGUAGE_CHARS)) return;
      if (!stringField('environment', 'environment', MAX_ENVIRONMENT_CHARS)) return;

      const listField = (
        field: 'preferredFrameworks' | 'customDirectives',
        maxItems: number,
        maxChars: number,
      ): boolean => {
        if (!(field in body)) return true;
        recognised += 1;
        const value = body[field];
        if (!Array.isArray(value)) {
          badField(res, 'bad_profile_field', `${field} must be an array of strings`);
          return false;
        }
        if (value.length > maxItems) {
          tooLong(res, 'profile_field_too_long', field, value.length, maxItems);
          return false;
        }
        const entries: string[] = [];
        for (const entry of value) {
          if (typeof entry !== 'string') {
            badField(res, 'bad_profile_field', `${field} must be an array of strings`);
            return false;
          }
          const trimmed = entry.trim();
          if (trimmed.length > maxChars) {
            tooLong(res, 'profile_field_too_long', field, trimmed.length, maxChars);
            return false;
          }
          if (trimmed && !entries.includes(trimmed)) entries.push(trimmed);
        }
        // An empty array clears the list (the store replaces, not merges).
        patch[field] = entries;
        return true;
      };

      if (!listField('preferredFrameworks', MAX_FRAMEWORKS, MAX_FRAMEWORK_CHARS)) return;
      if (!listField('customDirectives', MAX_DIRECTIVES, MAX_DIRECTIVE_CHARS)) return;

      // Attributes merge key-by-key; a null value deletes that key (the
      // store's `attributes || patch` merge alone could never delete one).
      const attributeDeletes: string[] = [];
      if ('attributes' in body) {
        recognised += 1;
        const value = body.attributes;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          badField(res, 'bad_attributes', 'attributes must be a JSON object');
          return;
        }
        const entries = Object.entries(value as Record<string, unknown>);
        if (entries.length > MAX_ATTRIBUTE_KEYS) {
          tooLong(res, 'too_many_attributes', 'attributes', entries.length, MAX_ATTRIBUTE_KEYS);
          return;
        }
        const merge: Record<string, unknown> = {};
        for (const [key, entry] of entries) {
          if (!key.trim() || key.length > MAX_ATTRIBUTE_KEY_CHARS) {
            badField(
              res,
              'bad_attributes',
              `attribute keys must be 1-${MAX_ATTRIBUTE_KEY_CHARS} characters`,
            );
            return;
          }
          if (entry === null) attributeDeletes.push(key);
          else merge[key] = entry;
        }
        if (JSON.stringify(merge).length > MAX_ATTRIBUTES_JSON_CHARS) {
          tooLong(
            res,
            'attributes_too_long',
            'attributes',
            JSON.stringify(merge).length,
            MAX_ATTRIBUTES_JSON_CHARS,
          );
          return;
        }
        if (Object.keys(merge).length > 0) patch.attributes = merge;
      }

      if (recognised === 0) {
        badField(res, 'empty_patch', 'no recognised profile fields to update');
        return;
      }

      await updateProfile(db, patch);

      if (clears.length > 0 || attributeDeletes.length > 0) {
        const sets: string[] = [];
        const params: unknown[] = [];
        // Column names come only from the fixed map above, never from input.
        for (const column of clears) sets.push(`${column} = NULL`);
        for (const key of attributeDeletes) {
          params.push(key);
          sets.push(`attributes = attributes - $${params.length}`);
        }
        sets.push('updated_at = now()');
        await db.query(`UPDATE memory_profile SET ${sets.join(', ')} WHERE id = 1`, params);
      }

      res.json({ profile: await getProfile(db) });
    }),
  );

  // ---- write --------------------------------------------------------------

  router.post(
    '/memory',
    handle(async (req: Request, res: Response) => {
      const body = asBody(req);
      if (!body) return badBody(res);

      const content = parseContent(res, body.content);
      if (content === null) return;
      if (body.category !== undefined && !isMemoryCategory(body.category)) {
        badField(
          res,
          'bad_category',
          `category must be one of: ${MEMORY_CATEGORIES.join(', ')}`,
        );
        return;
      }
      if (body.source !== undefined && !isMemorySource(body.source)) {
        badField(res, 'bad_source', 'source must be one of: web, whatsapp, manual, auto_extracted');
        return;
      }
      let key: string | null = null;
      if ('key' in body) {
        const parsed = parseKey(res, body.key);
        if (!parsed) return;
        key = parsed.key;
      }
      let tags: string[] | undefined;
      if ('tags' in body) {
        const parsed = parseTags(res, body.tags);
        if (!parsed) return;
        tags = parsed;
      }

      const { item, created } = await addMemory(db, {
        category: isMemoryCategory(body.category) ? body.category : 'fact',
        content,
        key,
        // A hand-written memory is `manual` unless the caller says otherwise.
        source: isMemorySource(body.source) ? body.source : 'manual',
        tags,
      });

      res.status(created ? 201 : 200).json({ memory: item, created });
    }),
  );

  router.post(
    '/memory/clear',
    handle(async (_req: Request, res: Response) => {
      const removed = await clearMemories(db);
      console.log(`[memory] cleared ${removed} item(s) on request`);
      res.json({ ok: true, removed });
    }),
  );

  router.put(
    '/memory/:id',
    handle(async (req: Request, res: Response) => {
      if (!isValidId(req.params.id)) {
        res.status(404).json({ error: 'memory_not_found' });
        return;
      }
      const body = asBody(req);
      if (!body) return badBody(res);

      const patch: {
        category?: (typeof MEMORY_CATEGORIES)[number];
        content?: string;
        key?: string | null;
        tags?: string[];
      } = {};
      let recognised = 0;

      if ('category' in body) {
        recognised += 1;
        if (!isMemoryCategory(body.category)) {
          badField(
            res,
            'bad_category',
            `category must be one of: ${MEMORY_CATEGORIES.join(', ')}`,
          );
          return;
        }
        patch.category = body.category;
      }
      if ('content' in body) {
        recognised += 1;
        const content = parseContent(res, body.content);
        if (content === null) return;
        patch.content = content;
      }
      if ('key' in body) {
        recognised += 1;
        const parsed = parseKey(res, body.key);
        if (!parsed) return;
        patch.key = parsed.key;
      }
      if ('tags' in body) {
        recognised += 1;
        const tags = parseTags(res, body.tags);
        if (!tags) return;
        patch.tags = tags;
      }
      if (recognised === 0) {
        badField(res, 'empty_patch', 'no recognised fields to update');
        return;
      }

      const item = await updateMemory(db, req.params.id, patch);
      if (!item) {
        res.status(404).json({ error: 'memory_not_found' });
        return;
      }
      res.json({ memory: item });
    }),
  );

  router.delete(
    '/memory/:id',
    handle(async (req: Request, res: Response) => {
      if (!isValidId(req.params.id)) {
        res.status(404).json({ error: 'memory_not_found' });
        return;
      }
      const deleted = await deleteMemory(db, req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'memory_not_found' });
        return;
      }
      res.json({ ok: true });
    }),
  );

  return router;
}
