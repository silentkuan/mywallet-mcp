// Data API for the web app (replaces the browser talking to Firestore directly).
// Auth: Firebase login ID token (Authorization: Bearer <token>). A user may only touch users/{their uid}/...
// and only allow-listed uids are served. Data is stored exactly as the web sends it (already encrypted client-side).
import express, { Request, Response, NextFunction, Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { config } from './config.js';
import { db } from './firebase.js';
import { dbEvents, isCollectionPath, isDocPath, type DocData } from './pgStore.js';
import { cleanRefs, getPriceHistory } from './priceHistory.js';

const MAX_WRITES = 500;
// Firestore ids may hold almost any character except '/'
const SEGMENT = /^[^/\u0000-\u001f]{1,500}$/;

const allowedUids = new Set(
  [config.TARGET_USER_ID, ...config.DB_ALLOWED_UIDS.split(',')].map(s => s.trim()).filter(Boolean),
);
const corsOrigins = new Set(config.DB_CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean));

interface AuthedRequest extends Request { uid?: string }

class BadRequest extends Error {}

// Path must be well formed and inside users/{uid}/ of the caller
function checkPath(path: unknown, uid: string, kind: 'doc' | 'collection'): string {
  if (typeof path !== 'string') throw new BadRequest('path must be a string');
  const segs = path.split('/');
  if (segs.some(s => !SEGMENT.test(s) || s === '.' || s === '..')) throw new BadRequest('invalid path');
  if (segs[0] !== 'users' || segs[1] !== uid || segs.length < 3) throw new BadRequest('path outside your data');
  if (kind === 'doc' ? !isDocPath(path) : !isCollectionPath(path)) throw new BadRequest(`not a ${kind} path`);
  return path;
}

function cors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.get('Origin');
  if (origin && corsOrigins.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
  next();
}

async function requireFirebaseUser(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.get('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) { res.status(401).json({ error: 'unauthenticated' }); return; }
  try {
    const decoded = await getAuth().verifyIdToken(header.slice(7));
    if (!allowedUids.has(decoded.uid)) { res.status(403).json({ error: 'permission-denied' }); return; }
    req.uid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: 'unauthenticated' });
  }
}

const handle = (fn: (req: AuthedRequest, res: Response) => Promise<void>) =>
  (req: AuthedRequest, res: Response) => {
    fn(req, res).catch(err => {
      if (err instanceof BadRequest) { res.status(400).json({ error: 'invalid-argument', message: err.message }); return; }
      // Transition mode and the old Firestore data cannot be read (e.g. its daily quota is used up): nothing is saved
      if (err instanceof Error && err.message.startsWith('OLD_DB_UNAVAILABLE')) {
        res.status(503).json({ error: 'unavailable', message: 'Old data temporarily unavailable, nothing was saved. Try again later.' });
        return;
      }
      console.error('[db-api]', err);
      res.status(500).json({ error: 'internal' });
    });
  };

const isPlainObject = (v: unknown): v is DocData => !!v && typeof v === 'object' && !Array.isArray(v);

export function createDbApi(): Router {
  const router = express.Router();
  router.use(cors);
  router.use(express.json({ limit: '10mb' }));
  router.use(requireFirebaseUser);

  router.post('/get', handle(async (req, res) => {
    const path = checkPath(req.body?.path, req.uid!, 'doc');
    const snap = await db.doc(path).get();
    res.json({ exists: snap.exists, data: snap.exists ? snap.data() : null });
  }));

  // Daily closing prices (public market data, shared by all users) for the Stock page's look-back view
  router.post('/prices', handle(async (req, res) => {
    let refs;
    try { refs = cleanRefs(req.body?.symbols); } catch (e) { throw new BadRequest((e as Error).message); }
    res.json(await getPriceHistory(refs, typeof req.body?.from === 'string' ? req.body.from : undefined));
  }));

  router.post('/list', handle(async (req, res) => {
    const path = checkPath(req.body?.path, req.uid!, 'collection');
    const limit = req.body?.limit;
    const col = db.collection(path);
    const snap = typeof limit === 'number' && limit > 0 ? await col.limit(limit).get() : await col.get();
    res.json({ docs: snap.docs.map(d => ({ id: d.id, data: d.data() })) });
  }));

  // All writes in one request are applied atomically (like a Firestore batch)
  router.post('/commit', handle(async (req, res) => {
    const writes = req.body?.writes;
    if (!Array.isArray(writes) || writes.length === 0 || writes.length > MAX_WRITES) throw new BadRequest('writes must be 1-500 items');
    const batch = db.batch();
    const paths: string[] = [];
    for (const w of writes) {
      const path = checkPath(w?.path, req.uid!, 'doc');
      if (w.type === 'set') {
        if (!isPlainObject(w.data)) throw new BadRequest('set needs an object');
        batch.set(db.doc(path), w.data);
      } else if (w.type === 'delete') {
        batch.delete(db.doc(path));
      } else {
        throw new BadRequest('type must be set or delete');
      }
      paths.push(path);
    }
    await batch.commit();
    // The Postgres store announces its own changes; with Firestore, announce the API's writes here
    if (config.DB_BACKEND === 'firestore') dbEvents.emit('change', paths);
    res.json({ ok: true });
  }));

  // Server-sent events: one stream per tab carrying every changed path under the user's data.
  // The browser re-reads whatever it is listening to when a path it cares about changes.
  router.get('/events', (req: AuthedRequest, res: Response) => {
    const prefix = `users/${req.uid}/`;
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const onChange = (paths: string[]) => {
      const mine = paths.filter(p => p.startsWith(prefix));
      if (mine.length) res.write(`data: ${JSON.stringify({ paths: mine })}\n\n`);
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    dbEvents.on('change', onChange);
    req.on('close', () => {
      clearInterval(ping);
      dbEvents.off('change', onChange);
    });
  });

  return router;
}
