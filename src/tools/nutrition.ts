import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  HEALTH_COLLECTIONS, NUTRIENTS, NUTRIENT_KEYS, NutrientKey, NutrientTotals, NutritionTargets, TargetStatus,
  dateSchema, generateId, nowISO, todayStr, addDays, round, jsonResult, mergePatch, emptyTotals, evaluate,
  optionalNutrientShape, saveHealthDoc, listHealthDocs, getHealthDoc, deleteHealthDoc,
} from './healthCommon.js';
import { loadHealthProfile, effectiveTargets, HealthProfile } from './healthProfile.js';
import { supplementCheck } from './supplementPlan.js';

const MEALS = HEALTH_COLLECTIONS.meals;
const WATER = HEALTH_COLLECTIONS.water;
const FOODS = HEALTH_COLLECTIONS.foods;

const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack', 'drink', 'supplement'] as const;

export type Meal = {
  id: string; date: string; time?: string; mealType: (typeof MEAL_TYPES)[number]; description: string;
  foodId?: string; servings?: number; estimated?: boolean; recordedAt: string; updatedAt?: string;
} & Partial<NutrientTotals>;

export type WaterLog = { id: string; date: string; amountMl: number; recordedAt: string; source?: string };

const DEFAULT_WATER_GOAL_ML = 2500;

/** Daily water goal: the profile's waterMl.min, else the default. */
export function waterGoalMl(profile: HealthProfile): number {
  return effectiveTargets(profile).waterMl?.min ?? DEFAULT_WATER_GOAL_ML;
}

/** One day's water: every entry, the total and how far it is from the daily goal (the profile's waterMl.min). */
export async function waterDay(date: string, profile?: HealthProfile) {
  const [entries, p] = await Promise.all([
    listHealthDocs<WaterLog>(WATER, date, date),
    profile ? Promise.resolve(profile) : loadHealthProfile(),
  ]);
  entries.sort((a, b) => (a.recordedAt ?? '').localeCompare(b.recordedAt ?? ''));
  const totalMl = entries.reduce((s, w) => s + (w.amountMl || 0), 0);
  const goalMl = waterGoalMl(p);
  return {
    date,
    totalMl,
    goalMl,
    remainingMl: Math.max(0, goalMl - totalMl),
    percentage: goalMl > 0 ? Math.round((totalMl / goalMl) * 100) : 0,
    status: evaluate(totalMl, { min: goalMl }),
    entries: entries.map(({ id, amountMl, recordedAt, source }) => ({ id, amountMl, recordedAt, source })),
  };
}

export type Food = {
  id: string; name: string; aliases?: string[]; serving: string; brand?: string; notes?: string;
  createdAt: string; updatedAt?: string;
} & Partial<NutrientTotals>;

const coreNutrientShape = {
  calories: z.number().min(0).describe('热量（千卡）'),
  proteinG: z.number().min(0).describe('蛋白质（克）'),
  fatG: z.number().min(0).describe('脂肪（克）'),
  carbsG: z.number().min(0).describe('碳水（克）'),
  sodiumMg: z.number().min(0).describe('钠（毫克）'),
};

// Meals logged from the finance page before this change only carried calories, with macros stored as 0.
// Treat those zeros as "not recorded" rather than "zero grams".
function isCaloriesOnly(m: Partial<NutrientTotals>): boolean {
  return (m.calories ?? 0) > 0 && !m.proteinG && !m.fatG && !m.carbsG;
}

function hasValue(m: Partial<NutrientTotals>, k: NutrientKey): boolean {
  return typeof m[k] === 'number' && !(k !== 'calories' && isCaloriesOnly(m));
}

function sumNutrients(meals: Partial<NutrientTotals>[]): { totals: NutrientTotals; recorded: Set<NutrientKey> } {
  const totals = emptyTotals();
  const recorded = new Set<NutrientKey>();
  for (const m of meals) for (const k of NUTRIENT_KEYS) if (hasValue(m, k)) { totals[k] += m[k]!; recorded.add(k); }
  for (const k of NUTRIENT_KEYS) totals[k] = round(totals[k], 1);
  return { totals, recorded };
}

// Fraction of meals that recorded each nutrient, so "0 g fiber" can be told apart
// from "fiber was never estimated".
function coverage(meals: Partial<NutrientTotals>[]): Record<NutrientKey, number> {
  return Object.fromEntries(NUTRIENT_KEYS.map(k => [
    k, meals.length ? round(meals.filter(m => hasValue(m, k)).length / meals.length, 2) : 0,
  ])) as Record<NutrientKey, number>;
}

function compare(totals: Partial<Record<string, number>>, targets: NutritionTargets, recorded: Set<string>) {
  const rows: Record<string, { value: number | null; unit: string; min?: number; max?: number; status: TargetStatus }> = {};
  for (const k of [...NUTRIENT_KEYS, 'waterMl'] as const) {
    const t = targets[k];
    const unit = k === 'waterMl' ? 'ml' : NUTRIENTS[k as NutrientKey].unit;
    if (!recorded.has(k)) { rows[k] = { value: null, unit, min: t?.min, max: t?.max, status: 'no_data' }; continue; }
    const value = totals[k] ?? 0;
    rows[k] = { value, unit, min: t?.min, max: t?.max, status: evaluate(value, t) };
  }
  return rows;
}

export async function listMeals(startDate?: string, endDate?: string): Promise<Meal[]> {
  const meals = await listHealthDocs<Meal>(MEALS, startDate, endDate);
  return meals.sort((a, b) => `${b.date} ${b.time ?? b.recordedAt}`.localeCompare(`${a.date} ${a.time ?? a.recordedAt}`));
}

// Per-day intake, averages over logged days, and status against targets
export async function nutritionSummary(startDate: string, endDate: string) {
  const [meals, water, profile] = await Promise.all([
    listMeals(startDate, endDate),
    listHealthDocs<WaterLog>(WATER, startDate, endDate),
    loadHealthProfile(),
  ]);
  const targets = effectiveTargets(profile);

  const days: Record<string, { meals: Meal[]; waterMl: number }> = {};
  for (const m of meals) (days[m.date] ??= { meals: [], waterMl: 0 }).meals.push(m);
  for (const w of water) (days[w.date] ??= { meals: [], waterMl: 0 }).waterMl += w.amountMl || 0;

  const daily = Object.entries(days)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, d]) => {
      const { totals, recorded } = sumNutrients(d.meals);
      const recordedKeys = new Set<string>(recorded);
      if (d.waterMl > 0) recordedKeys.add('waterMl');
      const dayTotals = { ...totals, waterMl: d.waterMl };
      return { date, mealCount: d.meals.length, totals: dayTotals, recorded: [...recordedKeys], vsTarget: compare(dayTotals, targets, recordedKeys) };
    });

  // Average each nutrient over the days that actually recorded it
  const loggedDays = daily.filter(d => d.mealCount > 0);
  const average: Record<string, number> = {};
  const averagedOver: Record<string, number> = {};
  for (const k of [...NUTRIENT_KEYS, 'waterMl'] as const) {
    const withData = daily.filter(d => d.recorded.includes(k));
    averagedOver[k] = withData.length;
    if (withData.length) average[k] = round(withData.reduce((s, d) => s + (d.totals[k] ?? 0), 0) / withData.length, 1);
  }
  const vsTarget = compare(average, targets, new Set(Object.keys(average)));

  // How many logged days each nutrient was out of range — "sodium high on 5 of 7 days"
  const outOfRange: Record<string, { low: number; high: number }> = {};
  for (const d of loggedDays) {
    for (const [k, row] of Object.entries(d.vsTarget)) {
      if (row.status === 'low' || row.status === 'high') (outOfRange[k] ??= { low: 0, high: 0 })[row.status]++;
    }
  }

  return {
    startDate, endDate,
    loggedDays: loggedDays.length,
    totalDays: Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86400000) + 1,
    averagePerLoggedDay: average,
    daysWithDataPerNutrient: averagedOver,
    vsTarget,
    shortfalls: Object.entries(vsTarget).filter(([, r]) => r.status === 'low').map(([k]) => k),
    excesses: Object.entries(vsTarget).filter(([, r]) => r.status === 'high').map(([k]) => k),
    daysOutOfRange: outOfRange,
    nutrientCoverage: coverage(meals),
    targets,
    daily,
  };
}

// When lowering cholesterol is a goal, log_meal tells the AI where the day stands on the
// three levers that matter (saturated fat, dietary cholesterol, fiber) so it can remind the
// user in the same reply. The plan itself lives in the profile's goalNotes.
export function cholesterolPlanCheck(profile: HealthProfile, totals?: Partial<NutrientTotals>) {
  if (!profile.goals?.includes('lower_cholesterol')) return undefined;
  const t = effectiveTargets(profile);
  const sat = totals?.saturatedFatG ?? 0, chol = totals?.cholesterolMg ?? 0, fiber = totals?.fiberG ?? 0;
  const satMax = t.saturatedFatG?.max, cholMax = t.cholesterolMg?.max, fiberMin = t.fiberG?.min;
  const reminders: string[] = [];
  if (satMax !== undefined && sat > satMax) reminders.push(`饱和脂肪今天 ${round(sat, 1)} g，超过 ${satMax} g。一天超标没关系，看一周平均；之后照平常的计划吃就好，不用刻意少吃来补。`);
  else if (satMax !== undefined && sat > satMax * 0.7) reminders.push(`饱和脂肪今天 ${round(sat, 1)} g，只剩约 ${round(satMax - sat, 1)} g：下一餐选清淡、不炸的。`);
  if (cholMax !== undefined && chol > cholMax) reminders.push(`食物胆固醇今天 ${Math.round(chol)} mg，超过参考上限 ${cholMax} mg。偶尔一天没关系，饮食胆固醇对 LDL 的影响比饱和脂肪小；蛋平均一天 1 颗就好。`);
  if (fiberMin !== undefined && fiber < fiberMin) reminders.push(`纤维目前 ${round(fiber, 1)} g（目标 ${fiberMin} g）：燕麦、两样菜、水果或一小把坚果都能补，不用每天水煮菜。`);
  return {
    goal: 'lower_cholesterol',
    planNotes: profile.goalNotes,
    today: { saturatedFatG: round(sat, 1), saturatedFatMax: satMax, cholesterolMg: Math.round(chol), cholesterolMax: cholMax, fiberG: round(fiber, 1), fiberMin },
    reminders,
    instruction: '回覆记录结果时用一两句话带出 reminders（没有就简单称赞做得好的地方），并依 planNotes 的降胆固醇计划给下一餐一个具体建议；不要每次都重复整份计划。语气要轻松：计划看一周平均，一天超标不要说成严重，也不要叫用户隔天补救；用户说想吃某样东西时，直接回答可不可以、算不算重口味额度，不要附加一堆条件。',
  };
}

export function registerNutritionTools(server: McpServer): void {

  server.tool(
    'log_meal',
    '记录一餐。热量、蛋白质、脂肪、碳水、钠必填；饱和脂肪、纤维、糖、胆固醇、钾等也要尽量估算（降胆固醇要看饱和脂肪和纤维）。可传 foodId + servings 直接使用食物库的营养数据（显式传入的数值优先）。估算出来的数值设 estimated=true。',
    {
      date: dateSchema.describe('日期 YYYY-MM-DD'),
      time: z.string().optional().describe('HH:mm'),
      mealType: z.enum(MEAL_TYPES).describe('餐别'),
      description: z.string().min(1).describe('吃了什么，如「鸡胸肉沙拉 + 糙米饭」'),
      foodId: z.string().optional().describe('食物库 ID（来自 search_foods）'),
      servings: z.number().positive().optional().describe('份数，配合 foodId，默认 1'),
      estimated: z.boolean().optional().describe('营养数据是估算的（如从照片判断）'),
      calories: coreNutrientShape.calories.optional(),
      proteinG: coreNutrientShape.proteinG.optional(),
      fatG: coreNutrientShape.fatG.optional(),
      carbsG: coreNutrientShape.carbsG.optional(),
      sodiumMg: coreNutrientShape.sodiumMg.optional(),
      ...optionalNutrientShape,
    },
    async (input) => {
      const { foodId, servings, ...rest } = input;
      const nutrients: Partial<NutrientTotals> = {};
      if (foodId) {
        const food = await getHealthDoc<Food>(FOODS, foodId);
        if (!food) return jsonResult({ success: false, error: `Food ${foodId} not found in library` });
        const n = servings ?? 1;
        for (const k of NUTRIENT_KEYS) if (typeof food[k] === 'number') nutrients[k] = round(food[k]! * n, 1);
      }
      for (const k of NUTRIENT_KEYS) if (typeof rest[k] === 'number') nutrients[k] = rest[k];
      const missing = (['calories', 'proteinG', 'fatG', 'carbsG', 'sodiumMg'] as const).filter(k => typeof nutrients[k] !== 'number');
      if (missing.length) return jsonResult({ success: false, error: `Missing required nutrients: ${missing.join(', ')}` });

      const id = generateId('meal');
      const meal: Meal = {
        id, date: rest.date, time: rest.time, mealType: rest.mealType, description: rest.description,
        foodId, servings: foodId ? (servings ?? 1) : undefined, estimated: rest.estimated,
        ...nutrients, recordedAt: nowISO(),
      };
      await saveHealthDoc(MEALS, id, meal as Record<string, unknown>);
      const [day, profile] = await Promise.all([nutritionSummary(rest.date, rest.date), loadHealthProfile()]);
      const totals = day.daily[0]?.totals;
      const supplements = await supplementCheck(profile, rest.date, rest.mealType);
      return jsonResult({ success: true, meal, dayTotals: totals, dayVsTarget: day.vsTarget, cholesterolPlan: cholesterolPlanCheck(profile, totals), supplementReminder: supplements });
    }
  );

  server.tool(
    'update_meal',
    '修改一餐记录。只传要改的字段；可选营养素传 null 可清除。',
    {
      id: z.string(),
      date: dateSchema.optional(),
      time: z.string().nullable().optional(),
      mealType: z.enum(MEAL_TYPES).optional(),
      description: z.string().min(1).optional(),
      estimated: z.boolean().nullable().optional(),
      ...Object.fromEntries(Object.entries(coreNutrientShape).map(([k, s]) => [k, s.optional()])),
      ...Object.fromEntries(Object.entries(optionalNutrientShape).map(([k, s]) => [k, s.nullable()])),
    },
    async ({ id, ...patch }) => {
      const existing = await getHealthDoc<Meal>(MEALS, id);
      if (!existing) return jsonResult({ success: false, error: `Meal ${id} not found` });
      const updated = mergePatch(existing as Record<string, unknown>, patch) as Meal;
      updated.updatedAt = nowISO();
      await saveHealthDoc(MEALS, id, updated as Record<string, unknown>);
      return jsonResult({ success: true, meal: updated });
    }
  );

  server.tool(
    'delete_meal',
    '删除一餐记录。',
    {
      mealId: z.string().describe('餐食记录 ID'),
      date: z.string().optional().describe('不再需要，保留是为了兼容'),
    },
    async ({ mealId }) => jsonResult({ success: await deleteHealthDoc(MEALS, mealId) })
  );

  server.tool(
    'get_daily_nutrition',
    '获取某一天吃了什么、营养总量，以及每项和目标相比是不足（low）、达标（ok）还是超标（high）。',
    { date: dateSchema.optional().describe('默认今天') },
    async ({ date }) => {
      const d = date ?? todayStr();
      const [summary, meals] = await Promise.all([nutritionSummary(d, d), listMeals(d, d)]);
      return jsonResult({
        date: d,
        totals: summary.daily[0]?.totals ?? { ...emptyTotals(), waterMl: 0 },
        vsTarget: summary.vsTarget,
        shortfalls: summary.shortfalls,
        excesses: summary.excesses,
        nutrientCoverage: summary.nutrientCoverage,
        meals,
      });
    }
  );

  server.tool(
    'get_nutrition_summary',
    '分析一段时间的饮食：每天的营养总量、平均每天摄取 vs 目标、哪些长期不足或超标、各营养素有几天超出范围。默认最近 7 天。status=no_data 表示没有记录该营养素（不等于 0）。平均值只计算有记录的天数（daysWithDataPerNutrient）。nutrientCoverage 低于 0.7 时结论不可靠。',
    {
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
      includeDaily: z.boolean().optional().describe('是否附带每天明细，默认 true'),
    },
    async ({ startDate, endDate, includeDaily }) => {
      const end = endDate ?? todayStr();
      const start = startDate ?? addDays(end, -6);
      const summary = await nutritionSummary(start, end);
      return jsonResult(includeDaily === false ? { ...summary, daily: undefined } : summary);
    }
  );

  server.tool(
    'log_water',
    '记录喝水，自动累加到当天总量。返回当天总量、每日目标和还差多少。网页健康页的喝水卡片读写同一份数据。',
    {
      date: dateSchema.optional().describe('默认今天'),
      amountMl: z.number().positive().max(5000).describe('喝水量（毫升）'),
      source: z.enum(['manual', 'reminder_auto', 'quick_button']).optional().default('manual'),
    },
    async ({ date, amountMl, source }) => {
      const id = generateId('water');
      const water: WaterLog = { id, date: date ?? todayStr(), amountMl, source, recordedAt: nowISO() };
      await saveHealthDoc(WATER, id, water as unknown as Record<string, unknown>);
      const day = await waterDay(water.date);
      return jsonResult({ success: true, water, dailyWaterMl: day.totalMl, goalMl: day.goalMl, remainingMl: day.remainingMl, percentage: day.percentage });
    }
  );

  server.tool(
    'get_water',
    '查看某一天的喝水：每一笔记录（含 id）、总量、每日目标（健康档案 nutritionTargets.waterMl.min，默认 2500ml）和还差多少。要删除记错的一笔时先用这个拿 id。',
    { date: dateSchema.optional().describe('默认今天') },
    async ({ date }) => jsonResult(await waterDay(date ?? todayStr()))
  );

  server.tool(
    'delete_water',
    '删除一笔记错的喝水记录（id 从 get_water 或 log_water 拿）。返回删除后当天的总量。',
    { waterId: z.string().describe('喝水记录 ID，例如 water-1797...') },
    async ({ waterId }) => {
      const existing = await getHealthDoc<WaterLog>(WATER, waterId);
      if (!existing) return jsonResult({ success: false, error: `Water log ${waterId} not found` });
      await deleteHealthDoc(WATER, waterId);
      return jsonResult({ success: true, deleted: existing, day: await waterDay(existing.date) });
    }
  );

  // Food library: the AI saves foods the user eats often so repeat logs are fast and consistent.

  server.tool(
    'search_foods',
    '在食物库搜索常吃的食物（按名称或别名）。记录饮食前先搜，找到就用 foodId 记录。不传 query 列出全部。',
    { query: z.string().optional() },
    async ({ query }) => {
      const foods = await listHealthDocs<Food>(FOODS);
      const q = query?.toLowerCase().trim();
      const hits = q
        ? foods.filter(f => [f.name, f.brand ?? '', ...(f.aliases ?? [])].some(s => s.toLowerCase().includes(q)))
        : foods;
      return jsonResult({ count: hits.length, foods: hits.sort((a, b) => a.name.localeCompare(b.name)) });
    }
  );

  server.tool(
    'save_food',
    '把常吃的食物存进食物库（每份的营养数据）。同一种食物第二次出现，或用户提供包装营养标签时，主动保存。传 id 表示更新已有食物。',
    {
      id: z.string().optional(),
      name: z.string().min(1),
      aliases: z.array(z.string()).optional().describe('别名，如「鸡饭」「海南鸡饭」'),
      brand: z.string().optional(),
      serving: z.string().describe('一份是多少，如「1 碟」「100 g」「1 勺 (30 g)」'),
      ...coreNutrientShape,
      ...optionalNutrientShape,
      notes: z.string().optional(),
    },
    async ({ id, ...fields }) => {
      const existing = id ? await getHealthDoc<Food>(FOODS, id) : null;
      if (id && !existing) return jsonResult({ success: false, error: `Food ${id} not found` });
      const foodId = id ?? generateId('food');
      const food: Food = { ...(existing ?? {}), ...fields, id: foodId, createdAt: existing?.createdAt ?? nowISO(), updatedAt: existing ? nowISO() : undefined };
      await saveHealthDoc(FOODS, foodId, food as Record<string, unknown>);
      return jsonResult({ success: true, food });
    }
  );

  server.tool(
    'delete_food',
    '从食物库删除一个食物（不影响已记录的餐）。',
    { id: z.string() },
    async ({ id }) => jsonResult({ success: await deleteHealthDoc(FOODS, id) })
  );
}
