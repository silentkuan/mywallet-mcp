import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { collectionPath, fetchCollection, upsertDoc, deleteDocById } from '../firestore.js';
import { StockTransaction, StockMarket, StockAction, Currency } from '../types.js';
import { cleanRefs, getPriceHistory } from '../priceHistory.js';

const COLLECTION = 'stocks';

export function registerStockTools(server: McpServer): void {

  // List stock transactions with optional filters
  server.tool(
    'get_stock_transactions',
    'Get all stock transactions (buy, sell, dividend). Optionally filter by symbol, action, or market.',
    {
      symbol: z.string().optional().describe('Filter by stock ticker symbol (e.g. AAPL)'),
      action: z.enum(['BUY', 'SELL', 'DIVIDEND']).optional().describe('Filter by action type'),
      market: z.enum(['US', 'MY', 'SG']).optional().describe('Filter by stock market'),
    },
    async ({ symbol, action, market }) => {
      const path = collectionPath(COLLECTION);
      let items = (await fetchCollection(path)) as unknown as StockTransaction[];

      if (symbol) items = items.filter(t => t.symbol?.toUpperCase() === symbol.toUpperCase());
      if (action) items = items.filter(t => t.action === action);
      if (market) items = items.filter(t => t.market === market);

      return {
        content: [{ type: 'text', text: JSON.stringify(items, null, 2) }],
      };
    }
  );

  // Add a new stock transaction
  server.tool(
    'add_stock_transaction',
    'Add a new stock transaction (buy, sell, or dividend).',
    {
      symbol: z.string().min(1).describe('Stock ticker symbol (e.g. AAPL, MAYBANK)'),
      market: z.enum(['US', 'MY', 'SG']).describe('Stock market'),
      action: z.enum(['BUY', 'SELL', 'DIVIDEND']).describe('Action type'),
      date: z.string().describe('Transaction date YYYY-MM-DD'),
      quantity: z.number().min(0).describe('Number of shares (0 for dividend)'),
      pricePerShare: z.number().min(0).describe('Price per share (0 for dividend)'),
      currency: z.enum(['MYR', 'SGD', 'USD']).describe('Currency'),
      totalAmount: z.number().describe('Total transaction amount'),
      fees: z.number().optional().describe('Transaction fees or stamp duty'),
      tax: z.number().optional().describe('Dividend withholding tax'),
      costBasis: z.number().optional().describe('Cost basis per share (for sells)'),
      excludeFromHoldings: z.boolean().optional().describe('Exclude from position calculation'),
    },
    async (input) => {
      const id = `stk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const transaction: StockTransaction = {
        id,
        symbol: input.symbol.toUpperCase(),
        market: input.market as StockMarket,
        action: input.action as StockAction,
        date: input.date,
        quantity: input.quantity,
        pricePerShare: input.pricePerShare,
        currency: input.currency as Currency,
        totalAmount: input.totalAmount,
        fees: input.fees,
        tax: input.tax,
        costBasis: input.costBasis,
        excludeFromHoldings: input.excludeFromHoldings,
      };

      await upsertDoc(collectionPath(COLLECTION), id, transaction as unknown as Record<string, unknown>);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: true, id, transaction }, null, 2) }],
      };
    }
  );

  // Update an existing stock transaction
  server.tool(
    'update_stock_transaction',
    'Update an existing stock transaction by its id.',
    {
      id: z.string().describe('Stock transaction id to update'),
      symbol: z.string().optional(),
      market: z.enum(['US', 'MY', 'SG']).optional(),
      action: z.enum(['BUY', 'SELL', 'DIVIDEND']).optional(),
      date: z.string().optional(),
      quantity: z.number().min(0).optional(),
      pricePerShare: z.number().min(0).optional(),
      currency: z.enum(['MYR', 'SGD', 'USD']).optional(),
      totalAmount: z.number().optional(),
      fees: z.number().optional(),
      tax: z.number().optional(),
      costBasis: z.number().optional(),
      excludeFromHoldings: z.boolean().optional(),
    },
    async ({ id, ...updates }) => {
      const path = collectionPath(COLLECTION);
      const all = (await fetchCollection(path)) as unknown as StockTransaction[];
      const existing = all.find(t => t.id === id);
      if (!existing) {
        return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Stock transaction ${id} not found` }) }] };
      }

      const updated: StockTransaction = { ...existing, ...updates } as StockTransaction;
      await upsertDoc(path, id, updated as unknown as Record<string, unknown>);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: true, id, transaction: updated }, null, 2) }],
      };
    }
  );

  // Delete a stock transaction
  server.tool(
    'delete_stock_transaction',
    'Delete a stock transaction by its id.',
    {
      id: z.string().describe('Stock transaction id to delete'),
    },
    async ({ id }) => {
      await deleteDocById(collectionPath(COLLECTION), id);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: true, deleted: id }) }],
      };
    }
  );
  // Stored daily closes (same data as the web Stock page's look-back view)
  server.tool(
    'get_price_history',
    'Daily closing prices of stocks between two dates, from the stored price history (Yahoo, fetched once then kept up to date). '
      + 'Returns, per stock, the close before the period starts, the last close in the period, change %, high and low; '
      + 'the daily closes too when the period is 62 days or less. Use it for "how did X do last month / in 2025 / since <date>".',
    {
      symbols: z.array(z.object({ symbol: z.string(), market: z.enum(['US', 'MY', 'SG', 'NASDAQ', 'NYSE', 'KLSE', 'SGX']) })).min(1).max(30),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('First day of the period (YYYY-MM-DD)'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last day of the period, default today'),
    },
    async ({ symbols, from, to }) => {
      const end = to ?? new Date().toISOString().slice(0, 10);
      // a week earlier so the close before the first day is known
      const lookFrom = new Date(Date.parse(from) - 10 * 86400_000).toISOString().slice(0, 10);
      const { series, errors } = await getPriceHistory(cleanRefs(symbols), lookFrom);
      const out = Object.entries(series).map(([key, s]) => {
        const idx = s.dates.map((d, i) => ({ d, c: s.closes[i] }));
        const before = idx.filter(p => p.d < from).pop();
        const inside = idx.filter(p => p.d >= from && p.d <= end);
        const last = inside[inside.length - 1];
        const base = before ?? inside[0];
        const closes = inside.map(p => p.c);
        return {
          stock: key, currency: s.currency,
          startClose: base ? { date: base.d, close: base.c } : null,
          endClose: last ? { date: last.d, close: last.c } : null,
          changePct: base && last ? Math.round((last.c / base.c - 1) * 10000) / 100 : null,
          high: closes.length ? Math.max(...closes) : null,
          low: closes.length ? Math.min(...closes) : null,
          tradingDays: inside.length,
          daily: inside.length <= 62 ? inside.map(p => [p.d, p.c]) : undefined,
        };
      });
      return { content: [{ type: 'text', text: JSON.stringify({ from, to: end, stocks: out, errors }, null, 2) }] };
    }
  );
}
