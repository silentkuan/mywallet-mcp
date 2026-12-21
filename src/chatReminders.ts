// Chat reminders: lines Claude adds at the end of its replies (no Telegram).
// Date reminders (anniversary, festivals, public holidays, ...) have reminder points N days before the date.
// When a point is reached the reminder is "on" until kjy says 知道了; the next point brings it back; after the
// date it ends (yearly ones wait for next year). The web app keeps a copy of this logic in src/utils/chatReminders.ts.
import { daysBetween, forecastPeriod, type PeriodRecord } from './herLogic.js';

export type ReminderCategory = 'anniversary' | 'festival' | 'holiday' | 'birthday' | 'custom';

export interface DateReminder {
  id: string;
  kind: 'date';
  title: string;
  emoji?: string;
  category: ReminderCategory;
  /** YYYY-MM-DD. For yearly reminders the first date (e.g. 2022-12-22 for the anniversary) — month/day repeat. */
  date: string;
  yearly: boolean;
  /** Days before the date to remind, e.g. [60, 30, 7, 1, 0] */
  leadDays: number[];
  note?: string;
  /** Where it came from when not added by hand, e.g. 'data.gov.sg' */
  source?: string;
  isActive: boolean;
  /** Last reminder point kjy acknowledged ("知道了") */
  ack?: { occurrence: string; lead: number; at: string };
  createdAt?: string;
  updatedAt?: string;
}

export const DEFAULT_LEAD_DAYS = [60, 30, 7, 1, 0];
/** Period line from this many days before the predicted start */
export const PERIOD_REMIND_DAYS = 7;

export type ReminderState = 'waiting' | 'on' | 'acknowledged' | 'ended' | 'off';

export interface ReminderStatus {
  id: string;
  title: string;
  occurrence: string | null;  // the date being counted down to
  daysLeft: number | null;
  point: number | null;       // current reminder point (lead days) or null before the first one
  state: ReminderState;
  years: number | null;       // anniversaries: which year this is
  line: string | null;        // text for the chat when state is 'on'
}

const LABEL: Record<ReminderCategory, string> = {
  anniversary: '周年提醒', festival: '节日提醒', holiday: '公假提醒', birthday: '生日提醒', custom: '提醒',
};
const EMOJI: Record<ReminderCategory, string> = {
  anniversary: '💝', festival: '🎉', holiday: '🏖️', birthday: '🎂', custom: '🔔',
};

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const validDate = (d: string) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** Next date (today or later) this reminder counts down to; null when a one-off date has passed. */
export function nextOccurrence(r: Pick<DateReminder, 'date' | 'yearly'>, today: string): string | null {
  if (!r.yearly) return r.date >= today ? r.date : null;
  const inYear = (y: number) => {
    const d = `${y}-${r.date.slice(5)}`;
    return validDate(d) ? d : `${y}-02-28`; // 29 Feb in a normal year
  };
  // Never before the first date (e.g. a reminder that starts next year)
  if (r.date >= today) return r.date;
  const year = Number(today.slice(0, 4));
  const thisYear = inYear(year);
  return thisYear >= today ? thisYear : inYear(year + 1);
}

// Multi-day public holidays carry their span in the note, e.g. 2/6–2/8（2/8 补假）
const when = (r: DateReminder, occurrence: string) =>
  r.category === 'holiday' && !r.yearly && r.note && r.note.startsWith(md(occurrence)) ? r.note : md(occurrence);

function countdown(days: number): string {
  if (days === 0) return '就是今天！';
  if (days === 1) return '明天就到';
  return `还有 ${days} 天`;
}

export function reminderStatus(r: DateReminder, today: string): ReminderStatus {
  const base = { id: r.id, title: r.title };
  const occurrence = nextOccurrence(r, today);
  if (!occurrence) return { ...base, occurrence: null, daysLeft: null, point: null, state: 'ended', years: null, line: null };
  const daysLeft = daysBetween(today, occurrence);
  const reached = r.leadDays.filter(l => l >= daysLeft);
  const point = reached.length ? Math.min(...reached) : null;
  const years = r.yearly && r.category === 'anniversary' ? Number(occurrence.slice(0, 4)) - Number(r.date.slice(0, 4)) : null;
  const acked = !!r.ack && r.ack.occurrence === occurrence && point !== null && r.ack.lead <= point;
  const state: ReminderState = !r.isActive ? 'off' : point === null ? 'waiting' : acked ? 'acknowledged' : 'on';
  const title = years && years > 0 ? `${r.title}（${years} 周年）` : r.title;
  const line = state === 'on'
    ? `${r.emoji || EMOJI[r.category]} ${LABEL[r.category]}：${title} ${when(r, occurrence)}，${countdown(daysLeft)}`
    : null;
  return { ...base, occurrence, daysLeft, point, state, years, line };
}

/**
 * Marks the current reminder point as known; with wholeDate, every remaining point up to this date too
 * (yearly reminders come back next year). Returns null when there is nothing on to acknowledge.
 */
export function acknowledge(r: DateReminder, today: string, wholeDate = false): DateReminder | null {
  const s = reminderStatus(r, today);
  if (s.state !== 'on' || s.occurrence === null || s.point === null) return null;
  return { ...r, ack: { occurrence: s.occurrence, lead: wholeDate ? 0 : s.point, at: new Date().toISOString() } };
}

/**
 * One line about her period: from PERIOD_REMIND_DAYS before the predicted start, every day, until a new start is
 * recorded (also while she is late). After it is recorded the forecast moves to the next cycle by itself.
 */
export function periodLine(records: PeriodRecord[], today: string): string | null {
  const f = forecastPeriod(records, today);
  if (f.phase === 'period' || !f.nextStart || f.daysUntilNext === null) return null;
  const d = f.daysUntilNext;
  if (d > PERIOD_REMIND_DAYS) return null;
  const when = md(f.nextStart);
  if (d > 0) return `🩸 提醒：她预计 ${when} 来，还有 ${d} 天`;
  if (d === 0) return `🩸 提醒：她预计今天（${when}）来，来了记得记录`;
  return `🩸 提醒：她比预计（${when}）晚了 ${-d} 天，来了记得记录`;
}

// ── Daily supplements ───────────────────────────────────────────────────────

export type SupplementTiming = 'morning' | 'lunch' | 'dinner';
export interface PendingSupplement { name: string; dose?: string; timing: SupplementTiming }

/** Timings due so far today: after lunch (logged, or 2 pm) morning + lunch; after dinner (logged, or 8 pm) all. */
export function dueSupplementTimings(mealTypesToday: string[], sgHour: number): SupplementTiming[] {
  if (mealTypesToday.includes('dinner') || sgHour >= 20) return ['morning', 'lunch', 'dinner'];
  if (mealTypesToday.includes('lunch') || sgHour >= 14) return ['morning', 'lunch'];
  return [];
}

export function supplementLine(pending: PendingSupplement[]): string | null {
  if (!pending.length) return null;
  return `💊 补充品：今天还没吃 ${pending.map(p => (p.dose ? `${p.name}（${p.dose}）` : p.name)).join('、')}`;
}

// ── Expense checks (e.g. yesterday's transport fee) ─────────────────────────

/** Reminds about workdays with no expense of a category yet, e.g. the transport fee. Clears itself once logged. */
export interface ExpenseCheck {
  id: string;
  kind: 'expenseCheck';
  title: string;            // e.g. 交通费
  emoji?: string;
  /** Expense category to look for, e.g. Transport */
  category: string;
  /** Days of the week to check, 0 = Sunday … 6 = Saturday */
  weekdays: number[];
  /** How many days back to look (yesterday and earlier); older gaps are left alone */
  lookbackDays: number;
  /** Days kjy said need nothing (no ride, leave, worked from home) */
  skipDates: string[];
  /** Days before this are never checked */
  startDate?: string;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export const TRANSPORT_CHECK_ID = 'rem-transport';
export const WORKDAYS = [1, 2, 3, 4, 5];
const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'];

export const addDays = (d: string, n: number): string => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

/** Days (oldest first) in the look-back window, up to yesterday, that should have the expense but don't. */
export function missingExpenseDays(c: ExpenseCheck, loggedDates: Set<string>, holidays: Set<string>, today: string): string[] {
  if (!c.isActive) return [];
  const out: string[] = [];
  for (let i = c.lookbackDays; i >= 1; i--) {
    const d = addDays(today, -i);
    if (c.startDate && d < c.startDate) continue;
    if (!c.weekdays.includes(weekday(d)) || holidays.has(d) || c.skipDates.includes(d) || loggedDates.has(d)) continue;
    out.push(d);
  }
  return out;
}

export function expenseCheckLine(c: ExpenseCheck, missing: string[]): string | null {
  if (!missing.length) return null;
  return `${c.emoji || '🧾'} ${c.title}：${missing.map(d => `${md(d)}（${WEEKDAY_ZH[weekday(d)]}）`).join('、')} 还没记`;
}

/** "That day needs nothing": skip these days (default: all missing ones); drops skips older than the window. */
export function skipExpenseDays(c: ExpenseCheck, days: string[], today: string): ExpenseCheck {
  const from = addDays(today, -c.lookbackDays);
  return { ...c, skipDates: [...new Set([...c.skipDates, ...days])].filter(d => d >= from).sort() };
}

export interface ExpenseCheckInput { check: ExpenseCheck; loggedDates: Set<string> }

// ── Recurring tasks (bills, transfers, chores) ──────────────────────────────

export type TaskRepeat =
  | { every: 'month'; day: number }          // day 1–31; short months use their last day
  | { every: 'week'; weekdays: number[] }    // 0 = Sunday … 6 = Saturday
  | { every: 'days'; n: number };            // counted from the last time it was handled
export type TaskOutcome = 'done' | 'skipped' | 'acknowledged';
export interface TaskRecord { due: string; outcome: TaskOutcome; date: string; at: string }

/** On from leadDays before each due date until kjy says done / not doing it / 知道了; overdue ones keep showing. */
export interface RecurringTask {
  id: string;
  kind: 'task';
  title: string;
  emoji?: string;
  repeat: TaskRepeat;
  leadDays: number;
  /** No due dates before this */
  startDate: string;
  note?: string;
  isActive: boolean;
  /** Newest last; one record per due date */
  history: TaskRecord[];
  createdAt?: string;
  updatedAt?: string;
}

export type TaskState = 'on' | 'waiting' | 'off';
export interface TaskStatus {
  id: string;
  title: string;
  state: TaskState;
  /** Due date being reminded (state on) */
  due: string | null;
  daysLeft: number | null;   // negative = late
  /** Next due date when not on */
  next: string | null;
  last: TaskRecord | null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const shiftMonth = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
};
const monthlyDue = (ym: string, day: number) => {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${pad2(Math.min(day, last))}`;
};
const handled = (t: RecurringTask, due: string) => t.history.some(h => h.due === due);
const lastRecord = (t: RecurringTask): TaskRecord | null =>
  t.history.length ? [...t.history].sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at))[t.history.length - 1] : null;

/** Latest due date on or before today + leadDays (and not before startDate); null when there is none yet. */
export function currentDue(t: RecurringTask, today: string): string | null {
  const horizon = addDays(today, t.leadDays);
  let d: string | null = null;
  const r = t.repeat;
  if (r.every === 'month') {
    d = monthlyDue(horizon.slice(0, 7), r.day);
    if (d > horizon) d = monthlyDue(shiftMonth(horizon.slice(0, 7), -1), r.day);
  } else if (r.every === 'week') {
    for (let i = 0; i < 7 && !d; i++) if (r.weekdays.includes(weekday(addDays(horizon, -i)))) d = addDays(horizon, -i);
  } else {
    const last = lastRecord(t);
    d = last ? addDays(last.date, r.n) : t.startDate;
    if (d > horizon) d = null;
  }
  return d && d >= t.startDate ? d : null;
}

/** First due date from today on that is not handled yet (for "next: 1/1"). */
export function upcomingDue(t: RecurringTask, today: string): string {
  const r = t.repeat;
  const from = today > t.startDate ? today : t.startDate;
  if (r.every === 'month') {
    let ym = from.slice(0, 7);
    for (let i = 0; i < 36; i++, ym = shiftMonth(ym, 1)) {
      const d = monthlyDue(ym, r.day);
      if (d >= from && !handled(t, d)) return d;
    }
  } else if (r.every === 'week') {
    for (let i = 0; i < 21; i++) {
      const d = addDays(from, i);
      if (r.weekdays.includes(weekday(d)) && !handled(t, d)) return d;
    }
  } else {
    const last = lastRecord(t);
    return last ? addDays(last.date, r.n) : t.startDate;
  }
  return from;
}

export function taskStatus(t: RecurringTask, today: string): TaskStatus {
  const base = { id: t.id, title: t.title, last: lastRecord(t) };
  const due = t.isActive ? currentDue(t, today) : null;
  if (due && !handled(t, due)) return { ...base, state: 'on', due, daysLeft: daysBetween(today, due), next: null };
  return { ...base, state: t.isActive ? 'waiting' : 'off', due: null, daysLeft: null, next: upcomingDue(t, today) };
}

/** Records the outcome for the due date being reminded; null when the task is not on. */
export function completeTask(t: RecurringTask, today: string, outcome: TaskOutcome): RecurringTask | null {
  const s = taskStatus(t, today);
  if (s.state !== 'on' || !s.due) return null;
  const history = [...t.history, { due: s.due, outcome, date: today, at: new Date().toISOString() }].slice(-100);
  return { ...t, history };
}

function dueText(days: number): string {
  if (days === 0) return '就是今天';
  if (days > 0) return days === 1 ? '明天' : `还有 ${days} 天`;
  return `迟了 ${-days} 天`;
}

/** Tasks due the same day share one line: 📋 任务（1/1，就是今天）：还 credit card、还 Shopee PayLater */
export function taskLines(on: TaskStatus[]): string[] {
  const byDue = new Map<string, TaskStatus[]>();
  for (const s of on) byDue.set(s.due!, [...(byDue.get(s.due!) ?? []), s]);
  return [...byDue.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([due, items]) => `📋 任务（${md(due)}，${dueText(items[0].daysLeft!)}）：${items.map(i => i.title).join('、')}`);
}

export const describeRepeat = (r: TaskRepeat): string =>
  r.every === 'month' ? `每月 ${r.day} 号`
    : r.every === 'week' ? `每星期${r.weekdays.map(w => WEEKDAY_ZH[w]).join('、')}`
      : `每 ${r.n} 天`;

export interface ChatReminders {
  date: string;
  /** Lines to put at the end of the reply, in this order; empty when there is nothing */
  lines: string[];
  text: string;
  /** Date reminders currently on (ids for acknowledge_reminder) */
  on: { id: string; title: string; occurrence: string; daysLeft: number; point: number }[];
  /** Expense checks with days still missing (skip a day with acknowledge_reminder id + dates) */
  missing: { id: string; title: string; category: string; dates: string[] }[];
  /** Recurring tasks being reminded (finish_recurring_task) */
  tasks: { id: string; title: string; due: string; daysLeft: number }[];
  /** Investment lines being shown: monthly buy (id invest-monthly) and pullback alerts (alert ids) */
  invest: { id: string; line: string }[];
}

export interface ChatExtras {
  tasks?: RecurringTask[];
  /** Ready-made investment lines (monthly buy not done, open pullback alerts), already filtered for 知道了 */
  invest?: { id: string; line: string }[];
}

export function chatReminders(
  reminders: DateReminder[], periods: PeriodRecord[], today: string, supplements: PendingSupplement[] = [],
  checks: ExpenseCheckInput[] = [], holidays: Set<string> = new Set(), extras: ChatExtras = {},
): ChatReminders {
  const tasksOn = (extras.tasks ?? []).map(t => taskStatus(t, today)).filter(s => s.state === 'on');
  const invest = extras.invest ?? [];
  const missing = checks
    .map(({ check, loggedDates }) => ({ check, dates: missingExpenseDays(check, loggedDates, holidays, today) }))
    .filter(m => m.dates.length);
  const on = reminders
    .map(r => reminderStatus(r, today))
    .filter(s => s.state === 'on')
    .sort((a, b) => (a.daysLeft! - b.daysLeft!) || a.title.localeCompare(b.title));
  const lines = [
    periodLine(periods, today), supplementLine(supplements),
    ...missing.map(m => expenseCheckLine(m.check, m.dates)), ...invest.map(i => i.line), ...taskLines(tasksOn),
    ...on.map(s => s.line),
  ].filter((l): l is string => !!l);
  return {
    date: today,
    lines,
    text: lines.join('\n'),
    on: on.map(s => ({ id: s.id, title: s.title, occurrence: s.occurrence!, daysLeft: s.daysLeft!, point: s.point! })),
    missing: missing.map(m => ({ id: m.check.id, title: m.check.title, category: m.check.category, dates: m.dates })),
    tasks: tasksOn.map(s => ({ id: s.id, title: s.title, due: s.due!, daysLeft: s.daysLeft! })),
    invest,
  };
}

export const normaliseLeadDays = (days: number[]): number[] =>
  [...new Set(days.map(d => Math.floor(d)).filter(d => d >= 0 && d <= 366))].sort((a, b) => b - a);

