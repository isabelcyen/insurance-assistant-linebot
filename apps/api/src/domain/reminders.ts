/**
 * 提醒規則計算（規格 §4）。
 * 規則 = 基準日期 + 多個「前 N 天」；產生 reminder_occurrence 的觸發日期。
 */
import { addDays, addMonths, addYears, diffDays, isDateStr, taipeiToday, type DateStr } from '../lib/time';

export interface AnchorOffset {
  years?: number;
  months?: number;
  days?: number;
}

/** 由原始日期與範本偏移算出基準日期，例如事故日＋6 個月＝告訴期限 */
export function applyAnchorOffset(date: DateStr, off?: AnchorOffset | null): DateStr {
  if (!off) return date;
  let d = date;
  if (off.years) d = addYears(d, off.years);
  if (off.months) d = addMonths(d, off.months);
  if (off.days) d = addDays(d, off.days);
  return d;
}

export function normalizeOffsets(offsets: number[]): number[] {
  const set = new Set<number>();
  for (const o of offsets) {
    if (!Number.isInteger(o) || o < 0 || o > 365) throw new Error(`Invalid offset ${o}`);
    set.add(o);
  }
  return [...set].sort((a, b) => b - a);
}

export interface PlannedOccurrence {
  kind: 'digest' | 'exact';
  fireDate: DateStr; // 台灣日期
  fireAt: string | null; // kind=exact 時的 ISO 時刻
  offsetDays: number;
  offsetMinutes: number;
}

export function normalizeLeadMinutes(leads: number[]): number[] {
  const set = new Set<number>();
  for (const m of leads) {
    if (!Number.isInteger(m) || m < 0 || m > 7 * 24 * 60) throw new Error(`Invalid lead minutes ${m}`);
    set.add(m);
  }
  return [...set].sort((a, b) => b - a);
}

/**
 * 小時／分鐘級提醒（例：約訪前 1 小時）：以基準時刻往前推，只保留尚未到的時刻。
 * 由每 5 分鐘一次的排程送出，誤差在 5 分鐘內。
 */
export function planExactOccurrences(opts: { anchorAt: string; leadMinutes: number[]; now: Date }): PlannedOccurrence[] {
  const anchor = Date.parse(opts.anchorAt);
  if (Number.isNaN(anchor)) throw new Error('Invalid anchor time');
  const out: PlannedOccurrence[] = [];
  for (const m of normalizeLeadMinutes(opts.leadMinutes)) {
    const at = anchor - m * 60_000;
    if (at > opts.now.getTime()) {
      const iso = new Date(at).toISOString();
      out.push({ kind: 'exact', fireDate: taipeiToday(new Date(at)), fireAt: iso, offsetDays: 0, offsetMinutes: m });
    }
  }
  return out.sort((a, b) => a.fireAt!.localeCompare(b.fireAt!));
}

/**
 * 計算未來（含今天）要觸發的提醒日期。
 * 已經過去的偏移不補發（規格 §4.3）。
 * recurringYearly：生日等每年重複，基準日自動推到「今天以後最近的一次」。
 */
export function planOccurrences(opts: {
  anchorDate: DateStr;
  offsets: number[];
  today: DateStr;
  recurringYearly?: boolean;
}): PlannedOccurrence[] {
  const { today } = opts;
  if (!isDateStr(opts.anchorDate)) throw new Error('Invalid anchor date');
  const offsets = normalizeOffsets(opts.offsets);
  let anchor = opts.anchorDate;
  if (opts.recurringYearly) anchor = nextYearlyAnchor(anchor, today, Math.max(0, ...offsets));
  const out: PlannedOccurrence[] = [];
  for (const o of offsets) {
    const fire = addDays(anchor, -o);
    if (diffDays(today, fire) >= 0) out.push({ kind: 'digest', fireDate: fire, fireAt: null, offsetDays: o, offsetMinutes: 0 });
  }
  return out.sort((a, b) => a.fireDate.localeCompare(b.fireDate));
}

/** 每年重複的基準日：找出最近一個「最早提醒日 >= 今天」的年度 */
export function nextYearlyAnchor(original: DateStr, today: DateStr, maxOffset: number): DateStr {
  const thisYear = Number(today.slice(0, 4));
  const origYear = Number(original.slice(0, 4));
  for (let y = Math.max(thisYear - 1, origYear); y <= thisYear + 1; y++) {
    const candidate = addYears(original, y - origYear);
    if (diffDays(today, candidate) >= 0) {
      // 只要基準日本身尚未過去就採用（部分提前提醒可能已過，會在 planOccurrences 中被略過）
      void maxOffset;
      return candidate;
    }
  }
  return addYears(original, thisYear + 1 - origYear);
}

/** 剩餘天數文字：0＝今天、1＝明天 */
export function daysLeftLabel(today: DateStr, target: DateStr): string {
  const n = diffDays(today, target);
  if (n === 0) return '今天';
  if (n === 1) return '明天';
  if (n < 0) return `已逾期 ${-n} 天`;
  return `剩 ${n} 天`;
}

/** 範本訊息變數替換 */
export function renderTemplate(tpl: string | null | undefined, vars: Record<string, string | undefined>): string {
  if (!tpl) return '';
  return tpl.replace(/\{([^}]+)\}/g, (_, k: string) => vars[k] ?? '');
}
