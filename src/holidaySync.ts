// Singapore public holidays → date reminders (30 and 7 days before), straight from the government's open data
// (data.gov.sg collection 691, one dataset per year; next year's is usually published in June).
// Runs at start-up and once a day. Each holiday is added once: one deleted by the user is never added back.
import { collectionPath, fetchCollection, upsertDoc } from './firestore.js';
import { sgToday } from './investPlan.js';
import { daysBetween } from './herLogic.js';
import { DateReminder, nextOccurrence } from './chatReminders.js';
import { config } from './config.js';

const COLLECTIONS_URL = 'https://api-production.data.gov.sg/v2/public/api/collections/691/metadata';
const DATASET_URL = (id: string) => `https://data.gov.sg/api/action/datastore_search?resource_id=${id}&limit=100`;
const REMINDERS = 'reminderRules';
const META = 'reminderMeta';
const META_ID = 'sgHolidays';
export const HOLIDAY_LEAD_DAYS = [30, 7];

const ZH: Record<string, string> = {
  "new year's day": '元旦', 'chinese new year': '农历新年', 'hari raya puasa': '开斋节', 'good friday': '耶稣受难日',
  'labour day': '劳动节', 'hari raya haji': '哈芝节', 'vesak day': '卫塞节', 'national day': '国庆日',
  deepavali: '屠妖节', 'christmas day': '圣诞节', 'polling day': '投票日',
};

interface HolidayRow { date: string; holiday: string }
interface Meta { id: string; keys: string[]; pastDatasets: string[]; dates: string[]; lastRun?: string }

const baseName = (h: string) => h.replace(/[’`]/g, "'").replace(/\s*\((observed|in lieu)\)\s*$/i, '').trim();
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** Consecutive days of the same holiday (e.g. Chinese New Year + the observed Monday) become one reminder. */
export function groupHolidays(rows: HolidayRow[]): { key: string; title: string; date: string; note?: string }[] {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const groups: HolidayRow[][] = [];
  for (const r of sorted) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    if (prev && baseName(prev.holiday).toLowerCase() === baseName(r.holiday).toLowerCase() && daysBetween(prev.date, r.date) <= 2) last.push(r);
    else groups.push([r]);
  }
  return groups.map(g => {
    const name = baseName(g[0].holiday);
    const title = ZH[name.toLowerCase()] ?? name;
    const observed = g.filter(r => /observed|in lieu/i.test(r.holiday)).map(r => md(r.date));
    const note = g.length > 1
      ? `${md(g[0].date)}–${md(g[g.length - 1].date)}${observed.length ? `（${observed.join('、')} 补假）` : ''}`
      : observed.length ? `${md(g[0].date)} 补假` : undefined;
    return { key: `sg-holiday:${g[0].date}`, title, date: g[0].date, note };
  });
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

/** Every public holiday date seen so far (also past ones) — expense checks don't count them as workdays. */
export async function publicHolidayDates(): Promise<Set<string>> {
  return new Set((await loadMeta()).dates);
}

async function loadMeta(): Promise<Meta> {
  const docs = await fetchCollection(collectionPath(META));
  const m = docs.find(d => d['id'] === META_ID && !d['_decryptionFailed']) as unknown as Meta | undefined;
  return { id: META_ID, keys: m?.keys ?? [], pastDatasets: m?.pastDatasets ?? [], dates: m?.dates ?? [], lastRun: m?.lastRun };
}

export async function syncPublicHolidays(): Promise<{ added: string[]; skipped: number }> {
  const today = sgToday();
  const year = today.slice(0, 4);
  const meta = await loadMeta();
  const meta0 = JSON.stringify(meta);
  const collection = await getJson(COLLECTIONS_URL) as { data?: { collectionMetadata?: { childDatasets?: string[] } } };
  const datasets = collection.data?.collectionMetadata?.childDatasets ?? [];
  const existing = (await fetchCollection(collectionPath(REMINDERS)))
    .filter(d => d['kind'] === 'date' && !d['_decryptionFailed']) as unknown as DateReminder[];
  const added: string[] = [];
  let skipped = 0;

  for (const id of datasets.filter(d => !meta.pastDatasets.includes(d))) {
    const data = await getJson(DATASET_URL(id)) as { result?: { records?: HolidayRow[] } };
    const rows = (data.result?.records ?? []).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.holiday);
    meta.dates = [...new Set([...meta.dates, ...rows.map(r => r.date)])].sort();
    if (rows.length && rows.every(r => r.date.slice(0, 4) < year)) { meta.pastDatasets.push(id); continue; }
    for (const h of groupHolidays(rows.filter(r => r.date >= today))) {
      if (meta.keys.includes(h.key)) continue;
      meta.keys.push(h.key);
      // Already reminded some other way (e.g. the yearly Christmas reminder)
      if (existing.some(r => nextOccurrence(r, h.date) === h.date)) { skipped++; continue; }
      const now = new Date().toISOString();
      const r: DateReminder = {
        id: `rem-hol-${h.date}`, kind: 'date', title: h.title, category: 'holiday',
        date: h.date, yearly: false, leadDays: HOLIDAY_LEAD_DAYS, note: h.note, isActive: true, source: 'data.gov.sg', createdAt: now, updatedAt: now,
      };
      await upsertDoc(collectionPath(REMINDERS), r.id, r as unknown as Record<string, unknown>);
      added.push(`${h.date} ${h.title}`);
    }
  }
  meta.lastRun = today;
  if (JSON.stringify(meta) !== meta0) await upsertDoc(collectionPath(META), META_ID, meta as unknown as Record<string, unknown>);
  return { added, skipped };
}

export function startHolidaySync(): void {
  if (config.HOLIDAY_SYNC !== 'on') { console.log('[holidays] sync off'); return; }
  const run = () => syncPublicHolidays()
    .then(r => { if (r.added.length) console.log(`[holidays] added ${r.added.join(', ')}`); })
    .catch(e => console.error('[holidays] sync failed:', (e as Error).message));
  setTimeout(run, 60_000);
  setInterval(run, 24 * 3600_000);
  console.log('[holidays] Singapore public holiday sync on (daily)');
}
