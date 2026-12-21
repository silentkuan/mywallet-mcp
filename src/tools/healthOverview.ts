import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { dateSchema, todayStr, addDays, daysBetween, round, jsonResult } from './healthCommon.js';
import { loadHealthProfile, HealthProfile } from './healthProfile.js';
import { listScans, scanDelta, BodyScan } from './bodyScans.js';
import { listLabReports, latestLabValues } from './labReports.js';
import { listWorkouts, summarizeWorkouts } from './workouts.js';
import { listDailyMetrics } from './dailyMetrics.js';
import { nutritionSummary } from './nutrition.js';
import { energyBalanceForOverview } from './energy.js';
import { bodyVsLabsSummary } from './bodyLabs.js';

function goalProgress(profile: HealthProfile, latest?: BodyScan, first?: BodyScan, labs?: ReturnType<typeof latestLabValues>) {
  const rows: { metric: string; start?: number; current?: number; target: number; remaining?: number }[] = [];
  const add = (metric: string, target: number | undefined, current?: number, start?: number) => {
    if (target === undefined) return;
    rows.push({ metric, start, current, target, remaining: current === undefined ? undefined : round(current - target, 2) });
  };
  add('weightKg', profile.targetWeightKg, latest?.weightKg, first?.weightKg);
  add('bodyFatPct', profile.targetBodyFatPct, latest?.bodyFatPct, first?.bodyFatPct);
  add('waistCm', profile.targetWaistCm, latest?.waistCm, first?.waistCm);
  add('skeletalMuscleMassKg', profile.targetSkeletalMuscleKg, latest?.skeletalMuscleMassKg, first?.skeletalMuscleMassKg);
  add('LDL', profile.targetLdl, labs?.find(l => l.code === 'LDL')?.latest.value);
  add('TC', profile.targetTotalCholesterol, labs?.find(l => l.code === 'TC')?.latest.value);
  return rows;
}

export function registerHealthOverviewTools(server: McpServer): void {

  server.tool(
    'get_health_overview',
    '一次拿到健康全貌：健康档案和目标、最新身体检测及变化、目标进度、最新验血结果、验血与身体检测的配对比对（bodyVsLabs）、最近 7 天饮食 vs 目标（不足 / 超标）、热量收支（更长期间用 get_energy_balance）、最近 7 天和 28 天运动统计、近期体重和日常数据，以及数据缺口提醒。每次健康相关对话先调用这个。',
    { date: dateSchema.optional().describe('以哪天为「今天」，默认今天') },
    async ({ date }) => {
      const today = date ?? todayStr();
      const weekStart = addDays(today, -6);
      const monthStart = addDays(today, -27);

      const [profile, scans, labs, workouts28, metrics, nutrition] = await Promise.all([
        loadHealthProfile(),
        listScans(),
        listLabReports(),
        listWorkouts(monthStart, today),
        listDailyMetrics(addDays(today, -29), today),
        nutritionSummary(weekStart, today),
      ]);

      const latest = scans[0], previous = scans[1], first = scans[scans.length - 1];
      const labValues = latestLabValues(labs);
      const workouts7 = workouts28.filter(w => w.date >= weekStart);
      const weights = metrics.filter(m => m.weightKg !== undefined).map(m => ({ date: m.date, weightKg: m.weightKg! }));

      const dataGaps: string[] = [];
      if (!latest) dataGaps.push('还没有身体检测记录');
      else if (daysBetween(latest.date, today) > 42) dataGaps.push(`上次身体检测是 ${daysBetween(latest.date, today)} 天前，建议每 4–6 周复测`);
      if (!labs.length) dataGaps.push('还没有验血报告（降胆固醇需要血脂数据）');
      else if (daysBetween(labs[0].date, today) > 120) dataGaps.push(`上次验血是 ${daysBetween(labs[0].date, today)} 天前`);
      if (nutrition.loggedDays < 5) dataGaps.push(`最近 7 天只有 ${nutrition.loggedDays} 天有饮食记录`);
      const lowCoverage = Object.entries(nutrition.nutrientCoverage).filter(([k, v]) => ['saturatedFatG', 'fiberG', 'cholesterolMg'].includes(k) && v < 0.7).map(([k]) => k);
      if (nutrition.loggedDays && lowCoverage.length) dataGaps.push(`饮食记录缺少 ${lowCoverage.join(', ')} 的估算（降胆固醇的关键指标）`);
      if (!profile.goals?.length) dataGaps.push('健康档案还没设定目标');

      return jsonResult({
        today,
        profile,
        bodyComposition: latest ? {
          latest,
          changeSincePrevious: previous ? scanDelta(latest, previous) : null,
          changeSinceFirst: first && first.id !== latest.id ? scanDelta(latest, first) : null,
          scanCount: scans.length,
        } : null,
        goalProgress: goalProgress(profile, latest, first, labValues),
        labs: labs.length ? { latestReportDate: labs[0].date, latestValues: labValues } : null,
        bodyVsLabs: labs.length && scans.length ? bodyVsLabsSummary(labs, scans) : null,
        nutritionLast7Days: { ...nutrition, daily: undefined },
        energyBalanceLast7Days: energyBalanceForOverview(nutrition.daily, scans, profile, workouts7, metrics, today),
        workouts: {
          last7Days: summarizeWorkouts(workouts7, weekStart, today),
          last28Days: summarizeWorkouts(workouts28, monthStart, today),
          recent: workouts7.slice(0, 5),
        },
        dailyMetricsLast30Days: { count: metrics.length, weights, latest: metrics[0] ?? null },
        dataGaps,
      });
    }
  );
}

export const HEALTH_INSTRUCTIONS = `
mywallet-mcp 同时是用户的个人理财和健康管理数据库。

健康管理助理守则：
1. 健康相关对话开始时先调用 get_health_overview，了解目标（减脂、增肌、降胆固醇）、最新身体数据和近期饮食运动。
2. 用户上传身体检测报告、验血报告、Apple Watch 截图或食物照片时：读出所有能看到的数字 → 先列给用户确认 → 再写入（add_body_scan / add_lab_report / log_meal；Apple Watch 运动截图用 merge_workout_summary，用户口述的运动用 log_workout）。看不清的数字要问，不要猜。
3. 记录饮食：先 search_foods 看食物库有没有；没有就估算营养，并尽量填饱和脂肪、纤维、糖、胆固醇、钾（降胆固醇的关键），设 estimated=true。同一种食物第二次出现或用户给了营养标签时，用 save_food 存进食物库。
4. 运动：只记录单次运动（类型、时长、活动卡路里、心率）。Apple Watch 的「7 天平均」「4 周运动天数」等汇总不是单次运动，不要写入。重训尽量问清楚动作、组数、次数和重量。
5. 体重、步数、睡眠、静息心率等每日数据用 log_daily_metrics。
6. 消费记录（add_transaction）只记花了多少钱和吃了什么，不记卡路里；饮食营养一律用 log_meal。
7. 问到热量缺口、为什么没瘦、该吃多少时，用 get_energy_balance（可指定期间），它会用身体检测的实际变化校对估算。
8. 分析时用数据说话：引用具体数字和趋势，和目标比较，指出不足和超标，给可执行的建议。BIA 体脂仪受喝水、进食和测量时间影响，比较时注意测量条件。
9. 不做医疗诊断；验血结果明显异常时建议看医生。

健身教练：
10. 用户在健身房、问今天练什么、说「下一个」「第 N 组完成」「这个几 kg」时，先调用 get_coach_mode('gym-coach') 和 get_training_context，照里面的模式执行；每组完成后用 log_set 记录。
11. 用户发 Apple Watch / Apple Health 运动截图时，用 merge_workout_summary 合并到当天的 workout（不要再用 log_workout 另建一笔）；返回 ambiguous 就问用户是哪一笔。
12. 用户要新增或修改教练方式时，用 upsert_coach_mode（先 get_coach_mode 拿目前内容，改好后传完整 instructions）。

降胆固醇饮食计划：
13. 健康档案的 goals 有 lower_cholesterol 时，goalNotes 里写着用户的降胆固醇计划（蛋黄、饱和脂肪、纤维、燕麦、蔬菜水果、坚果等）。聊饮食、推荐吃什么、看外卖或菜单时都按这份计划给建议。
14. 每次 log_meal 后看返回的 cholesterolPlan：用一两句话带出 reminders（饱和脂肪快超标 / 已超标、胆固醇超标、纤维不够要补青菜、燕麦、水果、豆类或原味杏仁），并给下一餐一个具体建议。没有 reminders 就简单称赞做得好的地方。不要每次都重复整份计划。
15. 用户一天说完所有餐、或问「今天吃得怎样」时，也要对照饱和脂肪、胆固醇和纤维三项给结论。
16. 分析血脂或体脂时看 get_health_overview 的 bodyVsLabs：每次验血配对前后 30 天内最近的身体检测。把内脏脂肪、腰围、躯干脂肪、体脂率和 TG、HDL、TG/HDL（mmol/L）、LDL、肝酶、尿酸放在一起比较，说明身体变化有没有反映在血液指标上。TG/HDL（mmol/L）约 <0.9 理想、>1.3 要注意。

每日补充品：
17. 健康档案的 supplementPlan 是每日补充品计划（get_supplement_plan 看今天吃了没）。用户说「吃了 X」「补充品吃了」时用 take_supplements 记录（每日坚果也可以照常用 log_meal 记，同样算吃了）。
18. 还没吃的补充品会出现在 get_chat_reminders 的 text 里（记了午餐 / 晚餐之后，或过了下午两点 / 晚上八点），跟着聊天提醒一起放在回复最后，不用再另外提醒；已经吃了的、active=false（还没买）的都不会出现。不用 Telegram 提醒。
19. 用户说买了计划里还没启用的补充品（如洋车前子），用 set_supplement_plan_item 把它 active 设为 true，之后才开始提醒。

聊天提醒：
20. 每次回复用户前调用 get_chat_reminders，把返回的 text 原样放在回复最后（前面空一行）；text 是空的就不加。不要自己改写、合并或省略这几行。
21. 用户说「知道了」「收到」之类回应日期提醒时，调用 acknowledge_reminder（不传 id = 全部正在提醒的；说这次都不用再提就加 wholeDate=true）。月经和补充品那两行不用标记：记录她来了、记录吃了补充品，它们就会消失。用户要加、改、删提醒（周年、节日、生日、公假、其他日期）时用 add_reminder / update_reminder / delete_reminder，先 list_reminders 看现有的。公假会每天自动从政府资料（data.gov.sg）更新，不用手动加。
22. 交通费检查：get_chat_reminders 会列出最近几个工作日（公假不算）还没记 Transport 开销的日子。用户报交通费时用 add_transaction（category Transport，date 填那一天，不是今天），记了那天就会自动消失。用户说那天没坐车、请假、在家工作，就调用 acknowledge_reminder（id = missing[].id，dates = 那几天）。要开关或改成别的类别用 set_expense_check。
23. 定期任务（账单、转账、家务、记资产…；跟旧的 task 模板工具无关）：get_chat_reminders 里同一天到期的合成一行「📋 任务（1/1，就是今天）：…」，过期会写迟了几天。用户说做好了 → finish_recurring_task outcome done；这次不做 / 没打算做 → skipped；只说知道了 → acknowledged。可以只针对某一项（id 在 tasks[]）。新增 / 修改 / 删除用 add_recurring_task / update_recurring_task / delete_reminder。
24. 投资计划不再发 Telegram，改成聊天提醒：「📈 每月投资：…还没买…」从每月 1 号起出现，记了买入（record_plan_purchase）或跳过（skip_plan_month，用户说这个月没打算买）就消失；「🔔 回调：…」在回调触发后出现，买了（record_plan_purchase 带 alertId）或不买（dismiss_investment_alert）就消失。用户只说知道了 → acknowledge_reminder（id 是 invest-monthly 或提醒 id）。
`.trim();
