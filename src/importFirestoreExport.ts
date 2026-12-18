// One-off: load a Firestore export (firestore-full.json from /root/backups/firestore-export.cjs) into Postgres.
// Usage (inside the container): node dist/importFirestoreExport.js < firestore-full.json
//   --dry-run   only count what would be written
// Only fills gaps: a document already in Postgres (written since the switch) or deleted there (deleted_docs) is left
// alone, so the newer data always wins. Running it twice is safe.
import pg from 'pg';
import { SCHEMA } from './pgStore.js';

interface ExportNode { data: Record<string, unknown> | null; sub?: Record<string, Record<string, ExportNode>> }

const dryRun = process.argv.includes('--dry-run');
const stats = { docs: 0, inserted: 0, keptNewer: 0, timestamps: 0, refs: 0, other: 0 };

// Values the export script tagged (Firestore-only types) become plain JSON the apps can read
function untag(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(untag);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '__ts') { stats.timestamps++; return o.__ts; }
    if (keys.length === 1 && keys[0] === '__ref') { stats.refs++; return o.__ref; }
    if (keys.length === 1 && (keys[0] === '__geo' || keys[0] === '__bytes')) { stats.other++; return o[keys[0]]; }
    return Object.fromEntries(keys.map(k => [k, untag(o[k])]));
  }
  return v;
}

function* walk(colPath: string, docs: Record<string, ExportNode>): Generator<{ path: string; parent: string; id: string; data: unknown }> {
  for (const [id, node] of Object.entries(docs)) {
    const path = `${colPath}/${id}`;
    if (node.data) yield { path, parent: colPath, id, data: untag(node.data) };
    for (const [sub, subDocs] of Object.entries(node.sub ?? {})) yield* walk(`${path}/${sub}`, subDocs);
  }
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const dump = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { collections: Record<string, Record<string, ExportNode>> };
  const rows = Object.entries(dump.collections).flatMap(([name, docs]) => [...walk(name, docs)]);
  stats.docs = rows.length;
  const byCollection = new Map<string, number>();
  for (const r of rows) {
    const key = r.parent.replace(/^users\/[^/]+\//, 'users/*/');
    byCollection.set(key, (byCollection.get(key) ?? 0) + 1);
  }
  console.log([...byCollection].sort().map(([k, n]) => `${String(n).padStart(6)}  ${k}`).join('\n'));
  if (dryRun) { console.log('dry run:', stats); return; }

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query(SCHEMA);
    await client.query('BEGIN');
    for (const r of rows) {
      const res = await client.query(
        `INSERT INTO docs (path, parent, id, data, updated_at)
         SELECT $1, $2, $3, $4::jsonb, now() WHERE NOT EXISTS (SELECT 1 FROM deleted_docs WHERE path = $1)
         ON CONFLICT (path) DO NOTHING`,
        [r.path, r.parent, r.id, JSON.stringify(r.data)],
      );
      if (res.rowCount) stats.inserted++; else stats.keptNewer++;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
  console.log('imported:', stats);
}

main().catch(err => { console.error(err); process.exit(1); });
