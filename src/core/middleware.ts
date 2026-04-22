import type { Request, Response, NextFunction } from 'express';
import type { PersonSession } from './types.js';
import type { PendingOAuth } from './auth.js';

// ---------------------------------------------------------------------------
// Session type augmentation
// ---------------------------------------------------------------------------

declare module 'express-session' {
  interface SessionData {
    user?:         PersonSession;
    pendingOAuth?: PendingOAuth;
  }
}

// ---------------------------------------------------------------------------
// requireAuth — for page routes: redirect unauthenticated to /
// ---------------------------------------------------------------------------

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.user) {
    next();
    return;
  }
  res.redirect('/');
}

// ---------------------------------------------------------------------------
// requireAuthApi — for API routes: return 401 JSON
// ---------------------------------------------------------------------------

export function requireAuthApi(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.user) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized' });
}
