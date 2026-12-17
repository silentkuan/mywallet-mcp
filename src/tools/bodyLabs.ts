import { daysBetween, round } from './healthCommon.js';
import type { BodyScan } from './bodyScans.js';
import type { LabReport } from './labReports.js';

// Blood markers that move with body fat (especially visceral / belly fat) are paired with the
// body scan closest in time, so the AI and the web page can compare them side by side.
export const PAIR_WINDOW_DAYS = 30;

export const BODY_KEYS = ['bodyFatPct', 'visceralFatLevel', 'visceralFatAreaCm2', 'waistCm', 'torsoFatKg', 'skeletalMuscleMassKg', 'weightKg'] as const;
export const LAB_KEYS = ['TG', 'HDL', 'TG_HDL', 'LDL', 'TC', 'ALT', 'GGT', 'URIC', 'GLU', 'HBA1C'] as const;
type BodyKey = typeof BODY_KEYS[number];
type LabKey = typeof LAB_KEYS[number];

export interface BodyLabPair {
  labDate: string;
  scanDate: string;
  gapDays: number;                       // scan date minus lab date (negative = scan was before)
  body: Partial<Record<BodyKey, number>>;
  labs: Partial<Record<LabKey, number>>;
}

function bodyValues(scan: BodyScan): BodyLabPair['body'] {
  const s = scan as BodyScan & Record<string, unknown>;
  const out: BodyLabPair['body'] = {};
  for (const k of BODY_KEYS) {
    const v = k === 'torsoFatKg' ? (s.segments as { torso?: { fatKg?: number } } | undefined)?.torso?.fatKg : s[k];
    if (typeof v === 'number') out[k] = v;
  }
  return out;
}

function labValues(report: LabReport): BodyLabPair['labs'] {
  const out: BodyLabPair['labs'] = {};
  const find = (...codes: string[]) => report.items.find(i => codes.includes(i.code) && typeof i.value === 'number');
  for (const k of LAB_KEYS) {
    if (k === 'TG_HDL') continue;
    const item = k === 'GLU' ? find('FBG', 'GLU') : find(k);
    if (item) out[k] = item.value!;
  }
  // TG/HDL ratio only when both are in mmol/L, so the number means the same thing every time
  const tg = find('TG'), hdl = find('HDL');
  if (tg && hdl && tg.unit === 'mmol/L' && hdl.unit === 'mmol/L' && hdl.value! > 0) out.TG_HDL = round(tg.value! / hdl.value!, 2);
  return out;
}

export function pairBodyAndLabs(labs: LabReport[], scans: BodyScan[]): BodyLabPair[] {
  const pairs: BodyLabPair[] = [];
  for (const report of [...labs].sort((a, b) => b.date.localeCompare(a.date))) {
    let best: BodyScan | undefined; let bestGap = Infinity;
    for (const scan of scans) {
      const gap = Math.abs(daysBetween(report.date, scan.date));
      if (gap < bestGap) { best = scan; bestGap = gap; }
    }
    if (!best || bestGap > PAIR_WINDOW_DAYS) continue;
    const labsHere = labValues(report);
    if (!Object.keys(labsHere).length) continue;
    pairs.push({ labDate: report.date, scanDate: best.date, gapDays: daysBetween(report.date, best.date), body: bodyValues(best), labs: labsHere });
  }
  return pairs;
}

export function bodyVsLabsSummary(labs: LabReport[], scans: BodyScan[]) {
  const pairs = pairBodyAndLabs(labs, scans);
  const [latest, previous] = pairs;
  const change = latest && previous ? {
    from: previous.labDate, to: latest.labDate,
    body: Object.fromEntries(BODY_KEYS.filter(k => latest.body[k] !== undefined && previous.body[k] !== undefined).map(k => [k, round(latest.body[k]! - previous.body[k]!, 2)])),
    labs: Object.fromEntries(LAB_KEYS.filter(k => latest.labs[k] !== undefined && previous.labs[k] !== undefined).map(k => [k, round(latest.labs[k]! - previous.labs[k]!, 2)])),
  } : null;
  const newestLab = [...labs].sort((a, b) => b.date.localeCompare(a.date))[0];
  const hint = newestLab && pairs[0]?.labDate !== newestLab.date
    ? `最新一次验血（${newestLab.date}）前后 ${PAIR_WINDOW_DAYS} 天内没有身体检测，无法比对。`
    : pairs.length < 2 ? '下次验血前后 1–2 周内也做一次身体检测（早上、空腹、运动前），就能看到身体变化和血液指标的关系。' : undefined;
  return { windowDays: PAIR_WINDOW_DAYS, pairs: pairs.slice(0, 4), change, hint };
}
