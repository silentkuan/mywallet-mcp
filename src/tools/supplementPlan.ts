import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  HEALTH_COLLECTIONS, HEALTH_PROFILE_DOC, dateSchema, generateId, nowISO, nowHHmm, todayStr, addDays,
  jsonResult, saveHealthDoc, listHealthDocs, saveHealthNamedDoc, slugify, stripUndefined,
} from './healthCommon.js';
import { loadHealthProfile, HealthProfile } from './healthProfile.js';
import type { SupplementLog } from './dailyMetrics.js';

// Daily supplement plan: the items live in the health profile (supplementPlan), a dose taken
// is an ordinary supplementLogs entry tagged with planItemId. log_meal uses supplementCheck to
// remind the user, at lunch and dinner, of the active items still not taken that day.

export const SUPPLEMENT_TIMINGS = ['morning', 'lunch', 'dinner'] as const;
export type SupplementTiming = (typeof SUPPLEMENT_TIMINGS)[number];

export interface SupplementPlanItem {
  id: string;
  name: string;
  dose?: string;
  timing: SupplementTiming;
  active: boolean;           // false = planned but not reminded yet (e.g. not bought)
  keywords?: string[];       // other names that count as taken (supplement logs and meals)
  foodId?: string;           // a meal using this food counts as taken (e.g. daily nuts)
  startDate?: string;        // first day it is expected (set when created active or activated); adherence counts from here
  notes?: string;
}

type Meal = { id: string; date: string; time?: string; description?: string; foodId?: string };

const SUPPLEMENTS = HEALTH_COLLECTIONS.supplements;
const MEALS = HEALTH_COLLECTIONS.meals;
const TIMING_LABEL: Record<SupplementTiming, string> = { morning: '早上', lunch: '午餐', dinner: '晚餐' };

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
const termsOf = (item: SupplementPlanItem) => [item.name, ...(item.keywords ?? [])].map(norm).filter(Boolean);
const mentions = (text: string | undefined, terms: string[]) => !!text && terms.some(t => norm(text).includes(t));

/** How the plan item was taken that day, or undefined if it wasn't. */
function takenBy(item: SupplementPlanItem, logs: SupplementLog[], meals: Meal[]) {
  const terms = termsOf(item);
  const log = logs.find(l => l.planItemId === item.id || (!l.planItemId && mentions(l.name, terms)));
  if (log) return { source: 'supplement' as const, id: log.id, time: log.time };
  const meal = meals.find(m => (item.foodId && m.foodId === item.foodId) || mentions(m.description, terms));
  if (meal) return { source: 'meal' as const, id: meal.id, time: meal.time };
  return undefined;
}

export async function supplementStatus(date: string, profile?: HealthProfile) {
  const p = profile ?? await loadHealthProfile();
  const plan = p.supplementPlan ?? [];
  const [logs, meals] = plan.length
    ? await Promise.all([listHealthDocs<SupplementLog>(SUPPLEMENTS, date, date), listHealthDocs<Meal>(MEALS, date, date)])
    : [[], []];
  return plan.map(item => ({ ...item, takenBy: takenBy(item, logs, meals) }));
}

/** Items due by this meal (lunch: morning + lunch; dinner: everything) that are active and not taken. */
export async function supplementCheck(profile: HealthProfile, date: string, mealType: string) {
  if (!profile.supplementPlan?.some(i => i.active)) return undefined;
  const due: SupplementTiming[] | undefined = mealType === 'lunch' ? ['morning', 'lunch'] : mealType === 'dinner' ? [...SUPPLEMENT_TIMINGS] : undefined;
  if (!due) return undefined;
  const status = await supplementStatus(date, profile);
  const pending = status.filter(i => i.active && due.includes(i.timing) && !i.takenBy);
  if (!pending.length) return undefined;
  return {
    notTakenYet: pending.map(i => ({ id: i.id, name: i.name, dose: i.dose, timing: TIMING_LABEL[i.timing] })),
    instruction: '这几样也会出现在 get_chat_reminders 的 text 里，跟着聊天提醒放在回复最后，不用另外再提一次。用户说吃了，就用 take_supplements 记下来。',
  };
}

const itemShape = {
  id: z.string().optional().describe('已有项目的 id 就是修改；新的 id 或不传就是新增（不传会自动生成）'),
  name: z.string().min(1),
  dose: z.string().optional().describe('如「1 包」「1000 IU 1 粒」'),
  timing: z.enum(SUPPLEMENT_TIMINGS).describe('什么时候吃：morning / lunch / dinner'),
  active: z.boolean().optional().describe('false = 先建好但还不提醒（例如还没买）；默认 true'),
  keywords: z.array(z.string()).optional().describe('其他叫法，补充品记录或饮食描述里出现就算吃了'),
  foodId: z.string().optional().describe('食物库 ID：用这个食物记了一餐也算吃了（如每日坚果）'),
  notes: z.string().optional(),
};

async function savePlan(profile: HealthProfile, plan: SupplementPlanItem[]) {
  profile.supplementPlan = plan;
  profile.updatedAt = nowISO();
  await saveHealthNamedDoc(HEALTH_PROFILE_DOC(), profile as Record<string, unknown>);
}

export function registerSupplementPlanTools(server: McpServer): void {

  server.tool(
    'get_supplement_plan',
    '获取每日补充品计划，以及某一天（默认今天）每一项吃了没有（takenBy 说明是哪笔补充品记录或哪一餐算吃了）。',
    { date: dateSchema.optional() },
    async ({ date }) => {
      const d = date ?? todayStr();
      const items = await supplementStatus(d);
      return jsonResult({ date: d, items, notTaken: items.filter(i => i.active && !i.takenBy).map(i => i.name) });
    }
  );

  server.tool(
    'set_supplement_plan_item',
    '新增或修改每日补充品计划的一项（传已有的 id 就是修改，只覆盖传入的字段）。用户说「买了 X」时把那一项 active 设为 true 开始提醒；说暂停/停吃就设 false。',
    itemShape,
    async ({ id, ...fields }) => {
      const profile = await loadHealthProfile();
      const plan = [...(profile.supplementPlan ?? [])];
      const idx = id ? plan.findIndex(i => i.id === id) : -1;
      let item: SupplementPlanItem;
      if (idx >= 0) {
        const activating = fields.active === true && !plan[idx].active;
        item = stripUndefined({ ...plan[idx], ...fields, ...(activating ? { startDate: todayStr() } : {}) }) as SupplementPlanItem;
        plan[idx] = item;
      } else {
        let newId = id || slugify(fields.name) || generateId('supp-plan');
        if (plan.some(i => i.id === newId)) newId = generateId('supp-plan');
        const isActive = fields.active ?? true;
        item = stripUndefined({ ...fields, id: newId, active: isActive, startDate: isActive ? todayStr() : undefined }) as SupplementPlanItem;
        plan.push(item);
      }
      await savePlan(profile, plan);
      return jsonResult({ success: true, item, plan });
    }
  );

  server.tool(
    'delete_supplement_plan_item',
    '从每日补充品计划删除一项（过去的服用记录保留）。',
    { id: z.string() },
    async ({ id }) => {
      const profile = await loadHealthProfile();
      const plan = profile.supplementPlan ?? [];
      if (!plan.some(i => i.id === id)) return jsonResult({ success: false, error: `Plan item ${id} not found` });
      await savePlan(profile, plan.filter(i => i.id !== id));
      return jsonResult({ success: true, plan: profile.supplementPlan });
    }
  );

  server.tool(
    'take_supplements',
    '用户说吃了计划里的补充品时调用：每一项记一笔补充品记录（已经记过的不会重复）。items 传计划项目的 id 或名字；传 ["all"] 表示今天还没吃的全部。',
    {
      items: z.array(z.string()).min(1),
      date: dateSchema.optional().describe('默认今天'),
      time: z.string().optional().describe('HH:mm，默认现在'),
    },
    async ({ items, date, time }) => {
      const d = date ?? todayStr();
      const profile = await loadHealthProfile();
      const status = await supplementStatus(d, profile);
      const all = items.some(x => norm(x) === 'all');
      const picked = all
        ? status.filter(i => i.active && !i.takenBy)
        : status.filter(i => items.some(x => x === i.id || termsOf(i).includes(norm(x))));
      const unknown = all ? [] : items.filter(x => !status.some(i => x === i.id || termsOf(i).includes(norm(x))));
      const logged: SupplementLog[] = [];
      for (const i of picked) {
        if (i.takenBy) continue;
        const log: SupplementLog = stripUndefined({
          id: generateId('supp'), date: d, name: i.name, dose: i.dose, time: time ?? (d === todayStr() ? nowHHmm() : undefined),
          planItemId: i.id, createdAt: nowISO(),
        });
        await saveHealthDoc(SUPPLEMENTS, log.id, log as unknown as Record<string, unknown>);
        logged.push(log);
      }
      const after = await supplementStatus(d, profile);
      return jsonResult({
        success: unknown.length === 0, date: d, logged,
        alreadyTaken: picked.filter(i => i.takenBy).map(i => i.name),
        unknown: unknown.length ? unknown : undefined,
        stillNotTaken: after.filter(i => i.active && !i.takenBy).map(i => i.name),
      });
    }
  );

  server.tool(
    'get_supplement_adherence',
    '统计一段期间（默认最近 30 天）每项补充品吃了几天（从该项目的 startDate 开始算）。',
    { startDate: dateSchema.optional(), endDate: dateSchema.optional() },
    async ({ startDate, endDate }) => {
      const end = endDate ?? todayStr();
      const start = startDate ?? addDays(end, -29);
      const profile = await loadHealthProfile();
      const plan = profile.supplementPlan ?? [];
      const [logs, meals] = await Promise.all([listHealthDocs<SupplementLog>(SUPPLEMENTS, start, end), listHealthDocs<Meal>(MEALS, start, end)]);
      const days: string[] = [];
      for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
      const items = plan.map(item => {
        const expected = !item.active && !item.startDate ? [] : days.filter(d => !item.startDate || d >= item.startDate);
        const taken = expected.filter(d => takenBy(item, logs.filter(l => l.date === d), meals.filter(m => m.date === d)));
        return { id: item.id, name: item.name, active: item.active, startDate: item.startDate, daysTaken: taken.length, days: expected.length, missed: expected.filter(d => !taken.includes(d)) };
      });
      return jsonResult({ startDate: start, endDate: end, items });
    }
  );
}
