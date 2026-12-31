import { Router, Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';

const router = Router();

/* ------------------------------------------------------------------ auth --
 * Fail-closed, consistent with server/auth.ts (single operator):
 *  - AUTH_MODE=open is the ONLY way to run without a credential (explicit,
 *    local/dev choice, same semantics as server/config.ts);
 *  - otherwise a request needs the ac_session cookie (HMAC of SESSION_SECRET),
 *    an x-access-key header matching ACCESS_KEY/OPERATOR_PASSWORD, a Bearer
 *    token equal to SESSION_SECRET, or the accessKeyClaimed flag set by
 *    claimAccessKey() when this router is mounted behind it;
 *  - if no ACCESS_KEY and no SESSION_SECRET are configured the router refuses
 *    every request (503) instead of falling back to the server GitHub token.
 * The server-side GitHub token is therefore never usable unauthenticated.
 */
function timingSafeEq(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sessionSecret(): string {
  const s = (process.env.SESSION_SECRET || '').trim();
  return s.length >= 16 ? s : ''; // never verify against a weak/placeholder secret
}
function accessKey(): string {
  return (process.env.ACCESS_KEY || process.env.OPERATOR_PASSWORD || '').trim();
}

function hasValidSessionCookie(req: Request): boolean {
  const secret = sessionSecret();
  if (!secret) return false;
  const header = req.headers.cookie || '';
  let token: string | undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === 'ac_session') {
      try { token = decodeURIComponent(part.slice(eq + 1).trim()); } catch { return false; }
    }
  }
  if (!token) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEq(token.slice(dot + 1), expected)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch { return false; }
}

function isAuthorized(req: Request): boolean {
  if ((process.env.AUTH_MODE || '').trim().toLowerCase() === 'open') return true;
  if ((req as any).accessKeyClaimed) return true;
  if (timingSafeEq(req.headers['x-access-key'], accessKey())) return true;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && timingSafeEq(auth.slice(7).trim(), sessionSecret())) return true;
  return hasValidSessionCookie(req);
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (isAuthorized(req)) return next();
  if (!accessKey() && !sessionSecret()) {
    res.status(503).json({ error: 'auth_not_configured', message: 'Set ACCESS_KEY (and SESSION_SECRET) or explicitly AUTH_MODE=open for local use.' });
    return;
  }
  res.status(401).json({ error: 'unauthorized' });
}
router.use(requireAuth);

/* ------------------------------------------------------------- rate limit */
const hits = new Map<string, number[]>();
function rateLimit(max: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = `${req.ip || req.socket?.remoteAddress || 'unknown'}:${req.path}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      res.status(429).json({ error: 'rate_limited' });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10000) hits.clear();
    next();
  };
}

/* -------------------------------------------------------- secret denylist */
/** Paths that must never be pushed to GitHub, whatever their source. */
export function isSecretPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = norm.split('/').filter(Boolean);
  const base = (segments[segments.length - 1] || '').toLowerCase();
  if (segments.some((s) => ['.git', '.ssh', '.aws', '.gnupg'].includes(s.toLowerCase()))) return true;
  // Workflow files = CI code execution on push; never export them.
  if (norm.toLowerCase().startsWith('.github/workflows/')) return true;
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;
  if (['.npmrc', '.git-credentials', '.netrc', 'credentials', 'credentials.json'].includes(base)) return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.|$)/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|keystore|jks)$/.test(base)) return true;
  if (/(^|[-_.])(secret|secrets|credential|credentials|token|password|passwd)([-_.]|$)/.test(base)) return true;
  if (/^whatsapp-.*\.json$/.test(base) || base === 'agent-memory.json' || base === 'whatsapp-conversations.json') return true;
  return false;
}

/** A repo-relative path safe to PUT to the contents API, or null. */
function safeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 512 || raw.includes('\0') || raw.includes('\\')) return null;
  const norm = raw.replace(/^\.\//, '');
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) return null;
  const segments = norm.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (isSecretPath(norm)) return null;
  return norm;
}

const MAX_FILES = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;

function getFilesRecursively(dir: string, baseDir: string = dir, budget = { count: 0, bytes: 0 }): { relativePath: string; absolutePath: string }[] {
  const results: { relativePath: string; absolutePath: string }[] = [];
  let list: string[];
  try { list = fs.readdirSync(dir); } catch { return results; }
  for (const file of list) {
    if (budget.count >= MAX_FILES || budget.bytes >= MAX_TOTAL_BYTES) break;
    if (['.git', 'node_modules', 'dist', '.tmp', 'data'].includes(file) || /\.(tar|zip|apk)$/i.test(file)) continue;
    const absolutePath = path.join(dir, file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(absolutePath); } catch { continue; }
    if (stat.isSymbolicLink()) continue; // never follow links out of the tree
    const relativePath = path.relative(baseDir, absolutePath).replace(/\\/g, '/');
    if (stat.isDirectory()) {
      if (!isSecretPath(relativePath + '/x')) results.push(...getFilesRecursively(absolutePath, baseDir, budget));
    } else if (stat.isFile() && stat.size < MAX_FILE_BYTES && safeRepoPath(relativePath)) {
      budget.count++;
      budget.bytes += stat.size;
      results.push({ relativePath, absolutePath });
    }
  }
  return results;
}

/* ------------------------------------------------------------ safe untar --
 * Minimal ustar reader (no new dependency). Validates every member BEFORE
 * writing anything and rejects: absolute paths, `..`/drive segments,
 * symlinks/hardlinks/devices/fifos and any other non-regular type, entries
 * over the count/size caps. Because links are never created, a later member
 * cannot escape through an earlier one.
 */
export function extractTarSafely(buffer: Buffer, destDir: string): number {
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('archive too large');
  interface Entry { name: string; type: string; size: number; offset: number }
  const entries: Entry[] = [];
  let offset = 0;
  let total = 0;
  let pendingLongName: string | null = null;
  const readStr = (start: number, len: number) =>
    buffer.subarray(start, start + len).toString('utf-8').split('\0')[0];
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const sizeField = readStr(offset + 124, 12).trim();
    const size = sizeField ? parseInt(sizeField, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > buffer.length) throw new Error('corrupt archive');
    const type = String.fromCharCode(header[156] || 48);
    let name = readStr(offset, 100);
    const prefix = readStr(offset + 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    if (pendingLongName) { name = pendingLongName; pendingLongName = null; }
    const dataOffset = offset + 512;
    if (type === 'L') { // GNU long name for the next member
      pendingLongName = buffer.subarray(dataOffset, dataOffset + size).toString('utf-8').split('\0')[0];
    } else if (type === 'x' || type === 'g') { // pax header: honour path=, ignore the rest
      const pax = buffer.subarray(dataOffset, dataOffset + size).toString('utf-8');
      const m = pax.match(/ path=([^\n]+)/);
      if (m && type === 'x') pendingLongName = m[1];
    } else {
      if (entries.length >= 2000) throw new Error('too many archive entries');
      if (type !== '0' && type !== '\0' && type !== '5') throw new Error(`unsupported archive member type: ${type}`);
      const clean = name.replace(/^\.\//, '').replace(/\/$/, '');
      if (clean) {
        if (clean.startsWith('/') || clean.includes('\\') || /^[a-zA-Z]:/.test(clean) ||
            clean.split('/').some((s) => !s || s === '.' || s === '..')) {
          throw new Error('unsafe path in archive');
        }
        if (type !== '5') {
          if (size > MAX_ARCHIVE_BYTES) throw new Error('archive member too large');
          total += size;
          if (total > MAX_ARCHIVE_BYTES * 2) throw new Error('archive expands too large');
        }
        entries.push({ name: clean, type, size, offset: dataOffset });
      }
    }
    offset = dataOffset + Math.ceil(size / 512) * 512;
  }
  const destReal = fs.realpathSync(destDir);
  let written = 0;
  for (const e of entries) {
    const target = path.resolve(destReal, e.name);
    if (target !== destReal && !target.startsWith(destReal + path.sep)) throw new Error('archive path escapes destination');
    if (e.type === '5') { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Refuse to write through a pre-existing symlink component.
    const parentReal = fs.realpathSync(path.dirname(target));
    if (parentReal !== destReal && !parentReal.startsWith(destReal + path.sep)) throw new Error('archive path escapes destination');
    fs.writeFileSync(target, buffer.subarray(e.offset, e.offset + e.size), { mode: 0o600 });
    written++;
  }
  return written;
}

async function readBodyCapped(res: Response | globalThis.Response, max: number): Promise<Buffer> {
  const len = Number((res as any).headers?.get?.('content-length') || 0);
  if (len > max) throw new Error('download too large');
  const reader = (res as any).body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await (res as any).arrayBuffer());
    if (buf.length > max) throw new Error('download too large');
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new Error('download too large'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// Resolve GitHub token from request or backend environment variables.
// NOTE: Authorization is deliberately NOT a GitHub-token source any more —
// in this codebase Bearer carries the session secret (server/auth.ts), and
// forwarding it to api.github.com would leak it. Use x-github-token / body.
export function resolveGitHubToken(req?: Request, explicitToken?: string): string {
  if (explicitToken && typeof explicitToken === 'string' && explicitToken.trim()) {
    return explicitToken.trim();
  }
  const bodyToken = req?.body && (req.body.token || req.body.githubToken);
  if (typeof bodyToken === 'string' && bodyToken.trim()) return bodyToken.trim();
  const headerToken = req?.headers?.['x-github-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  return (
    process.env.GITHUB_TOKEN ||
    process.env.GITHUB_PAT ||
    process.env.GH_TOKEN ||
    process.env.GITHUB_PERSONAL_ACCESS_TOKEN ||
    process.env.GITHUB_API_KEY ||
    ''
  ).trim();
}

function serverTokenConfigured(): boolean {
  return Boolean((process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || process.env.GH_TOKEN ||
    process.env.GITHUB_PERSONAL_ACCESS_TOKEN || process.env.GITHUB_API_KEY || '').trim());
}

export function getGitHubHeaders(token: string): Record<string, string> {
  return {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Awais-Codex-App'
  };
}

const GH_TIMEOUT = 15000;

// Helper to determine repository owner; null when the token does not verify
// (callers must fail rather than pushing to a placeholder owner).
async function resolveGitHubOwner(token: string): Promise<string | null> {
  try {
    const userRes = await fetch('https://api.github.com/user', {
      headers: getGitHubHeaders(token), signal: AbortSignal.timeout(GH_TIMEOUT)
    });
    if (userRes.ok) {
      const userData: any = await userRes.json();
      if (typeof userData.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(userData.login)) return userData.login;
    }
  } catch { /* fall through */ }
  try {
    const reposRes = await fetch('https://api.github.com/user/repos?per_page=1&sort=updated', {
      headers: getGitHubHeaders(token), signal: AbortSignal.timeout(GH_TIMEOUT)
    });
    if (reposRes.ok) {
      const repos: any = await reposRes.json();
      const login = Array.isArray(repos) && repos[0]?.owner?.login;
      if (typeof login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(login)) return login;
    }
  } catch { /* fall through */ }
  const envUser = (process.env.GITHUB_USERNAME || '').trim();
  return /^[A-Za-z0-9-]{1,39}$/.test(envUser) ? envUser : null;
}

// GitHub integration status check (authenticated; token actually verified)
router.get('/api/github/status', rateLimit(60, 60_000), async (req: Request, res: Response) => {
  const token = resolveGitHubToken(req);
  if (!token) {
    return res.json({ connected: false, hasToken: false, isServerToken: false, username: null });
  }
  const owner = await resolveGitHubOwner(token);
  res.json({
    connected: Boolean(owner),
    hasToken: true,
    isServerToken: serverTokenConfigured(),
    username: owner
  });
});

router.post('/api/github/repos', rateLimit(60, 60_000), async (req: Request, res: Response) => {
  const token = resolveGitHubToken(req, typeof req.body?.token === 'string' ? req.body.token : undefined);
  if (!token) {
    res.status(401).json({ error: 'GitHub Personal Access Token required. Add GITHUB_TOKEN in backend or Settings.' });
    return;
  }
  try {
    const fetchRes = await fetch('https://api.github.com/user/repos?sort=updated&per_page=30', {
      headers: getGitHubHeaders(token), signal: AbortSignal.timeout(GH_TIMEOUT)
    });
    if (!fetchRes.ok) {
      res.status(fetchRes.status).json({ error: `GitHub API error (${fetchRes.status})` });
      return;
    }
    const repos = await fetchRes.json();
    res.json({ repos });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to list GitHub repositories' });
  }
});

router.post('/api/github/export-repo', rateLimit(10, 60_000), async (req: Request, res: Response) => {
  const { token, repoName, description, isPrivate, environmentId, apiKey, files, projectTitle, projectContent, allowOverwriteExisting } = req.body || {};
  const activeToken = resolveGitHubToken(req, typeof token === 'string' ? token : undefined);

  if (!activeToken) {
    res.status(401).json({ error: 'GitHub Personal Access Token required. Please configure GITHUB_TOKEN in environment variables.' });
    return;
  }
  if (typeof repoName !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(repoName) || repoName === '.' || repoName === '..') {
    res.status(400).json({ error: 'Valid repository name required' });
    return;
  }
  // Private by default: only an explicit isPrivate:false makes a public repo.
  const wantPrivate = isPrivate === undefined ? true : Boolean(isPrivate);
  let tempDirToClean: string | null = null;

  try {
    const owner = await resolveGitHubOwner(activeToken);
    if (!owner) {
      res.status(502).json({ error: 'GitHub token did not verify; refusing to export.' });
      return;
    }
    const ownerEnc = encodeURIComponent(owner);
    const repoEnc = encodeURIComponent(repoName);

    // Create or find repository
    let repoData: any = null;
    let created = false;
    const createRes = await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      headers: { ...getGitHubHeaders(activeToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: repoName,
        description: typeof description === 'string' ? description.slice(0, 350) : `Exported from Awais Codex - ${projectTitle || 'Project'}`,
        private: wantPrivate
      }),
      signal: AbortSignal.timeout(GH_TIMEOUT)
    });

    if (createRes.ok) {
      repoData = await createRes.json();
      created = true;
    } else {
      const getRepoRes = await fetch(`https://api.github.com/repos/${ownerEnc}/${repoEnc}`, {
        headers: getGitHubHeaders(activeToken), signal: AbortSignal.timeout(GH_TIMEOUT)
      });
      if (getRepoRes.ok) {
        repoData = await getRepoRes.json();
      } else {
        res.status(createRes.status).json({ error: `Failed to create or access repository (GitHub ${createRes.status})` });
        return;
      }
    }

    // Public-repo / visibility overwrite guard: never silently reuse an
    // existing repo whose visibility differs from what was asked for (a
    // private export must not land in a public repo), and never overwrite
    // files in an existing PUBLIC repo without explicit confirmation.
    // Re-exporting into your own existing private repo stays allowed.
    if (!created && repoData) {
      if (wantPrivate && repoData.private === false) {
        res.status(409).json({ error: 'A public repository with this name already exists; refusing to push a private export into it. Choose another name.' });
        return;
      }
      if (repoData.private === false && allowOverwriteExisting !== true) {
        res.status(409).json({ error: 'A public repository with this name already exists; pass allowOverwriteExisting:true to overwrite its files, or choose another name.' });
        return;
      }
    }

    // Collect files from environment snapshot or explicit project artifacts
    const filesToPush: { relativePath: string; contentBuffer: Buffer }[] = [];
    const seenPaths = new Set<string>();
    let totalBytes = 0;
    const addFile = (relativePath: string, contentBuffer: Buffer): boolean => {
      const safe = safeRepoPath(relativePath);
      if (!safe || seenPaths.has(safe) || filesToPush.length >= MAX_FILES) return false;
      if (contentBuffer.length >= MAX_FILE_BYTES || totalBytes + contentBuffer.length > MAX_TOTAL_BYTES) return false;
      seenPaths.add(safe);
      totalBytes += contentBuffer.length;
      filesToPush.push({ relativePath: safe, contentBuffer });
      return true;
    };

    const snapshotKey = (typeof apiKey === 'string' && apiKey.trim()) || (process.env.GEMINI_API_KEY || '').trim();
    if (environmentId !== undefined && environmentId !== null && environmentId !== '') {
      if (typeof environmentId !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(environmentId) || !snapshotKey) {
        res.status(400).json({ error: 'Valid environmentId and API key required for snapshot export.' });
        return;
      }
      // A requested snapshot that fails is an error, not a silent README.
      const downloadUrl = `https://generativelanguage.googleapis.com/v1beta/files/environment-${encodeURIComponent(environmentId)}:download?alt=media`;
      const fileRes = await fetch(downloadUrl, {
        headers: { 'x-goog-api-key': snapshotKey }, signal: AbortSignal.timeout(60_000)
      });
      if (!fileRes.ok) {
        res.status(502).json({ error: `Environment snapshot download failed (HTTP ${fileRes.status}); nothing pushed.` });
        return;
      }
      const buffer = await readBodyCapped(fileRes, MAX_ARCHIVE_BYTES);
      tempDirToClean = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-export-'));
      const extractDir = path.join(tempDirToClean, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });
      extractTarSafely(buffer, extractDir);
      for (const f of getFilesRecursively(extractDir)) {
        addFile(f.relativePath, fs.readFileSync(f.absolutePath));
      }
      if (filesToPush.length === 0) {
        res.status(502).json({ error: 'Environment snapshot contained no exportable files; nothing pushed.' });
        return;
      }
    }

    if (Array.isArray(files)) {
      for (const f of files.slice(0, MAX_FILES)) {
        if (f && typeof f.path === 'string' && typeof f.content === 'string') {
          addFile(f.path, Buffer.from(f.content, 'utf-8'));
        }
      }
    }

    // Fallback clean README only when no snapshot/files were requested.
    if (filesToPush.length === 0) {
      const readmeContent = `# ${projectTitle || repoName}\n\nGenerated with **Awais Codex** — Autonomous AI Agent.\n\n### Task Overview\n${projectContent || description || 'Autonomous execution project artifact.'}\n\n---\n*Created at: ${new Date().toISOString()}*\n`;
      addFile('README.md', Buffer.from(readmeContent, 'utf-8'));
    }

    // Push files
    let pushedCount = 0;
    const failedPaths: string[] = [];
    for (const fileItem of filesToPush) {
      try {
        const githubPath = fileItem.relativePath.split('/').map(encodeURIComponent).join('/');
        let existingSha: string | undefined = undefined;
        const checkRes = await fetch(`https://api.github.com/repos/${ownerEnc}/${repoEnc}/contents/${githubPath}`, {
          headers: getGitHubHeaders(activeToken), signal: AbortSignal.timeout(GH_TIMEOUT)
        });
        if (checkRes.ok) {
          const checkData: any = await checkRes.json();
          if (typeof checkData.sha === 'string') existingSha = checkData.sha;
        }
        const putRes = await fetch(`https://api.github.com/repos/${ownerEnc}/${repoEnc}/contents/${githubPath}`, {
          method: 'PUT',
          headers: { ...getGitHubHeaders(activeToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: `Update ${fileItem.relativePath} via Awais Codex`,
            content: fileItem.contentBuffer.toString('base64'),
            sha: existingSha
          }),
          signal: AbortSignal.timeout(GH_TIMEOUT)
        });
        if (putRes.ok) pushedCount++; else failedPaths.push(fileItem.relativePath);
      } catch {
        failedPaths.push(fileItem.relativePath);
      }
    }

    const repoUrl = repoData?.html_url || `https://github.com/${owner}/${repoName}`;
    if (pushedCount === 0) {
      res.status(502).json({ success: false, repoUrl, pushedFilesCount: 0, failedPaths, error: 'No files were pushed to GitHub.' });
      return;
    }
    if (failedPaths.length > 0) {
      res.status(502).json({ success: false, repoUrl, pushedFilesCount: pushedCount, failedPaths, error: 'Only some files were pushed to GitHub.' });
      return;
    }
    res.json({
      success: true,
      repoUrl,
      pushedFilesCount: pushedCount,
      private: repoData?.private ?? wantPrivate,
      ...(repoData?.private === false ? { warning: 'Repository is public.' } : {})
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to export to GitHub' });
  } finally {
    if (tempDirToClean) {
      try { fs.rmSync(tempDirToClean, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

export default router;
