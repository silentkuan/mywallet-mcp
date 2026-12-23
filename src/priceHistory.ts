// Daily closing prices of the user's stocks, kept in Postgres so the web Stock page can show how a holding did
// over any past day / month / year. Old prices never change, so each stock's history is fetched once (Yahoo,
// back to 2015 or to the date asked for) and then only the last few days are refreshed every few hours.
// Prices are public market data, so they are stored in plain text (holdings stay encrypted in `docs`).
import pg from 'pg';
import { config } from './config.js';

export interface PriceSeries { currency: string; dates: string[]; closes: number[] }
export interface SymbolRef { symbol: string; market: string }

const DEFAULT_FROM = '2015-01-01';
const EARLIEST = '2010-01-01';
const STALE_MS = 3 * 3600_000;       // refresh the latest days when older than this
const UPDATE_EVERY_MS = 6 * 3600_000;
const SYMBOL = /^[A-Z0-9.&-]{1,15}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS price_history (
  market text NOT NULL,
  symbol text NOT NULL,
  date   date NOT NULL,
  close  double precision NOT NULL,
  PRIMARY KEY (market, symbol, date)
);
CREATE TABLE IF NOT EXISTS price_symbols (
  market     text NOT NULL,
  symbol     text NOT NULL,
  currency   text,
  yahoo      text,
  from_date  date,                -- history is complete from this date
  updated_at timestamptz,         -- last successful fetch of recent days
  last_error text,
  PRIMARY KEY (market, symbol)
);`;

// Older records carry the exchange instead of the market (QQQM was saved as "NASDAQ")
const MARKET_ALIASES: Record<string, string> = {
  NASDAQ: 'US', NYSE: 'US', AMEX: 'US', NYSEARCA: 'US', ARCA: 'US', BATS: 'US', CBOE: 'US',
  KLSE: 'MY', BURSA: 'MY', MYX: 'MY', SGX: 'SG',
};
export const normalizeMarket = (m: string): string => {
  const up = String(m || '').toUpperCase().replace(/[\s_-]/g, '');
  return MARKET_ALIASES[up] || up;
};

// Bursa stocks are saved by name; Yahoo only knows the 4-digit code (same list as the web server's)
const MY_CODES: Record<string, string> = {
  tenaga: '5347', maybank: '1155', cimb: '1023', publicbank: '1295', pbbank: '1295', rhb: '1066', hlbank: '1024',
  ambank: '1015', topglov: '7113', hartalega: '5168', klk: '2445', gamuda: '5398', sunreit: '5176', sunway: '5211',
  jhm: '0127', maxis: '6012', tm: '4863', genm: '4715', genting: '3182', mrcb: '1651', westports: '5246',
  dialog: '7277', petdag: '5681', petgas: '6033', nestle: '4707', inari: '0166', vitrox: '0097', frontkn: '0128',
  ihh: '5225', axreit: '5106', igbreit: '5227', klcc: '5235', pavreit: '5212', yinson: '7293', mrdiy: '5296',
};

export function yahooTicker(symbol: string, market: string): string | null {
  const s = symbol.toUpperCase();
  if (market === 'US') return s.replace('.', '-');
  if (market === 'SG') return `${s === 'DBS' ? 'D05' : s}.SI`;
  if (market === 'MY') {
    const code = /^\d{4}$/.test(s) ? s : MY_CODES[s.toLowerCase()];
    return code ? `${code}.KL` : null;
  }
  if (market === 'HK') return `${s.padStart(4, '0')}.HK`;
  return null;
}

let pool: pg.Pool | null = null;
let ready: Promise<void> | null = null;
function db(): { pool: pg.Pool; ready: Promise<void> } {
  if (!config.DATABASE_URL) throw new Error('Price history needs the Postgres database (DATABASE_URL)');
  if (!pool) {
    pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 3 });
    pool.on('error', err => console.error('[prices-db] idle client error:', err.message));
    ready = pool.query(SCHEMA).then(() => undefined);
  }
  return { pool, ready: ready! };
}

const toUnix = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);

async function fetchYahoo(ticker: string, from: string): Promise<{ currency: string; rows: { date: string; close: number }[] }> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`
    + `?period1=${toUnix(from)}&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
  // Yahoo answers 429 to a full browser user agent from this server, but not to a bare one
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const data = await res.json() as {
    chart?: { result?: { meta?: { gmtoffset?: number; currency?: string; regularMarketPrice?: number; regularMarketTime?: number }; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] };
  };
  const r = data.chart?.result?.[0];
  if (!r) throw new Error('Yahoo: no data for this symbol');
  const offset = (r.meta?.gmtoffset ?? 0) * 1000;
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const byDate = new Map<string, number>();
  (r.timestamp ?? []).forEach((t, i) => {
    const c = closes[i];
    if (typeof c === 'number' && c > 0) byDate.set(new Date(t * 1000 + offset).toISOString().slice(0, 10), Math.round(c * 10000) / 10000);
  });
  // The newest day's close is often null in the series; the quote in meta has it
  const { regularMarketPrice: p, regularMarketTime: t } = r.meta ?? {};
  if (typeof p === 'number' && p > 0 && typeof t === 'number') {
    const d = new Date(t * 1000 + offset).toISOString().slice(0, 10);
    if (d >= from) byDate.set(d, Math.round(p * 10000) / 10000);
  }
  return { currency: r.meta?.currency ?? '', rows: [...byDate].map(([date, close]) => ({ date, close })) };
}

async function save(market: string, symbol: string, rows: { date: string; close: number }[]): Promise<void> {
  if (rows.length === 0) return;
  await db().pool.query(
    `INSERT INTO price_history (market, symbol, date, close)
     SELECT $1, $2, unnest($3::date[]), unnest($4::double precision[])
     ON CONFLICT (market, symbol, date) DO UPDATE SET close = EXCLUDED.close`,
    [market, symbol, rows.map(r => r.date), rows.map(r => r.close)],
  );
}

interface TrackedRow { market: string; symbol: string; from_date: string | null; updated_at: Date | null }

// One fetch per symbol at a time (the page and the timer may ask together)
const inFlight = new Map<string, Promise<void>>();

// Make sure the history from `from` is stored and the latest days are fresh
async function ensure(market: string, symbol: string, from: string, row: TrackedRow | undefined, force = false): Promise<void> {
  const key = `${market}:${symbol}`;
  const running = inFlight.get(key);
  if (running) return running;
  const needsBackfill = !row?.from_date || row.from_date > from;
  const stale = force || !row?.updated_at || Date.now() - row.updated_at.getTime() > STALE_MS;
  if (!needsBackfill && !stale) return;
  const job = (async () => {
    const ticker = yahooTicker(symbol, market);
    try {
      if (!ticker) throw new Error(`Unknown ${market} symbol — no Yahoo ticker`);
      // Backfill fetches everything from `from`; a refresh only the last 10 days
      const start = needsBackfill ? from : new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10);
      const { currency, rows } = await fetchYahoo(ticker, start);
      if (needsBackfill && rows.length < 5) throw new Error('Yahoo returned almost no prices');
      await save(market, symbol, rows);
      await db().pool.query(
        `INSERT INTO price_symbols (market, symbol, currency, yahoo, from_date, updated_at, last_error)
         VALUES ($1, $2, $3, $4, $5, now(), NULL)
         ON CONFLICT (market, symbol) DO UPDATE SET currency = COALESCE(NULLIF(EXCLUDED.currency, ''), price_symbols.currency),
           yahoo = EXCLUDED.yahoo, updated_at = now(), last_error = NULL,
           from_date = CASE WHEN $6 THEN EXCLUDED.from_date ELSE price_symbols.from_date END`,
        [market, symbol, currency, ticker, needsBackfill ? from : row!.from_date, needsBackfill],
      );
    } catch (e) {
      const msg = (e as Error).message;
      console.warn(`[prices] ${key}: ${msg}`);
      await db().pool.query(
        `INSERT INTO price_symbols (market, symbol, yahoo, last_error) VALUES ($1, $2, $3, $4)
         ON CONFLICT (market, symbol) DO UPDATE SET last_error = EXCLUDED.last_error`,
        [market, symbol, ticker, msg],
      ).catch(() => undefined);
      throw e;
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

export function cleanRefs(refs: unknown): SymbolRef[] {
  if (!Array.isArray(refs)) throw new Error('symbols must be a list');
  const out = new Map<string, SymbolRef>();
  for (const r of refs.slice(0, 60)) {
    const symbol = String((r as SymbolRef)?.symbol ?? '').trim().toUpperCase();
    const market = normalizeMarket(String((r as SymbolRef)?.market ?? ''));
    if (!SYMBOL.test(symbol) || !/^(US|MY|SG|HK)$/.test(market)) continue;
    out.set(`${market}:${symbol}`, { symbol, market });
  }
  return [...out.values()];
}

/** Stored daily closes from `from`, fetching any history not stored yet. Keys are "MARKET:SYMBOL" (market normalised). */
export async function getPriceHistory(refs: SymbolRef[], from = DEFAULT_FROM): Promise<{
  series: Record<string, PriceSeries>; errors: Record<string, string>; latest: string | null;
}> {
  const { pool, ready } = db();
  await ready;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = DEFAULT_FROM;
  const fetchFrom = from < EARLIEST ? EARLIEST : from > DEFAULT_FROM ? DEFAULT_FROM : from;
  const tracked = (await pool.query(`SELECT market, symbol, to_char(from_date, 'YYYY-MM-DD') AS from_date, updated_at FROM price_symbols`)).rows as TrackedRow[];
  const byKey = new Map(tracked.map(r => [`${r.market}:${r.symbol}`, r]));

  const errors: Record<string, string> = {};
  // A few at a time so Yahoo does not rate-limit a first load of every stock
  for (let i = 0; i < refs.length; i += 4) {
    await Promise.all(refs.slice(i, i + 4).map(async ({ market, symbol }) => {
      try { await ensure(market, symbol, fetchFrom, byKey.get(`${market}:${symbol}`)); }
      catch (e) { errors[`${market}:${symbol}`] = (e as Error).message; }
    }));
  }

  const series: Record<string, PriceSeries> = {};
  if (refs.length > 0) {
    const rows = (await pool.query(
      `SELECT h.market, h.symbol, to_char(h.date, 'YYYY-MM-DD') AS date, h.close, s.currency
       FROM price_history h LEFT JOIN price_symbols s USING (market, symbol)
       WHERE (h.market || ':' || h.symbol) = ANY($1) AND h.date >= $2
       ORDER BY h.market, h.symbol, h.date`,
      [refs.map(r => `${r.market}:${r.symbol}`), from],
    )).rows as { market: string; symbol: string; date: string; close: number; currency: string | null }[];
    for (const r of rows) {
      const key = `${r.market}:${r.symbol}`;
      const s = series[key] ??= { currency: r.currency ?? '', dates: [], closes: [] };
      s.dates.push(r.date);
      s.closes.push(r.close);
    }
  }
  const latest = Object.values(series).map(s => s.dates[s.dates.length - 1]).sort().pop() ?? null;
  return { series, errors, latest };
}

/** Refresh the latest days of every tracked stock. */
export async function updateTrackedPrices(): Promise<{ updated: number; failed: string[] }> {
  const { pool, ready } = db();
  await ready;
  const tracked = (await pool.query(
    `SELECT market, symbol, to_char(from_date, 'YYYY-MM-DD') AS from_date, updated_at FROM price_symbols WHERE from_date IS NOT NULL`,
  )).rows as TrackedRow[];
  const failed: string[] = [];
  for (const row of tracked) {
    try { await ensure(row.market, row.symbol, row.from_date!, row, true); }
    catch { failed.push(`${row.market}:${row.symbol}`); }
  }
  return { updated: tracked.length - failed.length, failed };
}

export function startPriceHistoryJob(): void {
  if (!config.DATABASE_URL) return;
  const run = () => updateTrackedPrices()
    .then(r => console.log(`[prices] refreshed ${r.updated} stocks${r.failed.length ? `, failed: ${r.failed.join(', ')}` : ''}`))
    .catch(err => console.error('[prices] refresh failed:', (err as Error).message));
  setTimeout(run, 90_000);
  setInterval(run, UPDATE_EVERY_MS);
}
