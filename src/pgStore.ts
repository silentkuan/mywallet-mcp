// Local PostgreSQL document store with the small part of the firebase-admin Firestore API this server uses:
// collection(path).get()/doc(id)/limit(n), doc(path).get/set/update/delete, batch(), runTransaction().
// Every document is one row: full path, parent collection path, id and its JSON data (encrypted the same way as before).
import { EventEmitter } from 'events';
import { randomBytes } from 'crypto';
import pg from 'pg';

export type DocData = Record<string, unknown>;

export interface DocSnapshot {
  id: string;
  ref: DocRef;
  exists: boolean;
  data(): DocData | undefined;
}
export interface QueryDocSnapshot extends DocSnapshot {
  data(): DocData;
}
export interface QuerySnapshot {
  docs: QueryDocSnapshot[];
  empty: boolean;
  size: number;
}
export interface DocRef {
  id: string;
  path: string;
  get(): Promise<DocSnapshot>;
  set(data: DocData): Promise<unknown>;
  update(data: DocData): Promise<unknown>;
  delete(): Promise<unknown>;
}
export interface CollectionRef {
  id: string;
  path: string;
  doc(id?: string): DocRef;
  get(): Promise<QuerySnapshot>;
  limit(n: number): { get(): Promise<QuerySnapshot> };
}
export interface WriteBatch {
  set(ref: DocRef, data: DocData): WriteBatch;
  update(ref: DocRef, data: DocData): WriteBatch;
  delete(ref: DocRef): WriteBatch;
  commit(): Promise<unknown>;
}
export interface Transaction {
  get(ref: DocRef): Promise<DocSnapshot>;
  set(ref: DocRef, data: DocData): Transaction;
  update(ref: DocRef, data: DocData): Transaction;
  delete(ref: DocRef): Transaction;
}
export interface DocStore {
  collection(path: string): CollectionRef;
  doc(path: string): DocRef;
  batch(): WriteBatch;
  runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
  settings(s: object): void;
}

type Write =
  | { op: 'set'; path: string; data: DocData }
  | { op: 'update'; path: string; data: DocData }
  | { op: 'delete'; path: string };

/** Fires with the list of document paths changed by each commit (used for live updates in the web app). */
export const dbEvents = new EventEmitter();
dbEvents.setMaxListeners(100);

const segments = (path: string) => path.split('/').filter(Boolean);
const parentOf = (path: string) => segments(path).slice(0, -1).join('/');
const lastOf = (path: string) => segments(path).slice(-1)[0] ?? '';
// Firestore with ignoreUndefinedProperties drops undefined fields; JSON does the same
const clean = (data: DocData): DocData => JSON.parse(JSON.stringify(data ?? {}));
const autoId = () => randomBytes(15).toString('base64url').slice(0, 20);

export function isDocPath(path: string): boolean {
  const s = segments(path);
  return s.length >= 2 && s.length % 2 === 0;
}
export function isCollectionPath(path: string): boolean {
  const s = segments(path);
  return s.length >= 1 && s.length % 2 === 1;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  path       text PRIMARY KEY,
  parent     text NOT NULL,
  id         text NOT NULL,
  data       jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS docs_parent_idx ON docs (parent);
-- Documents deleted while the old Firestore DB is still read as a fallback (so they do not reappear from it)
CREATE TABLE IF NOT EXISTS deleted_docs (
  path       text PRIMARY KEY,
  parent     text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deleted_docs_parent_idx ON deleted_docs (parent);
`;

type Queryable = pg.Pool | pg.PoolClient;

/**
 * Transition mode: the old Firestore DB is read-only and only read where Postgres has nothing.
 * Postgres wins when it has the document; documents deleted here are recorded in deleted_docs.
 * Firestore no longer changes (nothing writes to it), so each document/collection is read once and kept in memory.
 */
function frozenReader(old: DocStore) {
  const docs = new Map<string, Promise<DocData | undefined>>();
  const cols = new Map<string, Promise<Map<string, DocData>>>();
  const remember = <T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
    let p = map.get(key);
    if (!p) {
      p = load();
      map.set(key, p);
      p.catch(() => map.delete(key)); // do not keep failures (e.g. quota exhausted) — retry next time
    }
    return p;
  };
  const wrap = (e: unknown) => new Error(`${'OLD_DB_UNAVAILABLE'}: cannot read the old Firestore data (${e instanceof Error ? e.message : e})`);
  return {
    collection: (path: string) => remember(cols, path, async () => {
      try {
        const snap = await old.collection(path).get();
        return new Map(snap.docs.map(d => [d.id, d.data()] as [string, DocData]));
      } catch (e) { throw wrap(e); }
    }),
    doc: (path: string) => remember(docs, path, async () => {
      // A document already read as part of its collection needs no extra read
      const col = cols.get(parentOf(path));
      if (col) return (await col).get(lastOf(path));
      try {
        const snap = await old.doc(path).get();
        return snap.exists ? snap.data() : undefined;
      } catch (e) { throw wrap(e); }
    }),
  };
}

const OLD_DB_UNAVAILABLE = 'OLD_DB_UNAVAILABLE';
const isOldDbDown = (e: unknown) => e instanceof Error && e.message.startsWith(OLD_DB_UNAVAILABLE);
// Ids the apps generate for new records: <prefix>-<ms timestamp>-<random>
const NEW_RECORD_ID = /^[A-Za-z]+-(\d{13})-[a-z0-9]{1,10}$/;

export function createPgStore(
  connectionString: string,
  options: {
    fallback?: DocStore;
    // While the old DB cannot be read, still accept brand-new records whose id was generated after this time
    // (nothing can have been written to the old DB since), so logging keeps working. Everything else waits.
    newRecordsSince?: number;
  } = {},
): DocStore & { ready: Promise<void>; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', err => console.error('[pg] idle client error:', err.message));
  const ready = pool.query(SCHEMA).then(() => undefined);
  ready.catch(err => console.error('[pg] schema init failed:', err.message));
  const old = options.fallback ? frozenReader(options.fallback) : null;

  const snapshot = (ref: DocRef, data: DocData | undefined): DocSnapshot => ({
    id: ref.id, ref, exists: data !== undefined, data: () => data,
  });

  async function isDeleted(client: Queryable, path: string): Promise<boolean> {
    return (await client.query(`SELECT 1 FROM deleted_docs WHERE path = $1`, [path])).rowCount! > 0;
  }

  async function readDoc(client: Queryable, path: string, lock = false): Promise<DocData | undefined> {
    await ready;
    const r = await client.query(`SELECT data FROM docs WHERE path = $1${lock ? ' FOR UPDATE' : ''}`, [path]);
    if (r.rows[0]) return r.rows[0].data;
    if (!old || await isDeleted(client, path)) return undefined;
    try {
      return await old.doc(path);
    } catch (e) {
      // Old DB unreadable: answer from Postgres only. Writes based on this are guarded in applyWrites.
      if (isOldDbDown(e) && options.newRecordsSince) { warnDegraded(); return undefined; }
      throw e;
    }
  }

  let lastWarn = 0;
  function warnDegraded(): void {
    if (Date.now() - lastWarn < 60_000) return;
    lastWarn = Date.now();
    console.warn('[db] old Firestore data unreadable — serving Postgres data only, accepting new records only');
  }

  const isNewRecord = (path: string) => {
    const m = NEW_RECORD_ID.exec(lastOf(path));
    return !!m && !!options.newRecordsSince && Number(m[1]) >= options.newRecordsSince;
  };

  async function readCollection(path: string, limit?: number): Promise<QuerySnapshot> {
    await ready;
    const parent = segments(path).join('/');
    const rows = (await pool.query(`SELECT id, data FROM docs WHERE parent = $1`, [parent])).rows as { id: string; data: DocData }[];
    const merged = new Map<string, DocData>();
    if (old) {
      let oldDocs: Map<string, DocData> = new Map();
      try {
        oldDocs = await old.collection(parent);
      } catch (e) {
        if (!(isOldDbDown(e) && options.newRecordsSince)) throw e;
        warnDegraded();
      }
      const deleted = await pool.query(`SELECT path FROM deleted_docs WHERE parent = $1`, [parent]);
      const gone = new Set(deleted.rows.map(r => lastOf(r.path)));
      for (const [id, data] of oldDocs) if (!gone.has(id)) merged.set(id, data);
    }
    for (const row of rows) merged.set(row.id, row.data);
    let ids = [...merged.keys()].sort();
    if (limit) ids = ids.slice(0, Math.max(1, Math.floor(limit)));
    const docs = ids.map(id => ({ id, ref: docRef(`${parent}/${id}`), exists: true, data: () => merged.get(id)! }));
    return { docs, empty: docs.length === 0, size: docs.length };
  }

  async function applyWrites(client: Queryable, writes: Write[]): Promise<void> {
    // Never shadow old data we have not been able to see: with the fallback on, every written collection
    // must be readable from the old DB first (else e.g. a fresh settings/main would hide the real one).
    if (old) {
      for (const c of new Set(writes.map(w => parentOf(w.path)))) {
        try {
          await old.collection(c);
        } catch (e) {
          if (!isOldDbDown(e) || !options.newRecordsSince) throw e;
          // Old DB unreadable: only brand-new records, or ones already created in Postgres, may be written
          for (const w of writes.filter(x => parentOf(x.path) === c)) {
            const inPg = (await client.query(`SELECT 1 FROM docs WHERE path = $1`, [w.path])).rowCount! > 0;
            if (!inPg && !(w.op === 'set' && isNewRecord(w.path))) {
              throw new Error(`${OLD_DB_UNAVAILABLE}: ${w.path} may already exist in the old data, which cannot be read right now`);
            }
          }
        }
      }
    }
    for (const w of writes) {
      if (w.op === 'set') {
        await client.query(
          `INSERT INTO docs (path, parent, id, data, updated_at) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
          [w.path, parentOf(w.path), lastOf(w.path), JSON.stringify(clean(w.data))],
        );
        if (old) await client.query(`DELETE FROM deleted_docs WHERE path = $1`, [w.path]);
      } else if (w.op === 'update') {
        // Like Firestore update(): shallow merge, fails if the document does not exist
        const r = await client.query(`UPDATE docs SET data = data || $2::jsonb, updated_at = now() WHERE path = $1`,
          [w.path, JSON.stringify(clean(w.data))]);
        if (r.rowCount === 0) {
          const base = old && !(await isDeleted(client, w.path)) ? await old.doc(w.path) : undefined;
          if (!base) throw new Error(`5 NOT_FOUND: No document to update: ${w.path}`);
          await client.query(
            `INSERT INTO docs (path, parent, id, data, updated_at) VALUES ($1, $2, $3, $4, now())`,
            [w.path, parentOf(w.path), lastOf(w.path), JSON.stringify({ ...base, ...clean(w.data) })],
          );
        }
      } else {
        await client.query(`DELETE FROM docs WHERE path = $1`, [w.path]);
        if (old) {
          await client.query(`INSERT INTO deleted_docs (path, parent) VALUES ($1, $2) ON CONFLICT (path) DO NOTHING`,
            [w.path, parentOf(w.path)]);
        }
      }
    }
  }

  async function commit(writes: Write[]): Promise<void> {
    if (writes.length === 0) return;
    await ready;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyWrites(client, writes);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    dbEvents.emit('change', [...new Set(writes.map(w => w.path))]);
  }

  function docRef(path: string): DocRef {
    const norm = segments(path).join('/');
    if (!isDocPath(norm)) throw new Error(`Invalid document path: ${path}`);
    const ref: DocRef = {
      id: lastOf(norm),
      path: norm,
      get: async () => snapshot(ref, await readDoc(pool, norm)),
      set: (data) => commit([{ op: 'set', path: norm, data }]),
      update: (data) => commit([{ op: 'update', path: norm, data }]),
      delete: () => commit([{ op: 'delete', path: norm }]),
    };
    return ref;
  }

  function collectionRef(path: string): CollectionRef {
    const norm = segments(path).join('/');
    if (!isCollectionPath(norm)) throw new Error(`Invalid collection path: ${path}`);
    return {
      id: lastOf(norm),
      path: norm,
      doc: (id?: string) => docRef(`${norm}/${id ?? autoId()}`),
      get: () => readCollection(norm),
      limit: (n: number) => ({ get: () => readCollection(norm, n) }),
    };
  }

  return {
    ready,
    pool,
    collection: collectionRef,
    doc: docRef,
    settings: () => undefined,
    batch(): WriteBatch {
      const writes: Write[] = [];
      const b: WriteBatch = {
        set: (ref, data) => { writes.push({ op: 'set', path: ref.path, data }); return b; },
        update: (ref, data) => { writes.push({ op: 'update', path: ref.path, data }); return b; },
        delete: (ref) => { writes.push({ op: 'delete', path: ref.path }); return b; },
        commit: () => commit(writes),
      };
      return b;
    },
    // Reads lock their rows (and the path, so a not-yet-existing doc is also serialised); writes apply at the end.
    async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
      await ready;
      const client = await pool.connect();
      const writes: Write[] = [];
      try {
        await client.query('BEGIN');
        const tx: Transaction = {
          get: async (ref) => {
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ref.path]);
            return snapshot(ref, await readDoc(client, ref.path, true));
          },
          set: (ref, data) => { writes.push({ op: 'set', path: ref.path, data }); return tx; },
          update: (ref, data) => { writes.push({ op: 'update', path: ref.path, data }); return tx; },
          delete: (ref) => { writes.push({ op: 'delete', path: ref.path }); return tx; },
        };
        const result = await fn(tx);
        await applyWrites(client, writes);
        await client.query('COMMIT');
        if (writes.length) dbEvents.emit('change', [...new Set(writes.map(w => w.path))]);
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
