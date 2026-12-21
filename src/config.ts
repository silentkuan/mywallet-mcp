import 'dotenv/config';
import { z } from 'zod';

// Validate all required environment variables at startup.
// Fail fast with a clear error message if anything is missing.
const envSchema = z.object({
  FIREBASE_PROJECT_ID: z.string().min(1),
  FIREBASE_CLIENT_EMAIL: z.string().email(),
  // The private key comes in with literal \n — replace them with real newlines
  FIREBASE_PRIVATE_KEY: z.string().min(1).transform(k => k.replace(/\\n/g, '\n')),
  // TARGET_USER_ID is fixed from env — never accept from model input (security)
  TARGET_USER_ID: z.string().min(1),
  // AES key matching the frontend localStorage MW_PRIVACY_KEY
  MW_PRIVACY_KEY: z.string().min(1),
  // Bearer token required on every request to /mcp
  MCP_API_KEY: z.string().min(1),
  PORT: z.coerce.number().default(3000),
  // Monthly investment plan: daily pullback check (Singapore hour) and optional Telegram alerts
  INVEST_CHECKER: z.enum(['on', 'off']).default('on'),
  INVEST_CHECK_HOUR: z.coerce.number().int().min(0).max(23).default(7),
  // Daily Singapore public holiday import into chat reminders (data.gov.sg)
  HOLIDAY_SYNC: z.enum(['on', 'off']).default('on'),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  // Claude checker on the host (same one the web backend uses), to cross-check pullback alerts
  VERIFIER_SOCKET: z.string().default('/run/claude-verifier/verifier.sock'),
  VERIFIER_TOKEN: z.string().optional(),
  // Where user data lives. 'postgres' = local DB on the VPS (needs DATABASE_URL); 'firestore' = old Firebase DB;
  // 'hybrid' = transition: all writes go to Postgres, reads fall back to the (now read-only) Firestore data.
  DB_BACKEND: z.enum(['firestore', 'postgres', 'hybrid']).default('firestore'),
  DATABASE_URL: z.string().optional(),
  // Hybrid mode while Firestore cannot be read: new records with ids created after this time are still accepted.
  // Default = when the Firestore quota ran out (nothing reached Firestore after that).
  DB_NEW_RECORDS_SINCE: z.string().default('2026-12-17T15:59:00Z').transform(s => Date.parse(s)),
  // Web data API (/api/db): Firebase uids allowed to use it (comma separated, TARGET_USER_ID is always allowed)
  // and the browser origins allowed to call it.
  DB_ALLOWED_UIDS: z.string().default(''),
  DB_CORS_ORIGINS: z.string().default('https://mywallet.skdev.tech'),
}).refine(c => c.DB_BACKEND === 'firestore' || !!c.DATABASE_URL, {
  message: 'DATABASE_URL is required when DB_BACKEND is postgres or hybrid',
  path: ['DATABASE_URL'],
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Missing or invalid environment variables:');
  console.error(parsed.error.format());
  process.exit(1);
}

export const config = parsed.data;
