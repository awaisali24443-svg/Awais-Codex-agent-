/**
 * Express application factory.
 *
 * Exported separately from the listen call so tests can drive it without
 * binding a port. Routes are thin: parse, validate, delegate, respond.
 *
 * Middleware order is load-bearing (bug C1): security headers first, then the
 * ?k= claim, then the session guard on /api, and only then body parsing and
 * routes. The guard itself exempts the one public API route
 * (POST /api/auth/login, see PUBLIC_ROUTES in auth.ts), so session/logout are
 * authenticated like everything else — registering them before the guard made
 * /api/auth/session answer `authenticated: true` to anyone.
 */
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';

import type { AppConfig } from './config.js';
import { findDir } from './paths.js';
import type { Db } from './db.js';
import type { EventBus } from './events.js';
import type { RunExecutor } from './executor.js';
import { DISABLED_HEALTH, type PollerHealth } from './whatsapp/poller.js';
import { createRunRoutes } from './routes/runs.js';
import { createMemoryRoutes } from './routes/memory.js';
import { createArtifactRoutes } from './routes/artifacts.js';
import { createSettingsRoutes } from './routes/settings.js';
import type { SecretsStore, SettingsStore } from './settings.js';
import {
  checkAccessKey,
  claimAccessKey,
  clearedSessionCookie,
  createSession,
  requireSession,
  sessionCookie,
} from './auth.js';
import path from 'node:path';

export interface AppDeps {
  config: AppConfig;
  db: Db;
  /** In-process event fan-out for the live stream. */
  bus: EventBus;
  /** Owns the lifecycle of in-flight runs. */
  executor: RunExecutor;
  /**
   * Live settings and credentials. Read at request time, never captured: the
   * whole point of the store is that a change applies without a restart.
   */
  settings: SettingsStore;
  secrets: SecretsStore;
  /**
   * Called after a credential is stored or removed, so whatever consumes it can
   * react — for the WhatsApp token, that means starting or stopping the poller
   * rather than waiting for a restart. Failures here must not fail the save.
   */
  onCredentialChanged?: (name: string) => Promise<void> | void;
  /** Runtime status, filled in by the boot sequence. */
  status: {
    startedAt: number;
    migrationsApplied: number;
    orphanedRuns: number;
    /**
     * Read at request time, not captured at boot: whether the WhatsApp poller
     * is healthy is exactly the thing an operator checks when messages stop
     * being answered, so a value frozen at startup would be worse than useless.
     */
    poller?: () => PollerHealth;
  };
}

export function createApp(deps: AppDeps): Express {
  const { config, db, status } = deps;
  const pollerHealth = (): PollerHealth => status.poller?.() ?? DISABLED_HEALTH;
  const app = express();

  app.disable('x-powered-by');
  // Render terminates TLS in front of us in production, so one proxy hop is
  // trusted there. Anywhere else, trusting X-Forwarded-For unconditionally
  // lets a direct client spoof its IP (and defeat the auth rate limiter).
  app.set('trust proxy', config.isProduction ? 1 : false);

  // Security headers first (bug L2): every response — including 401s,
  // redirects and body-parse errors — carries them, not just routed ones.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // The UI is same-origin scripts/styles only; inline *styles* are used,
    // inline scripts are not. blob:/data: cover artifact downloads/previews.
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "connect-src 'self'",
        "worker-src 'self' blob:",
        "frame-src 'self' blob: data:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'self'",
      ].join('; '),
    );
    if (config.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Request id + one-line access log. Secrets never reach the log.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id = crypto.randomBytes(6).toString('hex');
    (req as Request & { id?: string }).id = id;
    res.setHeader('X-Request-Id', id);

    const started = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - started;
      // Skip the pinger's noise so the log stays readable.
      if (req.path === '/healthz' || req.path === '/readyz') return;
      console.log(
        `[http] ${id} ${req.method} ${req.path} -> ${res.statusCode} (${ms}ms)`,
      );
    });
    next();
  });

  // The login endpoint is answered inside claimAccessKey (auth.ts), which
  // reads req.body — so parse bodies for that one public route before the
  // claim runs. Every other route's body is parsed only after the guard, so
  // an unauthenticated request is rejected without its body being read.
  app.use('/api/auth/login', express.json({ limit: '16kb' }));
  app.use('/api/auth/login', express.urlencoded({ extended: false, limit: '16kb' }));

  // Turn ?k=<access key> into a session before anything else looks at the
  // request, so a bookmarked link works on any route. This also answers
  // login/logout/session truthfully (session 401s unauthenticated) and
  // throttles key guessing; a wrong ?k= on a page/asset load is ignored
  // rather than 401ing the whole UI.
  app.use(claimAccessKey(config));

  // Deny by default on /api. Mounted globally (not on '/api') before general
  // body parsing and before every route: an '/api' mount never sees
  // '//api/status' or '/api%2fstatus', which the router then happily serves,
  // while the guard itself normalises the path and only gates API routes
  // (login exempted via PUBLIC_ROUTES). Session/logout/status can never
  // drift in front of the guard again.
  app.use(requireSession(config));

  // Per-route size limits beat one global 50 MB: prompts are small at this
  // point in the build, and attachments get their own limit later.
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // ---- public endpoints ---------------------------------------------------

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'awais-codex',
      version: 2,
      startedAt: new Date(status.startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - status.startedAt) / 1000),
    });
  });

  // Public readiness (bug M2): bare ok/error per check — no DB error text, no
  // key source, no poller internals for anonymous callers. Detail lives
  // behind auth on /api/status. Only the database gates `ready`: a missing
  // engine key or a WhatsApp poller error is `degraded`, not unready —
  // otherwise a fresh deploy could never serve the Settings UI where the
  // key is pasted (bug H3), and restarting the pod fixes neither.
  app.get('/readyz', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const checks: Record<string, string> = {};
      let ready = true;

      try {
        await db.query('SELECT 1');
        checks.database = 'ok';
      } catch (err) {
        console.error('[readyz] database check failed:', (err as Error).message);
        checks.database = 'error';
        ready = false;
      }

      // The stored key counts: readiness should answer "can a mission run", not
      // "did the environment happen to contain a key at boot".
      const engineUsable =
        config.engineName === 'scripted' || Boolean(deps.secrets.get('gemini_api_key'));
      checks.engine = engineUsable ? 'ok' : 'error';

      const pollerState = pollerHealth().state;
      checks.poller = pollerState === 'error' ? 'degraded' : 'ok';

      res.status(ready ? 200 : 503).json({
        ok: ready,
        degraded: !engineUsable || pollerState === 'error',
        checks,
      });
    } catch (err) {
      // Express 4 does not catch async rejections; forward explicitly.
      next(err);
    }
  });

  // The sign-in screen. Same secret as the ?k= link — one key, three ways to
  // present it (form, link, header) — so there is only ever one thing to
  // rotate or get wrong. claimAccessKey answers these three endpoints first
  // (with throttling and session revocation); the handlers below sit behind
  // the guard as the authenticated fallback so the routes stay correct even
  // if the claim middleware's handling ever moves.
  app.post('/api/auth/login', (req: Request, res: Response) => {
    if (config.authMode === 'open') {
      // Nothing to sign in to; the old behaviour 401'd forever in open mode.
      res.json({ ok: true, authMode: config.authMode });
      return;
    }
    const provided = (req.body as { key?: unknown; password?: unknown } | undefined);
    const value = provided?.key ?? provided?.password;

    if (!checkAccessKey(value, config.accessKey)) {
      res.status(401).json({ error: 'invalid_key', message: 'That key is not right.' });
      return;
    }
    res.setHeader('Set-Cookie', sessionCookie(createSession(config.sessionSecret), config.isProduction));
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (_req: Request, res: Response) => {
    // Mirror the Secure attribute of the cookie being cleared, or some
    // browsers keep the original.
    let cleared = clearedSessionCookie();
    if (config.isProduction && !/;\s*Secure\b/i.test(cleared)) cleared += '; Secure';
    res.setHeader('Set-Cookie', cleared);
    res.json({ ok: true });
  });

  app.get('/api/auth/session', (req: Request, res: Response) => {
    // The guard runs first, so reaching here really does mean authenticated
    // (or open mode, which the client is told about).
    res.json({
      authenticated: true,
      authMode: config.authMode,
      requestId: (req as Request & { id?: string }).id,
    });
  });

  // ---- authenticated API --------------------------------------------------

  app.get('/api/status', (_req: Request, res: Response) => {
    res.json({
      service: 'awais-codex',
      version: 2,
      startedAt: new Date(status.startedAt).toISOString(),
      migrationsApplied: status.migrationsApplied,
      orphanedRunsRecovered: status.orphanedRuns,
      poller: pollerHealth(),
      engine: config.engineName,
      // Behind auth, unlike /readyz: where the engine key came from is
      // operator detail, not public readiness.
      engineKeySource:
        config.engineName === 'scripted' ? 'not-needed' : deps.secrets.source('gemini_api_key'),
      agent: config.antigravityAgent,
      authMode: config.authMode,
      activeRuns: deps.executor.activeCount,
      openStreams: deps.bus.channelCount,
      dailyRunBudget: config.dailyRunBudget,
      eventRetentionDays: config.eventRetentionDays,
      nodeEnv: config.nodeEnv,
    });
  });

  app.use('/api', createRunRoutes({ db, bus: deps.bus, executor: deps.executor, config }));
  app.use('/api', createMemoryRoutes({ db }));
  app.use('/api', createArtifactRoutes({ db, config }));
  app.use(
    '/api',
    createSettingsRoutes({
      settings: deps.settings,
      secrets: deps.secrets,
      pollerHealth,
      onCredentialChanged: deps.onCredentialChanged,
    }),
  );

  // ---- the app itself -----------------------------------------------------

  const webRoot = locateWebRoot();
  if (webRoot) {
    app.use(
      express.static(webRoot, {
        index: false,
        // Assets are unhashed (app.js, styles.css), so a max-age here serves a
        // stale/mixed UI after every deploy. Only content-hashed filenames
        // may be cached immutably; everything else revalidates.
        maxAge: 0,
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          // The service worker must never be cached, or an update can be
          // pinned for a year by a CDN or by the browser itself. The scope
          // header lets /sw.js control the whole origin.
          if (base === 'sw.js') {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Service-Worker-Allowed', '/');
            return;
          }
          if (base === 'manifest.json') {
            res.setHeader('Content-Type', 'application/manifest+json');
            res.setHeader('Cache-Control', 'no-cache');
            return;
          }
          if (/[.-][a-f0-9]{8,}\.[^.]+$/i.test(base)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return;
          }
          res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    // Extensionless GETs are the single-page app. A missing .js/.css must
    // 404, not return index.html with a 200 (MIME-type blank page), and /api
    // is excluded so a typo in an endpoint still returns JSON.
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api') || req.path === '/healthz' || req.path === '/readyz') {
        return next();
      }
      const lastSegment = req.path.split('/').pop() ?? '';
      if (lastSegment.includes('.')) return next();
      res.sendFile(path.join(webRoot, 'index.html'), (err) => {
        if (err && !res.headersSent) next(err);
      });
    });
  }

  // ---- fallthrough --------------------------------------------------------

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((_req: Request, res: Response) => {
    // No reflected method/path: it buys nothing and echoes attacker input.
    res.status(404).type('text/plain').send('Not found');
  });

  // Error handler: honour the error's own status (body-parser 400/413 are
  // client errors, not 500s), never leak stack traces or internal messages
  // for 5xx, and always end the response — returning with headers sent left
  // the socket hanging (bug M1).
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    const id = (req as Request & { id?: string }).id ?? 'unknown';
    const rawStatus =
      (err as Error & { status?: unknown; statusCode?: unknown }).status ??
      (err as Error & { statusCode?: unknown }).statusCode;
    const statusCode =
      typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
        ? rawStatus
        : 500;

    if (statusCode >= 500) {
      console.error(`[error] ${id} ${req.method} ${req.path}:`, err.message);
    } else {
      console.warn(`[error] ${id} ${req.method} ${req.path}: ${statusCode} ${err.message}`);
    }

    if (res.headersSent) {
      res.end();
      return;
    }
    const error =
      statusCode === 400
        ? 'bad_request'
        : statusCode === 413
          ? 'payload_too_large'
          : statusCode < 500
            ? 'request_error'
            : 'internal_error';
    res.status(statusCode).json({ error, requestId: id });
  });

  return app;
}

/**
 * Find the UI directory.
 *
 * Two layouts to satisfy: `tsx server/main.ts` runs from the repo root with
 * `web/` next to it, while the bundled `dist/server.cjs` runs from `dist/`.
 * Both are checked rather than assuming one, because guessing wrong produces a
 * blank page and no obvious error.
 */
function locateWebRoot(): string | null {
  return findDir(['web'], 'index.html');
}
