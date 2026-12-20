// Chat reminders (replace the old Telegram reminder rules). Stored in reminderRules, encrypted like the rest
// (only id visible). get_chat_reminders gives the lines Claude puts at the end of its replies.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { collectionPath, fetchCollection, upsertDoc, deleteDocById } from '../firestore.js';
import { sgToday } from '../investPlan.js';
import { listPeriods } from './her.js';
import { supplementStatus } from './supplementPlan.js';
import { listMeals } from './nutrition.js';
import { syncPublicHolidays, publicHolidayDates } from '../holidaySync.js';
import {
  DateReminder, DEFAULT_LEAD_DAYS, chatReminders, reminderStatus, acknowledge, normaliseLeadDays,
  dueSupplementTimings, type PendingSupplement,
  ExpenseCheck, WORKDAYS, TRANSPORT_CHECK_ID, addDays, missingExpenseDays, skipExpenseDays,
} from '../chatReminders.js';

const COLLECTION = 'reminderRules';
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const CATEGORY = z.enum(['anniversary', 'festival', 'holiday', 'birthday', 'custom']);
const LEAD_DAYS = z.array(z.number().int().min(0).max(366)).min(1).max(10);

const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const newId = () => `rem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export async function listDateReminders(): Promise<DateReminder[]> {
  const docs = await fetchCollection(collectionPath(COLLECTION));
  return docs.filter(d => !d['_decryptionFailed'] && d['kind'] === 'date') as unknown as DateReminder[];
}

export async function listExpenseChecks(): Promise<ExpenseCheck[]> {
  const docs = await fetchCollection(collectionPath(COLLECTION));
  return docs.filter(d => !d['_decryptionFailed'] && d['kind'] === 'expenseCheck') as unknown as ExpenseCheck[];
}

// Days in the look-back window that already have an expense of each check's category
async function loggedExpenseDates(checks: ExpenseCheck[], today: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!checks.some(c => c.isActive)) return out;
  const from = addDays(today, -Math.max(...checks.map(c => c.lookbackDays)));
  const txs = await fetchCollection(collectionPath('transactions'));
  for (const t of txs) {
    if (t['type'] !== 'EXPENSE' || typeof t['date'] !== 'string' || t['date'] < from || t['date'] >= today) continue;
    const cat = String(t['category']);
    if (!out.has(cat)) out.set(cat, new Set());
    out.get(cat)!.add(t['date']);
  }
  return out;
}

const saveCheck = (c: ExpenseCheck) =>
  upsertDoc(collectionPath(COLLECTION), c.id, { ...c, updatedAt: new Date().toISOString() } as unknown as Record<string, unknown>);

const save = (r: DateReminder) =>
  upsertDoc(collectionPath(COLLECTION), r.id, { ...r, updatedAt: new Date().toISOString() } as unknown as Record<string, unknown>);

// Active plan items due so far today and not taken yet
async function pendingSupplements(date: string): Promise<PendingSupplement[]> {
  const [status, meals] = await Promise.all([supplementStatus(date), listMeals(date, date)]);
  if (!status.some(i => i.active)) return [];
  // For another day (testing) count the whole day as passed
  const hour = date === sgToday() ? (new Date().getUTCHours() + 8) % 24 : 24;
  const due = dueSupplementTimings(meals.map(m => String(m.mealType)), hour);
  return status
    .filter(i => i.active && due.includes(i.timing) && !i.takenBy)
    .map(i => ({ name: i.name, dose: i.dose, timing: i.timing }));
}

export async function getChatReminders(today = sgToday()) {
  const [reminders, periods, supplements, checks, holidays] = await Promise.all([
    listDateReminders(), listPeriods(), pendingSupplements(today), listExpenseChecks(), publicHolidayDates(),
  ]);
  const logged = await loggedExpenseDates(checks, today);
  const inputs = checks.map(check => ({ check, loggedDates: logged.get(check.category) ?? new Set<string>() }));
  return chatReminders(reminders, periods, today, supplements, inputs, holidays);
}

export function registerReminderTools(server: McpServer): void {

  server.tool(
    'get_chat_reminders',
    '聊天提醒：按今天（新加坡日期）算好要附在回复结尾的几行字（她的月经快到了或晚了、今天还没吃的补充品、前几个工作日还没记的交通费、节日/周年/公假倒数）。每次回复用户前都调用一次，把 text 原样放在回复最后；text 是空的就什么都不加。用户说「知道了」时用 acknowledge_reminder。',
    { date: DATE.optional().describe('默认今天（新加坡）；测试用') },
    async ({ date }) => json(await getChatReminders(date ?? sgToday())),
  );

  server.tool(
    'list_reminders',
    '列出所有日期提醒（和记账检查，例如交通费）和它们现在的状态（waiting 还没到提醒点 / on 正在提醒 / acknowledged 已知道 / ended 已过期 / off 已关闭）、下一个日期和还有几天。',
    { includeEnded: z.boolean().optional().describe('也列出已过期的一次性提醒，默认 false') },
    async ({ includeEnded }) => {
      const today = sgToday();
      const items = (await listDateReminders())
        .map(r => ({ ...reminderStatus(r, today), category: r.category, date: r.date, yearly: r.yearly, leadDays: r.leadDays, isActive: r.isActive, note: r.note }))
        .filter(s => includeEnded || s.state !== 'ended')
        .sort((a, b) => (a.occurrence ?? '9999').localeCompare(b.occurrence ?? '9999'));
      const holidays = await publicHolidayDates();
      const checks = await listExpenseChecks();
      const logged = await loggedExpenseDates(checks, today);
      const expenseChecks = checks.map(c => ({ ...c, missing: missingExpenseDays(c, logged.get(c.category) ?? new Set(), holidays, today) }));
      return json({ today, count: items.length, reminders: items, expenseChecks });
    },
  );

  server.tool(
    'add_reminder',
    '新增日期提醒（周年、节日、生日、公假、自定义）。到了提醒点（默认前 60、30、7、1 天和当天）就会出现在聊天结尾，直到用户说知道了。每年重复的（周年、节日、生日）设 yearly=true，date 填第一次的日期（周年填在一起那天，例如 2022-12-22）。',
    {
      title: z.string().trim().min(1).max(60).describe('例如「情人节」「在一起纪念日」'),
      date: DATE.describe('日期 YYYY-MM-DD；每年重复的填最初那一年'),
      yearly: z.boolean().optional().describe('每年重复，默认 false'),
      category: CATEGORY.optional().describe('anniversary 周年 / festival 节日 / holiday 公假 / birthday 生日 / custom（默认）'),
      leadDays: LEAD_DAYS.optional().describe(`提前几天提醒，默认 ${JSON.stringify(DEFAULT_LEAD_DAYS)}；0 = 当天`),
      emoji: z.string().trim().max(8).optional(),
      note: z.string().trim().max(300).optional(),
    },
    async (input) => {
      const now = new Date().toISOString();
      const r: DateReminder = {
        id: newId(), kind: 'date', title: input.title, date: input.date, yearly: input.yearly ?? false,
        category: input.category ?? 'custom', leadDays: normaliseLeadDays(input.leadDays ?? DEFAULT_LEAD_DAYS),
        emoji: input.emoji, note: input.note, isActive: true, createdAt: now,
      };
      await save(r);
      return json({ success: true, reminder: r, status: reminderStatus(r, sgToday()) });
    },
  );

  server.tool(
    'update_reminder',
    '修改日期提醒（标题、日期、提醒点、开关等），只改传入的字段。',
    {
      id: z.string().min(1),
      title: z.string().trim().min(1).max(60).optional(),
      date: DATE.optional(),
      yearly: z.boolean().optional(),
      category: CATEGORY.optional(),
      leadDays: LEAD_DAYS.optional(),
      emoji: z.string().trim().max(8).optional(),
      note: z.string().trim().max(300).optional(),
      isActive: z.boolean().optional().describe('false = 暂停这个提醒'),
    },
    async ({ id, ...patch }) => {
      const r = (await listDateReminders()).find(x => x.id === id);
      if (!r) return json({ success: false, error: `找不到提醒 ${id}` });
      const next: DateReminder = { ...r, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
      if (patch.leadDays) next.leadDays = normaliseLeadDays(patch.leadDays);
      await save(next);
      return json({ success: true, reminder: next, status: reminderStatus(next, sgToday()) });
    },
  );

  server.tool(
    'acknowledge_reminder',
    '用户说「知道了」：把正在提醒的日期提醒标记为已知道（不传 id = 全部正在提醒的日期提醒）。下一个提醒点到了会再出现；用户说这次都不用再提时设 wholeDate=true（每年的明年照常提醒）。月经和补充品那一行不用标记。交通费这类记账检查记了账就会自动消失；用户说某天不用记（没坐车、请假、在家工作）时，传那个检查的 id（get_chat_reminders 的 missing[].id）和 dates（不传 = 现在缺的全部天）。',
    {
      id: z.string().optional().describe('只标记这一个；不传就全部日期提醒'),
      wholeDate: z.boolean().optional().describe('这一次的日期之前都不再提醒'),
      dates: z.array(DATE).max(31).optional().describe('记账检查：这几天不用记'),
    },
    async ({ id, wholeDate, dates }) => {
      const today = sgToday();
      const check = id ? (await listExpenseChecks()).find(c => c.id === id) : undefined;
      if (check) {
        const missing = missingExpenseDays(check, (await loggedExpenseDates([check], today)).get(check.category) ?? new Set(), await publicHolidayDates(), today);
        const days = dates ?? missing;
        await saveCheck(skipExpenseDays(check, days, today));
        return json({ success: true, skipped: days, remaining: (await getChatReminders(today)).text });
      }
      const all = await listDateReminders();
      const targets = id ? all.filter(r => r.id === id) : all;
      if (id && targets.length === 0) return json({ success: false, error: `找不到提醒 ${id}` });
      const acknowledged: string[] = [];
      for (const r of targets) {
        const next = acknowledge(r, today, wholeDate ?? false);
        if (next) { await save(next); acknowledged.push(r.title); }
      }
      return json({ success: true, acknowledged, remaining: (await getChatReminders(today)).text });
    },
  );

  server.tool(
    'delete_reminder',
    '删除一个日期提醒或记账检查。',
    { id: z.string().min(1) },
    async ({ id }) => {
      const r = [...await listDateReminders(), ...await listExpenseChecks()].find(x => x.id === id);
      if (!r) return json({ success: false, error: `找不到提醒 ${id}` });
      await deleteDocById(collectionPath(COLLECTION), id);
      return json({ success: true, deleted: { id, title: r.title } });
    },
  );

  server.tool(
    'set_expense_check',
    '记账检查（新增或修改）：某些天应该有某个类别的开销，没记就在聊天结尾提醒，记了自动消失。例如交通费：工作日（星期一到五，公假不算）没有 Transport 开销就提醒「🚇 交通费：12/18（五）还没记」。只看最近 lookbackDays 天（昨天和以前）。同一个 category 只有一个检查，会更新原本那个。',
    {
      category: z.string().trim().min(1).describe('开销类别，例如 Transport'),
      title: z.string().trim().min(1).max(40).optional().describe('提醒里显示的名字，例如「交通费」'),
      emoji: z.string().trim().max(8).optional(),
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional().describe('要检查星期几，0 = 星期日；默认星期一到五'),
      lookbackDays: z.number().int().min(1).max(31).optional().describe('看最近几天，默认 7'),
      isActive: z.boolean().optional().describe('false = 暂停'),
    },
    async ({ category, ...patch }) => {
      const existing = (await listExpenseChecks()).find(c => c.category.toLowerCase() === category.toLowerCase());
      const now = new Date().toISOString();
      const base: ExpenseCheck = existing ?? {
        id: category.toLowerCase() === 'transport' ? TRANSPORT_CHECK_ID : newId(), kind: 'expenseCheck',
        title: category.toLowerCase() === 'transport' ? '交通费' : category, emoji: category.toLowerCase() === 'transport' ? '🚇' : undefined,
        category, weekdays: WORKDAYS, lookbackDays: 7, skipDates: [], isActive: true, createdAt: now,
      };
      const next: ExpenseCheck = { ...base, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
      if (patch.weekdays) next.weekdays = [...new Set(patch.weekdays)].sort();
      await saveCheck(next);
      const today = sgToday();
      const missing = missingExpenseDays(next, (await loggedExpenseDates([next], today)).get(next.category) ?? new Set(), await publicHolidayDates(), today);
      return json({ success: true, check: next, missing });
    },
  );

  server.tool(
    'sync_public_holidays',
    '马上从政府资料（data.gov.sg）更新新加坡公假提醒（平时每天自动跑一次）。已经加过或被删掉的不会重复加。',
    {},
    async () => json({ success: true, ...(await syncPublicHolidays()) }),
  );
}
