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
`;

type Queryable = pg.Pool | pg.PoolClient;

async function applyWrites(client: Queryable, writes: Write[]): Promise<void> {
  for (const w of writes) {
    if (w.op === 'set') {
      await client.query(
        `INSERT INTO docs (path, parent, id, data, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [w.path, parentOf(w.path), lastOf(w.path), JSON.stringify(clean(w.data))],
      );
    } else if (w.op === 'update') {
      // Like Firestore update(): shallow merge, fails if the document does not exist
      const r = await client.query(`UPDATE docs SET data = data || $2::jsonb, updated_at = now() WHERE path = $1`,
        [w.path, JSON.stringify(clean(w.data))]);
      if (r.rowCount === 0) throw new Error(`5 NOT_FOUND: No document to update: ${w.path}`);
    } else {
      await client.query(`DELETE FROM docs WHERE path = $1`, [w.path]);
    }
  }
}

export function createPgStore(connectionString: string): DocStore & { ready: Promise<void>; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', err => console.error('[pg] idle client error:', err.message));
  const ready = pool.query(SCHEMA).then(() => undefined);
  ready.catch(err => console.error('[pg] schema init failed:', err.message));

  const snapshot = (ref: DocRef, data: DocData | undefined): DocSnapshot => ({
    id: ref.id, ref, exists: data !== undefined, data: () => data,
  });

  async function readDoc(client: Queryable, path: string, lock = false): Promise<DocData | undefined> {
    await ready;
    const r = await client.query(`SELECT data FROM docs WHERE path = $1${lock ? ' FOR UPDATE' : ''}`, [path]);
    return r.rows[0]?.data;
  }

  async function readCollection(path: string, limit?: number): Promise<QuerySnapshot> {
    await ready;
    const r = await pool.query(
      `SELECT id, data FROM docs WHERE parent = $1 ORDER BY id${limit ? ' LIMIT ' + Math.max(1, Math.floor(limit)) : ''}`,
      [segments(path).join('/')],
    );
    const docs = r.rows.map(row => {
      const ref = docRef(`${segments(path).join('/')}/${row.id}`);
      return { id: row.id as string, ref, exists: true, data: () => row.data as DocData };
    });
    return { docs, empty: docs.length === 0, size: docs.length };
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
