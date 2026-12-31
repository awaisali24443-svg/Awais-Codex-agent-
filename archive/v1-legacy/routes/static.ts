import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';

const router = Router();
const PUBLIC_DIR = path.join(process.cwd(), 'public');

/**
 * Serve one fixed file from public/. The filename is never caller-controlled,
 * and the realpath must stay inside public/ so a symlinked file cannot escape
 * the directory. Errors are handled instead of racing existsSync/sendFile.
 */
function servePublicFile(filename: string, contentType: string, cacheControl: string, extra?: Record<string, string>) {
  return (_req: Request, res: Response) => {
    let real: string;
    try {
      const root = fs.realpathSync(PUBLIC_DIR);
      real = fs.realpathSync(path.join(root, filename));
      if (real !== root && !real.startsWith(root + path.sep)) {
        return res.status(404).type('text/plain').send('Not found');
      }
      if (!fs.statSync(real).isFile()) {
        return res.status(404).type('text/plain').send('Not found');
      }
    } catch {
      return res.status(404).type('text/plain').send('Not found');
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    for (const [k, v] of Object.entries(extra ?? {})) res.setHeader(k, v);
    res.sendFile(real, (err) => {
      if (err && !res.headersSent) res.status(404).type('text/plain').send('Not found');
    });
  };
}

router.get('/sw.js', servePublicFile(
  'sw.js',
  'application/javascript; charset=UTF-8',
  'no-cache, no-store, must-revalidate',
  { 'Service-Worker-Allowed': '/' },
));

// Revalidate the manifest instead of pinning a stale copy for an hour (C-43).
router.get('/manifest.json', servePublicFile(
  'manifest.json',
  'application/manifest+json; charset=UTF-8',
  'no-cache, must-revalidate',
));

export default router;
