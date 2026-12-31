import { Router, Request, Response } from 'express';

const router = Router();

// Liveness only. Do not disclose key presence, engine, or subsystem state to
// unauthenticated callers (C-30). /healthz matches render.yaml (C-17).
function health(_req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
}

router.get('/health', health);
router.get('/healthz', health);

export default router;
