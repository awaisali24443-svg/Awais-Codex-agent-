import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import {
  loadMemoryStore,
  addMemoryItem,
  updateMemoryItem,
  deleteMemoryItem,
  updateUserProfile,
  clearAllMemories,
  retrieveRelevantMemories,
  MemoryCategory
} from '../memory-engine.js';

const router = Router();
const VALID_CATEGORIES: MemoryCategory[] = ['preference', 'fact', 'project', 'instruction', 'learning'];
const MAX_CONTENT = 4000;

function timingSafeEqualStr(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Verify the server/ session cookie (ac_session = base64url(payload).hmac). */
function hasValidSessionCookie(req: Request): boolean {
  const secret = (process.env.SESSION_SECRET ?? '').trim();
  if (!secret) return false;
  const header = req.headers.cookie;
  if (!header) return false;
  let token: string | undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === 'ac_session') {
      try { token = decodeURIComponent(part.slice(eq + 1).trim()); } catch { return false; }
    }
  }
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqualStr(token.slice(dot + 1), expected)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { exp?: unknown };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

/**
 * Memory is persistent prompt context: unauthenticated read/write/clear is
 * stored prompt injection (C-4). Fail closed: ACCESS_KEY (or legacy
 * OPERATOR_PASSWORD) from the environment, x-access-key / Bearer header, or a
 * valid session cookie. No hardcoded secret. Only an explicit AUTH_MODE=open,
 * or a non-production run with no key configured at all (mirroring
 * server/config.ts), leaves it open.
 */
function requireMemoryAuth(req: Request, res: Response, next: NextFunction) {
  const authMode = (process.env.AUTH_MODE ?? '').trim().toLowerCase();
  if (authMode === 'open') return next();
  const accessKey = (process.env.ACCESS_KEY ?? process.env.OPERATOR_PASSWORD ?? '').trim();
  if (!accessKey) {
    if (process.env.NODE_ENV === 'production' || authMode === 'key') {
      return res.status(503).json({ success: false, error: 'Memory access is not configured (set ACCESS_KEY)' });
    }
    return next(); // local dev, no key configured anywhere
  }
  const headerKey = req.headers['x-access-key'];
  const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : undefined;
  if (timingSafeEqualStr(headerKey, accessKey) || timingSafeEqualStr(bearer, accessKey) || hasValidSessionCookie(req)) {
    return next();
  }
  return res.status(401).json({ success: false, error: 'Unauthorized' });
}

router.use(requireMemoryAuth);

function cleanTags(tags: unknown): string[] | undefined {
  if (tags === undefined) return undefined;
  if (!Array.isArray(tags)) return undefined;
  return tags
    .filter((t): t is string => typeof t === 'string')
    .map(t => t.trim().slice(0, 64))
    .filter(Boolean)
    .slice(0, 20);
}

function fail(res: Response, status: number, error: string) {
  return res.status(status).json({ success: false, error });
}

// GET all memories & profile
router.get('/', (_req: Request, res: Response) => {
  const store = loadMemoryStore();
  res.json({ success: true, count: store.memories.length, profile: store.profile, memories: store.memories });
});

// POST add memory manually
router.post('/', async (req: Request, res: Response) => {
  try {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const { category, content, key, tags } = body;
    if (typeof content !== 'string' || !content.trim()) return fail(res, 400, 'Memory content is required');
    if (content.length > MAX_CONTENT) return fail(res, 400, `Memory content exceeds ${MAX_CONTENT} characters`);
    if (key !== undefined && typeof key !== 'string') return fail(res, 400, 'key must be a string');
    const memory = await addMemoryItem({
      category: VALID_CATEGORIES.includes(category) ? category : 'fact',
      content: content.trim(),
      key: typeof key === 'string' ? key.trim().slice(0, 128) : undefined,
      source: 'manual',
      tags: cleanTags(tags) ?? [],
    });
    res.json({ success: true, memory });
  } catch {
    fail(res, 500, 'Failed to add memory');
  }
});

// POST search relevant memories (before /:id routes for clarity)
router.post('/search', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const query = typeof body.query === 'string' ? body.query : typeof body.prompt === 'string' ? body.prompt : '';
  if (query.length > MAX_CONTENT) return fail(res, 400, 'Query too long');
  const rawLimit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? Math.floor(body.limit) : 8;
  const limit = Math.min(50, Math.max(1, rawLimit));
  const results = retrieveRelevantMemories(query, limit);
  res.json({ success: true, count: results.length, results });
});

// POST clear all memories
router.post('/clear', async (_req: Request, res: Response) => {
  try {
    await clearAllMemories();
    res.json({ success: true, message: 'All memories cleared', store: loadMemoryStore() });
  } catch {
    fail(res, 500, 'Failed to clear memories');
  }
});

// PUT update user profile (allowlisted fields only)
router.put('/profile/update', async (req: Request, res: Response) => {
  try {
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : null;
    if (!body) return fail(res, 400, 'Profile object is required');
    const updates: Record<string, unknown> = {};
    for (const field of ['name', 'role', 'preferredLanguage', 'environment'] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'string') return fail(res, 400, `${field} must be a string`);
        updates[field] = body[field].slice(0, 500);
      }
    }
    for (const field of ['preferredFrameworks', 'customDirectives'] as const) {
      if (body[field] !== undefined) {
        if (!Array.isArray(body[field])) return fail(res, 400, `${field} must be an array`);
        updates[field] = body[field].filter((v: unknown): v is string => typeof v === 'string').map((v: string) => v.slice(0, 500)).slice(0, 50);
      }
    }
    if (body.attributes !== undefined) {
      if (!body.attributes || typeof body.attributes !== 'object' || Array.isArray(body.attributes)) {
        return fail(res, 400, 'attributes must be an object');
      }
      updates.attributes = body.attributes;
    }
    const profile = await updateUserProfile(updates as Parameters<typeof updateUserProfile>[0]);
    res.json({ success: true, profile });
  } catch {
    fail(res, 500, 'Failed to update user profile');
  }
});

// PUT update memory by ID
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const updates: Record<string, unknown> = {};
    if (body.content !== undefined) {
      if (typeof body.content !== 'string' || !body.content.trim()) return fail(res, 400, 'content must be a non-empty string');
      if (body.content.length > MAX_CONTENT) return fail(res, 400, `Memory content exceeds ${MAX_CONTENT} characters`);
      updates.content = body.content.trim();
    }
    if (body.category !== undefined) {
      if (!VALID_CATEGORIES.includes(body.category)) return fail(res, 400, 'Invalid category');
      updates.category = body.category;
    }
    if (body.key !== undefined) {
      if (typeof body.key !== 'string') return fail(res, 400, 'key must be a string');
      updates.key = body.key.trim().slice(0, 128);
    }
    if (body.tags !== undefined) {
      const tags = cleanTags(body.tags);
      if (!tags) return fail(res, 400, 'tags must be an array of strings');
      updates.tags = tags;
    }
    const updated = await updateMemoryItem(req.params.id, updates as Parameters<typeof updateMemoryItem>[1]);
    if (!updated) return fail(res, 404, 'Memory item not found');
    res.json({ success: true, memory: updated });
  } catch {
    fail(res, 500, 'Failed to update memory');
  }
});

// DELETE memory by ID (404 on no-op, C-38)
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const deleted = await deleteMemoryItem(req.params.id);
    if (!deleted) return fail(res, 404, 'Memory item not found');
    res.json({ success: true, deleted: true });
  } catch {
    fail(res, 500, 'Failed to delete memory');
  }
});

export default router;
